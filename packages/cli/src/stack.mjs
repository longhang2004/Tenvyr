/**
 * Startup uses only the installed launcher, never the caller's checkout.
 * Attach to a fully healthy local stack or launch one intact Java manifest.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  closeSync, constants, existsSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { LocalError } from "./repo.mjs";

const SERVICES = ["orchestrator", "gateway", "host"];
const READY_MS = 180_000;
const SETUP_MS = 900_000 + 240_000 + READY_MS;
const PROBE_MS = 1500;

export function resolveInstallRoot(explicit = process.env.TENVYR_HOME) {
  const root = explicit ?? fileURLToPath(new URL("../../../", import.meta.url));
  if (!isAbsolute(root) || !["pnpm-workspace.yaml", "scripts/dev.mjs", "scripts/java-backend.sh", "backend/pom.xml"]
    .every((marker) => existsSync(join(root, marker)))) {
    throw new LocalError(
      "INSTALL_ROOT_INVALID", "cannot locate a complete Tenvyr installation",
      "Link the bin from packages/cli or set TENVYR_HOME to the absolute path of a trusted Tenvyr checkout.",
    );
  }
  return realpathSync(root);
}

// Never forward proxy credentials, URL parameters or the caller's provider environment.
export function codexNetworkEnv(env) {
  const network = {};
  const proxy = URL.parse(env.HTTPS_PROXY);
  if (proxy && ["http:", "https:"].includes(proxy.protocol) && !proxy.username && !proxy.password
      && proxy.pathname === "/" && !proxy.search && !proxy.hash) {
    network.HTTPS_PROXY = proxy.origin;
    if (env.NO_PROXY) network.NO_PROXY = env.NO_PROXY;
  }
  if (env.SSL_CERT_FILE && isAbsolute(env.SSL_CERT_FILE)) network.SSL_CERT_FILE = env.SSL_CERT_FILE;
  return network;
}

/** Keep ambient database, provider, Git, shell and Compose overrides out of the backend. */
export async function loadManifest(root, caller = process.env, target = null) {
  const inTarget = (path) => target && (path === target || path.startsWith(`${target}/`));
  if (inTarget(root) || [".env", "scripts/dev.mjs", "scripts/backend-build.sh", "scripts/java-backend.sh", "docker-compose.yml"]
    .some((file) => existsSync(join(root, file)) && inTarget(realpathSync(join(root, file))))) {
    throw new LocalError("INSTALL_ROOT_INVALID", "use a separate trusted Tenvyr installation outside the target repository");
  }
  const launcher = await import(pathToFileURL(join(root, "scripts/dev.mjs")).href);
  const inherited = {};
  for (const name of [
    "HOME", "USER", "LANG", "JAVA_HOME", "GOPATH", "TENVYR_MAVEN_OFFLINE", "TENVYR_BACKEND",
    "TENVYR_EXECUTOR_HOST", "GATEWAY_PORT", "ORCHESTRATOR_PORT", "EXECUTOR_HOST_PORT",
    "TENVYR_POSTGRES_PORT", "EXECUTOR_HOST_ALLOWED_ROOT", "TENVYR_WORKSPACE_ROOT", "EXECUTOR_HOST_STATE_DIR",
  ]) {
    if (caller[name] !== undefined) inherited[name] = caller[name];
  }
  inherited.PATH = (caller.PATH ?? "/usr/bin:/bin").split(":").filter((path) => {
    if (!isAbsolute(path)) return false;
    try { return !inTarget(realpathSync(path)); } catch { return false; }
  }).join(":");
  const env = launcher.loadDotEnv(root, inherited);
  const manifest = launcher.buildManifest(env);
  if (manifest.prepare) {
    // The build never needs database credentials, provider configuration or generated callback keys.
    const { PATH, HOME, USER, LANG, JAVA_HOME, GOPATH, TENVYR_MAVEN_OFFLINE } = env;
    manifest.prepare.env = { PATH, HOME, USER, LANG, JAVA_HOME, GOPATH, TENVYR_MAVEN_OFFLINE };
  }
  const services = new Map(manifest.services.map((s) => [s.name, s]));
  manifest.codexEnv = codexNetworkEnv(caller);
  if (caller.TENVYR_CODEX_WRITE_REPO) manifest.codexEnv.TENVYR_CODEX_WRITE_REPO = caller.TENVYR_CODEX_WRITE_REPO;
  const ports = new Set();
  for (const name of SERVICES) {
    const service = services.get(name);
    const port = service?.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || ports.has(port) || service.url !== `http://127.0.0.1:${port}`) {
      throw new LocalError("INSTALL_ROOT_INVALID", `invalid or conflicting ${name} port in the installation`);
    }
    ports.add(port);
  }
  return { manifest, services, backend: env.TENVYR_BACKEND ?? "java" };
}

