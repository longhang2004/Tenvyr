import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces, arch, release } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

const pg = process.env.PG_BIN;
const control = "http://127.0.0.1:3001";
const host = "http://127.0.0.1:3002";
const gateway = "http://127.0.0.1:3000";
const javaOptions = "-XX:ActiveProcessorCount=2 -Xmx256m";
const elapsed = (start) => Math.round(performance.now() - start);
const secret = () => randomBytes(32).toString("hex");

function run(command, args, env) {
  return execFileSync(command, args, { env, timeout: 60_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function bytes(path) {
  const stat = statSync(path);
  return stat.isFile() ? stat.size : readdirSync(path).reduce((n, f) => n + bytes(path + "/" + f), 0);
}

// Linux exposes IPv4 and IPv4-mapped IPv6 listeners in host word order.
function loopbackPorts(expected) {
  const ports = [];
  for (const table of ["tcp", "tcp6"]) {
    for (const row of readFileSync("/proc/net/" + table, "utf8").split("\n")) {
      const [, local, , state] = row.trim().split(/\s+/);
      if (state !== "0A") continue;
      const [address, port] = local.split(":");
      assert.match(address, /^(0000000000000000FFFF0000)?0100007F$/, "Expected only 127.0.0.1 listeners");
      ports.push(parseInt(port, 16));
    }
  }
  assert.deepEqual(ports.sort((a, b) => a - b), expected);
  return ports;
}

// Linux RSS includes shared pages. PSS apportions those pages between mappings.
function memory(pid) {
  const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
  return { rssKiB: Number(/^Rss:\s+(\d+)/m.exec(rollup)[1]), pssKiB: Number(/^Pss:\s+(\d+)/m.exec(rollup)[1]) };
}

function snapshot(services, pgPid) {
  const database = memory(pgPid);
  for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      if (Number(/^PPid:\s+(\d+)/m.exec(status)[1]) !== pgPid || /^State:\s+Z/m.test(status)) continue;
      const child = memory(pid);
      database.rssKiB += child.rssKiB;
      database.pssKiB += child.pssKiB;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
    }
  }
  const result = { postgres: database };
  for (const [name, child] of services) result[name] = memory(child.pid);
  return result;
}

async function request(url, body) {
  const response = await fetch(url, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok(response.ok && data.success !== false, `HTTP ${response.status} at ${new URL(url).pathname.split("/")[1]}`);
  return data.data ?? data;
}

async function waitFor(label, check) {
  const until = performance.now() + 90_000;
  while (performance.now() < until) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function stop(services) {
  for (const child of [...services.values()].reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const done = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const [, signal] = await done;
    clearTimeout(timer);
    assert.notEqual(signal, "SIGKILL", "Service did not shut down cleanly");
  }
  services.clear();
}

// Exercise the existing generic CLI path with the deterministic native team fixture.
async function team(home) {
  const roles = ["planner", "worker", "verifier"];
  const selection = role => ({ kind: "connection", name: "conn:" + role, agent: "conn__" + role });
  const capability = { supported: true, source: "configured" };
  const args = ["-cp", "/fixture:/app/backend/control-plane/target/dependency/*", "io.tenvyr.executorhost.FakeProcess"];
  for (const role of roles) {
    const connectionId = selection(role).name;
    await request(control + "/connections", {
      idempotencyKey: "create-" + role, connectionId,
      profile: {
        name: role, runtimeKind: "generic-cli", executorId: "native:" + role, version: "fixture-1",
        credentialRefs: [], declaredCapabilities: { invocation: capability, structuredResult: capability },
        cli: { command: "/opt/java/bin/java", args: [...args, "team"], cwd: home, envAllowlist: {},
          probe: { args: [...args, "probe"], expectsVersion: true, wallTimeMs: 15000, maxOutputBytes: 4096 } },
      },
    });
    const test = await request(control + "/connections/" + connectionId + "/test", { idempotencyKey: "test-" + role });
    assert.equal(test.result.receipt.state, "AVAILABLE");
  }
  const workspace = await request(control + "/workbench/commands/create-workspace", {
    idempotencyKey: "source", name: "probe", path: home + "/source",
  });
  const receipt = await request(control + "/workbench/commands/start-team-run", {
    idempotencyKey: "team", name: "probe", goal: "inspect checkout", executionIsolation: "git-worktree",
    workspace: { workspaceId: workspace.result.workspaceId },
    config: {
      schemaVersion: 1, planner: selection("planner"), verifier: selection("verifier"),
      allowedWorkers: [selection("worker")], allowedExecutors: roles.map(r => "native:" + r),
      maxIterations: 1, maxWorkersPerIteration: 1, maxTotalWorkers: 1, loopDeadlineMs: 90_000,
    },
  });
  const id = receipt.result.executionId;
  assert.ok(id);
  const view = await waitFor("accepted team", async () => {
    const item = await request(control + "/workbench/executions/" + id);
    assert.ok(!["CANCELLED", "FAILED", "LIMIT_REACHED"].includes(item.coordination.run.phase), "Team failed");
    return item.execution.status === "COMPLETED" && item.coordination.run.executionWorkspace?.state === "PRESERVED" && item;
  });
  assert.equal(view.coordination.run.phase, "ACCEPTED");
  assert.equal(view.attempts.length, 3);
  assert.ok(view.attempts.every(a => a.attemptId && a.status === "SUCCESS"));
  const attemptIds = view.attempts.map(a => a.attemptId).sort();
  assert.equal(new Set(attemptIds).size, 3);
  const detail = await request(control + "/executions/" + id);
  const worker = detail.steps.find(step => step.stepId === "native-work");
  assert.ok(worker?.output?.native && worker.output.inheritedSecret === false, "Native execution boundary");
  assert.ok(worker.output.cwd === view.coordination.run.executionWorkspace.path &&
    worker.output.cwd !== home + "/source", "Worker must run in the leased worktree");
  return { id, attemptIds };
}

async function sample() {
  const home = mkdtempSync("/state/sample-");
  const env = { HOME: home, PATH: process.env.PATH, LANG: "C" };
  const cluster = home + "/db";
  const pass = home + "/password";
  const password = secret();
  const services = new Map();
  const auth = {
    POSTGRES_HOST: "127.0.0.1", POSTGRES_DB: "postgres", POSTGRES_USER: "tenvyr", POSTGRES_PASSWORD: password,
    HTTP_AGENT_CALLBACK_SECRET: secret(), EXECUTOR_HOST_BEARER_TOKEN: secret(),
  };
  const jvm = { ...env, JAVA_TOOL_OPTIONS: javaOptions };
  const start = (name, settings) => {
    const child = spawn("/bin/sh", ["scripts/java-backend.sh", name], {
      env: { ...jvm, ...settings }, stdio: "ignore",
    });
    services.set(name, child);
    return child;
  };
  const stopDb = () => run(pg + "/pg_ctl", ["-D", cluster, "-w", "-m", "fast", "stop"], env);
  let running = false;
  async function boot() {
    const now = performance.now();
    run(pg + "/pg_ctl", ["-D", cluster, "-l", home + "/postgres.log", "-w", "-o", "-h 127.0.0.1 -k " + home, "start"], env);
    running = true;
    const databaseMs = elapsed(now);
    const pgPid = Number(readFileSync(cluster + "/postmaster.pid", "utf8").split("\n")[0]);
    const executor = start("executor-host", {
      ...auth, EXECUTOR_HOST_ALLOWED_ROOT: home, EXECUTOR_HOST_STATE_DIR: home + "/host",
      EXECUTOR_HOST_CALLBACK_ALLOWED_ORIGINS: control, EXECUTOR_HOST_CALLBACK_ALLOW_INSECURE: "true",
      UNCONFIGURED_PARENT_SECRET: secret(),
    });
    const plane = start("control-plane", {
      ...auth, HTTP_AGENT_CALLBACK_BASE_URL: control, HTTP_AGENT_ALLOW_INSECURE: "true",
      TENVYR_WORKSPACE_ROOT: home + "/leases", LOCAL_EXECUTOR_HOST_URL: host + "/v1/runs",
    });
    await waitFor("backend", async () => {
      assert.equal(executor.exitCode, null, "Executor exited");
      assert.equal(plane.exitCode, null, "Control plane exited");
      return (await request(host + "/health/live")).status === "ok" && (await request(control + "/health")).ready;
    });
    return { databaseMs, readyMs: elapsed(now), pgPid };
  }

  try {
    mkdirSync(home + "/source");
    run("git", ["-C", home + "/source", "init", "--initial-branch=main"], env);
    run("git", ["-C", home + "/source", "-c", "user.name=Tenvyr", "-c", "user.email=probe@example.invalid",
      "commit", "--allow-empty", "-m", "fixture"], env);
    writeFileSync(pass, password + "\n", { mode: 0o600 });
    const begin = performance.now();
    run(pg + "/initdb", ["-D", cluster, "-U", "tenvyr", "--no-locale", "-E", "UTF8",
      "--auth=scram-sha-256", "--pwfile=" + pass], env);
    rmSync(pass);
    const initdbMs = elapsed(begin);
    const first = await boot();
    const ready = snapshot(services, first.pgPid);
    const ports = loopbackPorts([3001, 3002, 5432]);
    const task = performance.now();
    const { id, attemptIds } = await team(home);
    const proofMs = elapsed(task);
    const accepted = snapshot(services, first.pgPid);
    await stop(services);
    stopDb();
    running = false;
    const second = await boot();
    const path = "/workbench/executions/" + id;
    const saved = await request(control + path);
    assert.equal(saved.coordination.run.phase, "ACCEPTED");
    assert.equal(saved.coordination.run.executionWorkspace.state, "PRESERVED");
    assert.deepEqual(saved.attempts.map(a => a.attemptId).sort(), attemptIds);
    assert.ok(saved.attempts.every(a => a.status === "SUCCESS"));
    const extra = performance.now();
    const proxy = start("gateway", { ORCHESTRATOR_URL: control });
    await waitFor("gateway", async () => {
      assert.equal(proxy.exitCode, null, "Gateway exited");
      return (await request(gateway + "/health")).status === "UP";
    });
    assert.equal((await request(gateway + "/api" + path)).execution.status, "COMPLETED");
    return {
      initdbMs, databaseMs: first.databaseMs, coldReadyMs: first.readyMs, proofMs,
      restartReadyMs: second.readyMs, gatewayReadMs: elapsed(extra),
      ports, portsWithGateway: loopbackPorts([3000, ...ports]),
      ready, accepted, gateway: memory(proxy.pid), attempts: saved.attempts.length, phase: saved.coordination.run.phase,
    };
  } finally {
    await stop(services);
    if (running) stopDb();
  }
}

assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
const samples = [];
for (let i = 0; i < 3; i++) samples.push(await sample());
const payloadBytes = {};
for (const name of ["control-plane", "executor-host", "gateway"]) {
  const base = "backend/" + name + "/target/";
  payloadBytes[name] = bytes(base + "classes") + bytes(base + "dependency");
}
payloadBytes.launcher = bytes("backend/executor-host/native/tenvyr-process-launcher");
console.log(JSON.stringify({
  schemaVersion: 1, reproduce: "pnpm --silent desktop:probe", arch: arch(), kernel: release(),
  javaOptions, java: run("java", ["--version"]).split("\n")[0], postgres: run(pg + "/postgres", ["--version"]),
  git: run("git", ["--version"]), node: process.version, payloadBytes, samples,
}, null, 2));
