import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { LocalError } from "../src/repo.mjs";
import {
  acquireStackLock,
  ensureStack,
  loadManifest,
  ownedPids,
  probeService,
  probeStack,
  resolveInstallRoot,
} from "../src/stack.mjs";
import { cleanup, git, makeRepo, scriptedIo, stubFetch, tempDir } from "./helpers.mjs";

const service = (name, port) => ({ name, url: `http://127.0.0.1:${port}`, port });

const SERVICES = new Map([
  ["gateway", service("gateway", 3000)],
  ["orchestrator", service("orchestrator", 3001)],
  ["host", service("host", 3002)],
]);

const READY = {
  "GET /health": ({ url }) =>
    url.port === "3001"
      ? { body: { success: true, data: { status: "UP", service: "orchestrator", ready: true } } }
      : { body: { success: true, data: { status: "UP", service: "gateway" } } },
  "GET /health/ready": { body: { status: "ok" } },
};

describe("readiness probes", () => {
  test("a reset, timeout or redirect cannot authorize spawning over a listener", async () => {
    for (const error of [new Error("ECONNRESET"), new DOMException("timeout", "AbortError")]) {
      const result = await probeService(SERVICES.get("gateway"), async () => { throw error; });
      assert.equal(result.state, "UNRELATED");
    }
    const redirected = await probeService(SERVICES.get("gateway"), async (_url, init) => {
      return init.redirect === "manual" ? new Response("", { status: 302 }) :
        new Response(JSON.stringify({ data: { service: "gateway", status: "UP" } }));
    });
    assert.equal(redirected.state, "UNRELATED");
    const malformed = await probeService(SERVICES.get("gateway"), async () => new Response("ECONNREFUSED"));
    assert.equal(malformed.state, "UNRELATED");
  });

  test("a bad installation override cannot fall through to another installation", () => {
    assert.throws(() => resolveInstallRoot("./missing-installation"), { code: "INSTALL_ROOT_INVALID" });
  });

  test("only a trusted installation may supply startup configuration", async () => {
    const root = resolveInstallRoot();
    await assert.rejects(loadManifest(root, {}, root), { code: "INSTALL_ROOT_INVALID" });
  });

  test("gateway requires data.service=gateway and data.status=UP", async () => {
    const ok = stubFetch(READY);
    assert.equal((await probeService(SERVICES.get("gateway"), ok.fetchImpl)).state, "UP");

    const wrong = stubFetch({ "GET /health": { body: { success: true, data: { status: "UP", service: "other" } } } });
    const result = await probeService(SERVICES.get("gateway"), wrong.fetchImpl);
    assert.equal(result.state, "UNRELATED");
    assert.match(result.detail, /data\.service=gateway/);
  });

  test("control plane requires data.ready=true", async () => {
    const ok = stubFetch({ "GET /health": { body: { success: true, data: { status: "UP", ready: true } } } });
    assert.equal((await probeService(SERVICES.get("orchestrator"), ok.fetchImpl)).state, "UP");

    const notReady = stubFetch({ "GET /health": { body: { success: true, data: { status: "DEGRADED", ready: false } } } });
    assert.equal((await probeService(SERVICES.get("orchestrator"), notReady.fetchImpl)).state, "UNRELATED");
  });

  test("executor requires HTTP 200 and status=ok on /health/ready", async () => {
    const ok = stubFetch(READY);
    assert.equal((await probeService(SERVICES.get("host"), ok.fetchImpl)).state, "UP");

    const bad = stubFetch({ "GET /health/ready": { status: 503, body: { status: "unavailable" } } });
    const result = await probeService(SERVICES.get("host"), bad.fetchImpl);
    assert.equal(result.state, "UNRELATED");
  });

  test("a refused connection is DOWN, never ready", async () => {
    const refused = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:3002");
    };
    const result = await probeService(SERVICES.get("host"), refused);
    assert.equal(result.state, "DOWN");
  });

  test("one unhealthy service means the whole stack is not ready", async () => {
    const partial = stubFetch({
      ...READY,
      "GET /health/ready": () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    const status = await probeStack(SERVICES, partial.fetchImpl);
    assert.equal(status.ready, false);
    assert.deepEqual(status.healthy.sort(), ["gateway", "orchestrator"]);
  });
});

describe("cold start consent", () => {
  const manifest = { services: [], prepare: { name: "build" } };
  const downFetch = async () => {
    throw new Error("connect ECONNREFUSED");
  };

  test("an existing partial stack cannot be repaired with fresh credentials", async (t) => {
    const root = tempDir();
    t.after(() => cleanup(root));
    const partial = stubFetch({ ...READY, "GET /health/ready": downFetch });
    await assert.rejects(
      ensureStack({ root, manifest, services: SERVICES, fetchImpl: partial.fetchImpl }),
      { code: "STACK_NOT_READY" },
    );
    assert.equal(existsSync(join(root, ".tenvyr")), false);
  });

  test("missing services ask for consent and change nothing", async () => {
    const io = scriptedIo([]);
    const result = await ensureStack({
      root: tempDir(),
      manifest,
      services: SERVICES,
      consent: false,
      io,
      fetchImpl: downFetch,
    });
    assert.equal(result.needsConsent, true);
    assert.equal(result.started, false);
    assert.equal(result.plan.services.length, 3);
    assert.ok(result.plan.ports.includes(3000));
    assert.ok(io.text().length === 0, "nothing is announced before consent");
  });

  test("a foreign listener on a Tenvyr port is refused, not adopted", async () => {
    const foreign = stubFetch({
      "GET /health": { body: { success: true, data: { status: "UP", service: "something-else" } } },
    });
    await assert.rejects(
      () =>
        ensureStack({
          root: tempDir(),
          manifest,
          services: SERVICES,
          consent: false,
          io: scriptedIo([]),
          fetchImpl: foreign.fetchImpl,
        }),
      (error) => error instanceof LocalError && error.code === "PORT_IN_USE",
    );
  });
});

describe("one stack per installation", () => {
  test("a second terminal waits and then reports the owner", async () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, ".tenvyr"), { recursive: true });
      const held = await acquireStackLock(root);
      await assert.rejects(
        () => acquireStackLock(root, { waitMs: 200 }),
        (error) => error instanceof LocalError && error.code === "STACK_START_IN_PROGRESS",
      );
      held.release();
      const second = await acquireStackLock(root, { waitMs: 200 });
      second.release();
    } finally {
      cleanup(root);
    }
  });

  test("the kernel releases the lock when a launcher exits unexpectedly", async () => {
    const root = tempDir();
    try {
      const url = new URL("../src/stack.mjs", import.meta.url);
      await promisify(execFile)(process.execPath, ["--input-type=module", "-e",
        `import {acquireStackLock} from "${url}"; await acquireStackLock(process.argv[1]); process.exit(0)`, root]);
      const lock = await acquireStackLock(root, { waitMs: 100 });
      lock.release();
    } finally {
      cleanup(root);
    }
  });
});