export function manifestFingerprint(manifest) {
  const shape = manifest.services.map(({ name, url, command, args }) => ({ name, url, command, args }));
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 16);
}

export const READINESS = {
  gateway: {
    path: "/health",
    ok: (data) => data?.service === "gateway" && data.status === "UP",
    detail: "expected data.service=gateway and data.status=UP",
  },
  orchestrator: {
    path: "/health",
    ok: (data) => data?.ready === true && (data.service === undefined || data.service === "orchestrator"),
    detail: "expected data.ready=true",
  },
  host: {
    path: "/health/ready",
    ok: (body) => body?.status === "ok",
    detail: "expected HTTP 200 and status=ok",
  },
};

export async function probeService({ name, url }, fetchImpl = globalThis.fetch) {
  const rule = READINESS[name];
  const signal = AbortSignal.timeout(PROBE_MS);
  try {
    const response = await fetchImpl(`${url}${rule.path}`, {
      signal, redirect: "manual", headers: { Accept: "application/json" },
    });
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body ?? []) {
      bytes += chunk.length;
      if (bytes > 65_536) throw new Error("oversized health response");
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (response.status === 200 && rule.ok(name === "host" ? body : body?.data)) {
      return { name, url, state: "UP", status: response.status };
    }
    return { name, url, state: "UNRELATED", status: response.status, detail: rule.detail };
  } catch (error) {
    // Only a refused TCP connection is evidence of a vacant port.
    const refused = (error.cause?.code ?? error.code) === "ECONNREFUSED" || /^(connect )?ECONNREFUSED\b/.test(error.message);
    return { name, url, state: refused ? "DOWN" : "UNRELATED", detail: signal.aborted ? "timeout" : rule.detail };
  }
}

export async function probeStack(services, fetchImpl = globalThis.fetch) {
  const results = await Promise.all(SERVICES.map((name) => probeService(services.get(name), fetchImpl)));
  return {
    ready: results.every((result) => result.state === "UP"),
    services: results,
    healthy: results.filter((result) => result.state === "UP").map((result) => result.name),
    unrelated: results.filter((result) => result.state === "UNRELATED"),
  };
}

/** Linux abstract sockets are atomic and released by the kernel even after SIGKILL. */
export async function acquireStackLock(root, { waitMs = SETUP_MS } = {}) {
  const path = "\0tenvyr-" + createHash("sha256").update(realpathSync(root)).digest("hex");
  const deadline = Date.now() + waitMs;
  for (;;) {
    const server = createServer((socket) => socket.destroy());
    try {
      await once(server.listen(path), "listening");
      return { release: () => server.close() };
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      if (Date.now() >= deadline) {
        throw new LocalError("STACK_START_IN_PROGRESS", "another tenvyr is starting this installation", "Retry once it finishes.");
      }
      await sleep(Math.min(250, deadline - Date.now()));
    }
  }
}

export function stateDir(root) {
  return join(root, ".tenvyr");
}

// /proc field 22 distinguishes the original detached child from a recycled PID.
export function processStart(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? null : fields[19];
  } catch {
    return null;
  }
}

export function ownedPids(root) {
  try {
    const { services } = JSON.parse(readFileSync(join(stateDir(root), "stack.json"), "utf8"));
    return Object.fromEntries(Object.entries(services).filter(([name, record]) =>
      SERVICES.includes(name) && record?.start && record.start === processStart(record.pid)));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new LocalError("STACK_NOT_READY", "cannot verify the local stack ownership record", "Inspect .tenvyr/stack.json before restarting.");
  }
}

