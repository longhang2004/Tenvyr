// Linux process ownership and data survive the last Workbench window.
import { execFileSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, release } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { acquireStackLock, codexNetworkEnv, probeService, processStart, spawnLogged } from "../packages/cli/src/stack.mjs";

export const root = dirname(dirname(fileURLToPath(import.meta.url)));
const home = realpathSync(homedir());
export const data = join(home, ".local/share/tenvyr-desktop");
const state = join(data, "runtime.json");
const cluster = join(data, "postgres");
const pg = process.env.TENVYR_DESKTOP_PG_BIN || "/usr/lib/postgresql/16/bin";
const control = "http://127.0.0.1:3001";
export const gateway = "http://127.0.0.1:7315/desktop";
const ports = { postgres: 17315, "executor-host": 3002, "control-plane": 3001, gateway: 7315 };
const services = Object.keys(ports);
const env = { HOME: home, LANG: "C.UTF-8", PATH: process.env.PATH };
const read = path => readFileSync(path, "utf8");
const secret = () => randomBytes(32).toString("hex");

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export async function withLock(fn) {
  check(process.platform === "linux" && process.arch === "x64" && !/microsoft/i.test(release())
    && process.getuid() !== 0 && parseInt(process.versions.node) >= 22, "Requires non-root Linux x86-64 and Node 22+");
  process.umask(0o077);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const stat = lstatSync(data);
  check(stat.isDirectory() && realpathSync(data) === data && stat.uid === process.getuid() &&
    !(stat.mode & 0o077), "Expected private desktop data directory owned by this user");
  const lock = await acquireStackLock(data, { waitMs: 180_000 });
  try { return await fn(); } finally { lock.release(); }
}

export function save(path, value) {
  const temp = path + "." + secret();
  writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}

function load() {
  if (!existsSync(state)) {
    check(!existsSync(cluster), "Missing runtime credentials for existing database");
    return { format: 1, database: secret(), callback: secret(), bearer: secret(), pairing: secret(), processes: {} };
  }
  const st = lstatSync(state);
  check(st.isFile() && st.uid === process.getuid() && !(st.mode & 0o077), "Unsafe runtime file");
  const record = JSON.parse(read(state));
  check(record.format === 1 && record.processes &&
    ["database", "callback", "bearer", "pairing"].every(k => /^[0-9a-f]{64}$/.test(record[k])), "Invalid runtime record");
  return record;
}

// A port or PID alone cannot establish that we started a service.
function owned(record, name) {
  const info = record.processes[name];
  if (!info || info.boot !== read("/proc/sys/kernel/random/boot_id").trim() ||
      !info.start || processStart(info.pid) !== info.start) return false;
  const dir = "/proc/" + info.pid;
  check(lstatSync(dir).uid === process.getuid() &&
    readlinkSync(dir + "/ns/mnt") === readlinkSync("/proc/self/ns/mnt") &&
    readlinkSync(dir + "/ns/net") === readlinkSync("/proc/self/ns/net") &&
    read(dir + "/cmdline").split("\0").includes(name === "postgres" ? cluster : "-Dtenvyr.desktop=" + info.marker),
    "Cannot confirm ownership of " + name);
  return true;
}

function listeners(port) {
  const matches = [];
  for (const table of ["tcp", "tcp6"]) {
    for (const row of read("/proc/net/" + table).trim().split("\n").slice(1)) {
      const columns = row.trim().split(/\s+/);
      const [address, hex] = columns[1].split(":");
      if (columns[3] === "0A" && parseInt(hex, 16) === port) matches.push({ address, inode: columns[9] });
    }
  }
  return matches;
}

function listening(record, name) {
  const matches = listeners(ports[name]);
  if (!matches.length) return false;
  const fds = "/proc/" + record.processes[name].pid + "/fd/";
  const { address, inode } = matches[0];
  check(matches.length === 1 && /^(0000000000000000FFFF0000)?0100007F$/.test(address) &&
    readdirSync(fds).some(fd => {
      try { return readlinkSync(fds + fd) === "socket:[" + inode + "]"; }
      catch (e) { if (e.code !== "ENOENT") throw e; return false; }
    }), "Unowned listener on port " + ports[name]);
  return true;
}