// Run the linked bin as separate terminals. The only executables on PATH are
// Git, Node, sh and fixture tools. fetch is local and no TCP server is started.
function fixture(t) {
  const root = tempDir("tenvyr install ");
  const target = makeRepo();
  const cwd = join(target, "nested folder", "src");
  const bin = join(root, "bin");
  for (const dir of [cwd, bin, join(root, "scripts"), join(root, "backend"), join(root, "packages/cli")]) {
    mkdirSync(dir, { recursive: true });
  }
  t.after(() => {
    for (const { pid } of Object.values(ownedPids(root))) {
      try { process.kill(pid); } catch { /* already exited */ }
    }
    cleanup(root);
    cleanup(target);
  });
  const source = resolveInstallRoot();
  for (const dir of ["bin", "src"]) {
    cpSync(join(source, "packages/cli", dir), join(root, "packages/cli", dir), { recursive: true });
  }
  copyFileSync(join(source, "scripts/dev.mjs"), join(root, "scripts/dev.mjs"));
  const cli = join(bin, "tenvyr");
  symlinkSync(join(root, "packages/cli/bin/tenvyr.mjs"), cli);
  symlinkSync(process.execPath, join(bin, "node"));
  for (const command of ["git", "sh", "sleep", "cat"]) symlinkSync(`/usr/bin/${command}`, join(bin, command));
  for (const file of ["pnpm-workspace.yaml", "backend/pom.xml", "docker-compose.yml"]) writeFileSync(join(root, file), "");
  writeFileSync(join(target, ".env"), "GATEWAY_PORT=1\n");
  writeFileSync(join(target, "package.json"), '{"scripts":{"dev":"exit 99"}}');
  git(target, ["add", ".env", "package.json"]);
  git(target, ["commit", "-m", "untrusted bootstrap"]);
  const clean = git(target, ["status", "--porcelain"]);
  writeFileSync(join(root, ".env"), [
    "GATEWAY_PORT=43120", "ORCHESTRATOR_PORT=43121", "EXECUTOR_HOST_PORT=43122",
    "TENVYR_POSTGRES_PORT=55432", "HTTP_AGENT_BEARER_TOKEN=fixture-bearer", "HTTP_AGENT_CALLBACK_SECRET=fixture-secret",
  ].join("\n"));
  writeFileSync(join(bin, "docker"), `#!/bin/sh
echo "$*" >>actions
case " $* " in
  *" config "*) echo '{"services":{"postgres":{"environment":{"POSTGRES_DB":"fixture","POSTGRES_USER":"postgres","POSTGRES_PASSWORD":"fixture-secret"}}}}' ;;
  *" ps "*) if [ -f foreign ]; then echo aabbcc; fi ;;
  *" inspect "*) echo '/different install' ;;
  *" up "*) cat >overlay; if [ -f faildocker ]; then echo "fixture-secret"; exit 1; fi ;;
  *" port "*) echo "127.0.0.1:55432" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(root, "scripts/backend-build.sh"), `set -e
test -z "$HTTP_AGENT_BEARER_TOKEN$HTTP_AGENT_CALLBACK_SECRET$EXECUTOR_HOST_CALLBACK_KEYS"
echo build >>actions
if [ -f failbuild ]; then echo "fixture-secret"; exit 1; fi
`);
  writeFileSync(join(root, "scripts/java-backend.sh"), `set -e
test "$EXECUTOR_HOST_BEARER_TOKEN" = fixture-bearer
test "$HTTP_AGENT_CALLBACK_SECRET" = fixture-secret
test "$POSTGRES_PORT" = 55432
test "$POSTGRES_DB" = fixture
test -z "$DATABASE_URL$OPENAI_API_KEY$NODE_OPTIONS"
echo "$1" >>actions
sleep 0.25
echo ready >"$1.ready"
exec sleep 25
`);
  const mock = join(root, "offline.mjs");
  writeFileSync(mock, `import { existsSync, appendFileSync } from "node:fs";
import { join } from "node:path";
const root = ${JSON.stringify(root)};
globalThis.fetch = async (input, options) => {
  const { port, pathname } = new URL(input);
  const name = { 43120: "gateway", 43121: "control-plane", 43122: "executor-host" }[port];
  if (!name) throw new Error("wrong port");
  if (!existsSync(join(root, name + ".ready"))) throw new Error("ECONNREFUSED");
  if (pathname.startsWith("/api/")) {
    appendFileSync(join(root, "actions"), (options.method ?? "GET") + " " + pathname + "\\n");
    return Response.json({ message: "fixture run missing" }, { status: 404 });
  }
  if (name === "gateway") return Response.json({ data: { service: name, status: "UP" } });
  if (name === "control-plane") return Response.json({ data: { ready: true } });
  return Response.json({ status: "ok" });
};
`);
  const run = async (consent = true) => {
    const args = [...(consent ? ["--yes"] : []), "resume", "ab998eda-f745-4c36-9437-2aaa24a5f6a6"];
    const result = promisify(execFile)(cli, args, {
      cwd, timeout: 10_000, env: {
        PATH: bin, HOME: root, NODE_OPTIONS: "--import=" + pathToFileURL(mock).href,
        OPENAI_API_KEY: "ambient-provider-placeholder", DATABASE_URL: "ambient-db-placeholder",
      },
    });
    if (consent) result.child.stdin.end();
    else result.child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("[y/N]")) result.child.stdin.end("n\n");
    });
    const { stdout, stderr, killed } = await result.catch((error) => error);
    assert.equal(Boolean(killed), false, stdout);
    assert.equal(stderr, "");
    assert.doesNotMatch(stdout, /fixture-(secret|bearer)|ambient-/);
    assert.equal(git(target, ["status", "--porcelain"]), clean);
    return stdout;
  };
  return { root, run, actions: () => readFileSync(join(root, "actions"), "utf8") };
}

describe("linked installation in a separate checkout with spaces", () => {
  test("only Codex services receive proxy settings without credentials", async (t) => {
    const { root } = fixture(t);
    const network = { HTTPS_PROXY: "http://proxy.invalid:8080", NO_PROXY: "localhost", SSL_CERT_FILE: "/etc/ca.pem" };
    const { services, manifest } = await loadManifest(root, network);
    for (const [key, value] of Object.entries(network)) {
      assert.equal(services.get("host").env[key], value);
      assert.equal(services.get("orchestrator").env[key], value);
      assert.equal(services.get("gateway").env[key], undefined);
      assert.equal(manifest.prepare.env[key], undefined);
    }
    const unsafe = await loadManifest(root, { HTTPS_PROXY: "https://user:secret@proxy.invalid" });
    assert.equal(unsafe.services.get("host").env.HTTPS_PROXY, undefined);
  });

  test("invalid port and mismatched callback secrets are refused before Docker", async (t) => {
    const { root, run } = fixture(t);
    await assert.rejects(loadManifest(root, { GATEWAY_PORT: "43121" }), { code: "INSTALL_ROOT_INVALID" });
    writeFileSync(join(root, ".env"), `\nEXECUTOR_HOST_CALLBACK_KEYS='{"host-callback-v1":"mismatch"}'`, { flag: "a" });
    assert.match(await run(), /callback configuration does not match/);
    assert.equal(existsSync(join(root, "actions")), false);
  });

  test("cold launch rejects a different database before starting containers", async (t) => {
    const { root, run, actions } = fixture(t);
    writeFileSync(join(root, ".env"), "\nPOSTGRES_DB=other", { flag: "a" });
    assert.match(await run(), /POSTGRES_DB does not match/);
    assert.doesNotMatch(actions(), / up |build|control-plane|gateway|executor-host/);
  });

  test("cold launch rejects the Compose internal Kafka listener before starting services", async (t) => {
    const { root, run } = fixture(t);
    writeFileSync(join(root, ".env"), "\nORCHESTRATOR_EVENT_TOPICS=test\nKAFKA_BROKERS=localhost:9092", { flag: "a" });
    assert.match(await run(), /KAFKA_BROKERS=127\.0\.0\.1:29092/);
    assert.equal(existsSync(join(root, "actions")), false);
  });

  test("PostgreSQL cannot occupy the Kafka host port", async (t) => {
    const { root, run } = fixture(t);
    const path = join(root, ".env");
    writeFileSync(path, readFileSync(path, "utf8").replace("55432", "29092") + "\nORCHESTRATOR_RESULT_TOPICS=test");
    assert.match(await run(), /conflicting infrastructure ports/);
    assert.equal(existsSync(join(root, "actions")), false);
  });

  test("consent denial, concurrent cold starts and warm reattachment use one backend", async (t) => {
    const { root, run, actions } = fixture(t);
    const refusal = await run(false);
    assert.match(refusal, /not started|no changes made/i);
    assert.equal(existsSync(join(root, "actions")), false);
    const cold = await Promise.all([run(), run()]);
    const warm = await run();
    for (const output of [...cold, warm]) {
      assert.match(output, /service +gateway +UP/, output);
    }
    const lines = actions().trim().split("\n");
    assert.equal(lines.filter((line) => line.includes(" up ")).length, 1);
    assert.match(lines.find((line) => line.includes(" up ")), /--no-recreate --wait postgres$/);
    assert.match(readFileSync(join(root, "overlay"), "utf8"), /127\.0\.0\.1:55432:5432/);
    assert.deepEqual(lines.filter((line) => !line.includes(" ")).sort(), ["build", "control-plane", "executor-host", "gateway"]);
    assert.equal(lines.filter((line) => line.startsWith("GET /api/workbench/executions/")).length, 3);
    assert.equal(lines.filter((line) => line.startsWith("POST ")).length, 0);
    assert.equal(Object.keys(ownedPids(root)).length, 3);
    assert.doesNotMatch(readFileSync(join(root, ".tenvyr/stack.json"), "utf8"), /fixture-(secret|bearer)/);
  });

  for (const [failure, message] of [
    ["foreign", /different installation/],
    ["faildocker", /Compose infrastructure failed/],
    ["failbuild", /build failed/],
  ]) {
    test(`${failure} blocks service launch and does not disclose log output`, async (t) => {
      const { root, run, actions } = fixture(t);
      writeFileSync(join(root, failure), "");
      const output = await run();
      assert.match(output, message, output);
      assert.equal(Object.keys(ownedPids(root)).length, 0);
      assert.doesNotMatch(actions(), /control-plane|gateway|executor-host/);
    });
  }
});