export function spawnLogged(root, { command, args, env, name, cwd }, input = null) {
  const dir = join(stateDir(root), "logs");
  for (const path of [stateDir(root), dir]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (realpathSync(path) !== path) throw new LocalError("INSTALL_ROOT_INVALID", "unexpected symlink in the stack log directory");
  }
  const out = openSync(join(dir, `${name}.log`), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    const child = spawn(command, args, {
      cwd, env, detached: true, stdio: [input ? "pipe" : "ignore", out, out],
    });
    if (input) {
      child.stdin.on("error", () => {}); // EPIPE if Compose rejects the overlay. Its exit code is authoritative.
      child.stdin.end(input);
    }
    return child;
  } finally {
    closeSync(out);
  }
}

function remaining(deadline) {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new LocalError("STACK_NOT_READY", "stack startup deadline exceeded");
  return ms;
}

async function runSetup(root, spec, deadline, input) {
  const timeout = remaining(deadline);
  const child = spawnLogged(root, spec, input);
  const timer = setTimeout(() => {
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
    }
  }, timeout);
  try {
    const [code] = await once(child, "exit");
    if (code !== 0) throw new Error();
  } catch {
    const docker = spec.name === "infra";
    throw new LocalError(
      docker ? "STACK_NOT_READY" : "BACKEND_BUILD_FAILED",
      docker ? "Docker Compose infrastructure failed to start" : "Java/Go build failed. Check Java 17+, Maven and Go 1.23+.",
      `Inspect ${stateDir(root)}/logs/${spec.name}.log and retry.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function coldPlan(manifest, services, status) {
  const env = services.get("host").env ?? {};
  let transports;
  try { transports = JSON.parse(env.AGENT_TRANSPORT_CONFIG || "{}"); } catch {
    throw new LocalError("INSTALL_ROOT_INVALID", "invalid AGENT_TRANSPORT_CONFIG in the installation");
  }
  const kafka = env.ORCHESTRATOR_EVENT_TOPICS?.trim() || env.ORCHESTRATOR_RESULT_TOPICS?.trim() ||
    Object.values(transports ?? {}).some((entry) => entry?.kind === "kafka");
  const infra = kafka ? ["postgres", "kafka"] : ["postgres"];
  const dbPort = Number(env.TENVYR_POSTGRES_PORT ?? env.POSTGRES_PORT ?? 5432);
  const ports = SERVICES.map((name) => services.get(name).port);
  if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535 ||
      (env.POSTGRES_PORT && Number(env.POSTGRES_PORT) !== dbPort) ||
      ports.includes(dbPort) || (kafka && [dbPort, ...ports].some((port) => [9092, 29092].includes(port)))) {
    throw new LocalError("INSTALL_ROOT_INVALID", "invalid or conflicting infrastructure ports");
  }
  // Match dev.mjs: stale target directories cannot prove that the classpath and migration ledger match the installation.
  const build = Boolean(manifest.prepare);
  return {
    services: status.services, ports, dbPort, build, kafka: Boolean(kafka), infraServices: infra,
    infra: [`Docker Compose PostgreSQL (127.0.0.1:${dbPort})`, ...(kafka ? ["Kafka + ZooKeeper (9092, 29092)"] : []),
      ...(build ? ["Java/Go build"] : []), "database migrations and recovery"],
  };
}

async function startInfrastructure(root, plan, env, deadline) {
  // Do not implicitly read COMPOSE_FILE, target .env files or remote Docker overrides.
  const dockerEnv = {
    PATH: env.PATH, HOME: env.HOME, TENVYR_POSTGRES_PORT: String(plan.dbPort),
    COMPOSE_DISABLE_ENV_FILE: "1", DOCKER_CONTEXT: "default",
  };
  const compose = ["compose", "-f", join(root, "docker-compose.yml")];
  const docker = async (args) => {
    try {
      const { stdout } = await promisify(execFile)("docker", args, {
        cwd: root, env: dockerEnv, timeout: Math.min(remaining(deadline), 15_000),
      });
      return stdout.trim();
    } catch {
      throw new LocalError("STACK_NOT_READY", "Docker Compose preflight failed", "Check the local Docker daemon and Docker Compose v2.");
    }
  };
  const config = await docker([...compose, "config", "--format", "json", "postgres"]);
  let postgres;
  try {
    postgres = JSON.parse(config).services?.postgres?.environment;
  } catch {
    throw new LocalError("INSTALL_ROOT_INVALID", "Unable to read the local PostgreSQL service configuration");
  }
  for (const key of ["POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD"]) {
    if (!postgres?.[key] || (env[key] !== undefined && env[key] !== postgres[key])) {
      throw new LocalError("INSTALL_ROOT_INVALID", key + " does not match the installation's Compose database");
    }
    env[key] = postgres[key];
  }
  const ids = await docker([...compose, "ps", "--all", "--quiet", ...plan.infraServices, ...(plan.kafka ? ["zookeeper"] : [])]);
  if (ids) {
    const owners = await docker(["inspect", "--format", '{{index .Config.Labels "com.docker.compose.project.working_dir"}}', ...ids.split(/\s+/)]);
    if (owners.split("\n").some((owner) => owner !== root)) {
      throw new LocalError("STACK_NOT_READY", "existing Compose infrastructure belongs to a different installation");
    }
  }

  // Compose 2.24.4+ binds new infrastructure on loopback without recreating existing containers.
  const overlay = `services:
  postgres:
    ports: !override ["127.0.0.1:${plan.dbPort}:5432"]
` + (plan.kafka ? '  kafka:\n    ports: !override ["127.0.0.1:9092:9092", "127.0.0.1:29092:29092"]\n' : "");
  await runSetup(root, {
    name: "infra", command: "docker", cwd: root, env: dockerEnv,
    args: [...compose, "-f", "-", "up", "-d", "--no-recreate", "--wait", ...plan.infraServices],
  }, Math.min(deadline, Date.now() + 240_000), overlay);
  const published = await docker([...compose, "port", "postgres", "5432"]);
  if (![`127.0.0.1:${plan.dbPort}`, `0.0.0.0:${plan.dbPort}`].includes(published)) {
    throw new LocalError("PORT_IN_USE", "the configured database port does not belong to the installation's PostgreSQL container");
  }
}

function checkColdConfig(services, plan) {
  const env = services.get("host").env;
  if (plan.kafka && /^(localhost|127\.0\.0\.1|kafka):9092$/i.test(env.KAFKA_BROKERS?.trim())) {
    throw new LocalError("INSTALL_ROOT_INVALID", "Compose port 9092 advertises the container-only Kafka address",
      "Set KAFKA_BROKERS=127.0.0.1:29092 in the installation's .env or remove the override.");
  }
  const gateway = services.get("gateway").url;
  const orchestrator = services.get("orchestrator").url;
  const host = services.get("host").url;
  let callbackKeys;
  try { callbackKeys = JSON.parse(env.EXECUTOR_HOST_CALLBACK_KEYS); } catch { /* rejected below */ }
  if (!env.HTTP_AGENT_BEARER_TOKEN?.trim() || !env.HTTP_AGENT_CALLBACK_SECRET?.trim() ||
      callbackKeys?.["host-callback-v1"] !== env.HTTP_AGENT_CALLBACK_SECRET ||
      env[env.EXECUTOR_HOST_BEARER_TOKEN_ENV ?? "EXECUTOR_HOST_BEARER_TOKEN"] !== env.HTTP_AGENT_BEARER_TOKEN) {
    throw new LocalError("INSTALL_ROOT_INVALID", "the installation's bearer or callback configuration does not match the executor");
  }
  if ((env.TENVYR_BACKEND ?? "java") !== "java" || env.TENVYR_EXECUTOR_HOST?.trim() === "rust" ||
      env.GATEWAY_URL !== gateway || env.ORCHESTRATOR_URL !== orchestrator ||
      env.LOCAL_EXECUTOR_HOST_URL !== `${host}/v1/runs` || env.HTTP_AGENT_CALLBACK_BASE_URL !== orchestrator ||
      [env.GATEWAY_HOST, env.ORCHESTRATOR_HOST, env.POSTGRES_HOST].some((value) => value && !["127.0.0.1", "localhost"].includes(value)) ||
      env.DATABASE_URL) {
    throw new LocalError("INSTALL_ROOT_INVALID", "cold start requires the local Java manifest and Compose database",
      "Check the installation's .env or start the configured stack separately, then attach.");
  }
  env.POSTGRES_HOST = "127.0.0.1";
  env.POSTGRES_PORT = String(plan.dbPort);
}

function checkVacant(root, status) {
  if (status.unrelated.length) {
    const names = status.unrelated.map(({ name, url }) => `${name} ${url}`).join(", ");
    throw new LocalError("PORT_IN_USE", `unexpected listener or timeout on ${names}`, "Check the listener and the installation's ports.");
  }
  if (status.healthy.length || Object.keys(ownedPids(root)).length) {
    throw new LocalError("STACK_NOT_READY", "partial stack detected. Cannot verify matching bearer and callback secrets.",
      "Restore the original stack with its original settings, or drain active runs and stop that stack before retrying.");
  }
}

export async function ensureStack({ root, manifest, services, consent = false, io, fetchImpl = globalThis.fetch }) {
  const deadline = Date.now() + SETUP_MS;
  const lock = await acquireStackLock(root);
  try {
    const status = await probeStack(services, fetchImpl);
    if (status.ready) return { started: false, status, adopted: Object.keys(ownedPids(root)) };
    checkVacant(root, status);
    const plan = coldPlan(manifest, services, status);
    if (!consent) return { started: false, needsConsent: true, status, plan };

    checkColdConfig(services, plan);
    io?.say?.(`Starting the local stack. Logs in ${stateDir(root)}/logs`);
    await startInfrastructure(root, plan, services.get("host").env, deadline);
    if (plan.build) {
      await runSetup(root, manifest.prepare, Math.min(deadline, Date.now() + 900_000));
    }

    // Setup may take minutes. Recheck after Docker/build before touching any application port.
    const afterSetup = await probeStack(services, fetchImpl);
    if (afterSetup.ready) return { started: false, status: afterSetup };
    checkVacant(root, afterSetup);
    const started = {};
    for (const name of SERVICES) {
      remaining(deadline);
      const service = services.get(name);
      // Infrastructure fills in the shared database settings before we scope Codex settings to the two services.
      const env = name === "gateway" ? service.env : { ...manifest.codexEnv, ...service.env };
      const child = spawnLogged(root, { ...service, env });
      try {
        await once(child, "spawn");
      } catch {
        throw new LocalError("STACK_NOT_READY", `could not start ${name}`, "Check the Java installation and launcher permissions.");
      }
      child.unref();
      const start = processStart(child.pid);
      if (!start) throw new LocalError("STACK_NOT_READY", `${name} exited during startup`, `Inspect ${stateDir(root)}/logs.`);
      started[name] = { pid: child.pid, start, url: service.url };
      const path = join(stateDir(root), "stack.json");
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ services: started }), { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
      io?.say?.(`  started ${name} (pid ${child.pid}) → ${service.url}`);
    }

    const readyBy = Math.min(deadline, Date.now() + READY_MS);
    while (Date.now() < readyBy) {
      const current = await probeStack(services, fetchImpl);
      const exited = SERVICES.find((name) => processStart(started[name].pid) !== started[name].start);
      if (exited) throw new LocalError("STACK_NOT_READY", `${exited} exited during startup`, `Inspect ${stateDir(root)}/logs.`);
      if (current.ready) return { started: true, status: current, adopted: Object.keys(started) };
      await sleep(500);
    }
    throw new LocalError("STACK_NOT_READY", "stack readiness deadline exceeded", `Inspect ${stateDir(root)}/logs.`);
  } finally {
    lock.release();
  }
}