async function ready(record, name) {
  if (!owned(record, name) || !listening(record, name)) return false;
  if (name === "postgres") return read(join(cluster, "postmaster.pid")).split("\n")[7]?.trim() === "ready";
  if (name === "gateway") {
    try {
      const result = await fetch(gateway + "/health", {
        headers: headers(record), signal: AbortSignal.timeout(5000), redirect: "error",
      });
      check(result.status !== 403, "Desktop gateway refused this pairing");
      return result.ok && (await result.json()).data?.service === "gateway";
    } catch (error) {
      if (error.name === "TimeoutError" || error.cause?.code === "ECONNREFUSED") return false;
      throw error;
    }
  }
  return (await probeService(name === "control-plane" ? { name: "orchestrator", url: control }
    : { name: "host", url: "http://127.0.0.1:3002" })).state === "UP";
}

export const headers = record => ({ Origin: "tauri://localhost", Authorization: "Bearer " + record.pairing });

function initialize(record) {
  const version = execFileSync(join(pg, "postgres"), ["--version"], { env, encoding: "utf8" });
  check(/PostgreSQL\) 16\./.test(version), "Expected PostgreSQL 16");
  check(Number(execFileSync("java", ["--version"], { env, encoding: "utf8" }).split(" ")[1].split(".")[0]) >= 17,
    "Expected Java 17+");
  execFileSync("git", ["--version"], { env });
  if (existsSync(cluster)) {
    check(realpathSync(cluster) === cluster && read(join(cluster, "PG_VERSION")).trim() === "16",
      "Refusing incompatible PostgreSQL data");
    return;
  }
  check(!record.initialized, "Database missing. Restore the desktop data before starting.");
  const temp = mkdtempSync(join(data, "init-"));
  try {
    const password = join(temp, "password");
    writeFileSync(password, record.database + "\n", { mode: 0o600 });
    const fresh = join(temp, "cluster");
    execFileSync(join(pg, "initdb"), ["-D", fresh, "-U", "tenvyr", "--no-locale", "-E", "UTF8",
      "--auth=scram-sha-256", "--pwfile=" + password], { env, stdio: "pipe" });
    renameSync(fresh, cluster);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function version() {
  const digest = createHash("sha256");
  for (const module of services.slice(1)) {
    const target = join(root, "backend", module, "target");
    for (const sub of ["classes", "dependency"]) {
      const dir = join(target, sub);
      for (const file of readdirSync(dir, { recursive: true }).sort()) {
        const path = join(dir, file);
        if (lstatSync(path).isFile()) digest.update(module + "/" + sub + "/" + file).update(readFileSync(path));
      }
    }
  }
  digest.update(readFileSync(join(root, "backend/executor-host/native/tenvyr-process-launcher")));
  return digest.update(root).update(read(fileURLToPath(import.meta.url))).digest("hex");
}

function spec(record, name, marker) {
  if (name === "postgres") return { command: join(pg, "postgres"),
    args: ["-D", cluster, "-h", "127.0.0.1", "-p", String(ports.postgres), "-k", ""], env };
  const auth = {
    ...codexNetworkEnv(process.env),
    TENVYR_CODEX_WRITE_REPO: process.env.TENVYR_CODEX_WRITE_REPO,
    POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: String(ports.postgres), POSTGRES_DB: "postgres",
    POSTGRES_USER: "tenvyr", POSTGRES_PASSWORD: record.database, EXECUTOR_HOST_BEARER_TOKEN: record.bearer,
    HTTP_AGENT_CALLBACK_SECRET: record.callback,
  };
  const config = {
    "executor-host": { ...auth, EXECUTOR_HOST_ALLOWED_ROOT: home, EXECUTOR_HOST_STATE_DIR: join(data, "executor"),
      EXECUTOR_HOST_CALLBACK_ALLOWED_ORIGINS: control, EXECUTOR_HOST_CALLBACK_ALLOW_INSECURE: "true" },
    "control-plane": { ...auth, HTTP_AGENT_CALLBACK_BASE_URL: control, HTTP_AGENT_ALLOW_INSECURE: "true",
      LOCAL_EXECUTOR_HOST_URL: "http://127.0.0.1:3002/v1/runs", TENVYR_WORKSPACE_ROOT: join(data, "worktrees"),
      GATEWAY_URL: gateway },
    gateway: { TENVYR_DESKTOP_TOKEN: record.pairing },
  };
  const main = { "executor-host": "executorhost.Main", "control-plane": "control.Main", gateway: "gateway.Gateway" };
  const path = "backend/" + name + "/target/";
  return { command: "java", args: ["-Dtenvyr.desktop=" + marker, "-XX:ActiveProcessorCount=2", "-Xmx256m",
    "-cp", path + "classes:" + path + "dependency/*", "io.tenvyr." + main[name]], env: { ...env, ...config[name] } };
}

async function launch(record, name) {
  const marker = secret();
  const child = spawnLogged(data, { name, cwd: root, ...spec(record, name, marker) });
  await once(child, "spawn");
  child.unref();
  record.processes[name] = { pid: child.pid, start: processStart(child.pid), marker,
    boot: read("/proc/sys/kernel/random/boot_id").trim() };
  save(state, record);
}

async function terminate(record, name) {
  if (!owned(record, name)) return;
  process.kill(record.processes[name].pid, name === "postgres" ? "SIGINT" : "SIGTERM");
  const deadline = Date.now() + 30_000;
  while (owned(record, name)) {
    check(Date.now() < deadline, "Timed out stopping " + name);
    await sleep(150);
  }
  delete record.processes[name];
  save(state, record);
}

function windows(record) {
  return (record.windows ?? []).filter(info => info.start && info.start === processStart(info.pid) &&
    info.boot === read("/proc/sys/kernel/random/boot_id").trim());
}

export function requireStopped() {
  const record = load();
  check(!windows(record).length && !services.some(name => owned(record, name)), "Stop the owned desktop services first");
}

async function up(record) {
  const running = services.filter(name => owned(record, name));
  const fingerprint = version();
  check(!running.length || record.version === fingerprint, "Running release differs. Stop the previous release first.");
  for (const name of services) {
    if (!running.includes(name)) check(!listeners(ports[name]).length, "Port already in use: " + ports[name]);
  }
  if (!running.length) record.pairing = secret();
  record.version = fingerprint;
  save(state, record);
  initialize(record);
  record.initialized = true;
  save(state, record);
  const started = [];
  try {
    for (const name of services) {
      if (!running.includes(name)) {
        await launch(record, name);
        started.push(name);
      }
      const deadline = Date.now() + 90_000;
      while (!await ready(record, name)) {
        check(owned(record, name) && Date.now() < deadline, "Failed to start " + name + ". Check private logs.");
        await sleep(200);
      }
    }
  } catch (error) {
    for (const name of started.reverse()) await terminate(record, name);
    throw error;
  }
  return { started, reused: running };
}

async function stop(record) {
  check(!windows(record).length, "Close the desktop windows before stopping services");
  check(!owned(record, "executor-host") || owned(record, "control-plane"),
    "Recover the control plane before stopping the executor");
  if (owned(record, "control-plane")) {
    check(await ready(record, "control-plane"), "Control plane unavailable. Recover it before stopping.");
    for (let page = 1; ; page++) {
      const response = await fetch(control + "/workbench/executions?page=" + page,
        { redirect: "error", signal: AbortSignal.timeout(5000) });
      const body = await response.json();
      check(response.ok && Array.isArray(body.items) && body.items.every(item =>
        ["COMPLETED", "FAILED", "CANCELLED"].includes(item.status)), "Finish or cancel active work before stopping");
      if (!body.truncated) break;
    }
  }
  for (const name of [...services].reverse()) await terminate(record, name);
}

export async function manage(action) {
  return withLock(async () => {
    const record = load();
    if (action === "status") return Object.fromEntries(services.map(name =>
      [name, owned(record, name) ? record.processes[name].pid : null]));
    if (action === "stop") { await stop(record); return { stopped: true }; }
    check(["up", "start"].includes(action), "Expected start, up, status or stop");
    if (root.startsWith(join(data, "releases") + "/")) {
      check(realpathSync(join(data, "current/app")) === root, "This desktop release is no longer active");
    }
    const packaged = join(root, "desktop/target/release/tenvyr-desktop");
    const shell = existsSync(packaged) ? packaged : join(root, "desktop/target/debug/tenvyr-desktop");
    if (action === "start") check(existsSync(shell), "Run pnpm desktop:build first");
    const result = await up(record);
    if (action === "start") {
      const child = spawnLogged(data, { name: "window", command: shell,
        cwd: root, args: [], env: { ...process.env, TENVYR_DESKTOP_TOKEN: record.pairing } });
      await once(child, "spawn");
      child.unref();
      record.windows = [...windows(record), { pid: child.pid, start: processStart(child.pid),
        boot: read("/proc/sys/kernel/random/boot_id").trim() }];
      save(state, record);
    }
    return result;
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  manage(process.argv[2] ?? "start").then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error("Desktop lifecycle:", error instanceof SyntaxError ? "Invalid desktop state" : error.message);
    process.exitCode = 1;
  });
}
