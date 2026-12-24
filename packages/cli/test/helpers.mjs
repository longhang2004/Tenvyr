/**
 * Shared fixtures for the CLI tests: throwaway Git checkouts, a scripted
 * terminal and a routing fetch stub. No network, no services, no providers.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tempDir(prefix = "tenvyr-cli-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

/** A committed, clean Git checkout. */
export function makeRepo({ name = "checkout with spaces", commit = true } = {}) {
  const root = join(tempDir(), name);
  mkdirSync(root, { recursive: true });
  git(root, ["init", "--initial-branch=main"]);
  git(root, ["config", "user.name", "Tenvyr test"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  if (commit) {
    writeFileSync(join(root, "README.md"), "fixture\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-m", "fixture"]);
  }
  return root;
}

export function cleanup(root) {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* best effort on Windows file locks */
  }
}

/** Scripted terminal: assert on what the CLI said, feed it answers. */
export function scriptedIo(answers = []) {
  const lines = [];
  const prompts = [];
  const queue = [...answers];
  const signals = [];
  return {
    lines,
    prompts,
    say(line) {
      for (const part of String(line).split("\n")) lines.push(part);
    },
    ask(prompt) {
      prompts.push(prompt);
      const next = queue.shift();
      return Promise.resolve(next === undefined ? null : next);
    },
    onSignal(handler) {
      signals.push(handler);
    },
    signal() {
      for (const handler of signals) handler();
    },
    close() {},
    text() {
      return lines.join("\n");
    },
  };
}

/**
 * Routing fetch stub. `routes` is a map of `"METHOD /path"` (query stripped)
 * to a handler receiving `{ url, method, body }` and returning
 * `{ status, body }` or throwing.
 */
export function stubFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(String(url));
    const method = (options.method ?? "GET").toUpperCase();
    const key = `${method} ${parsed.pathname}`;
    const body = options.body ? JSON.parse(String(options.body)) : null;
    calls.push({ method, path: parsed.pathname, url: String(url), body });
    const handler = routes[key] ?? routes[key.replace(/\/[^/]+$/, "/:id")] ?? routes[`* ${parsed.pathname}`];
    if (!handler) {
      return new Response(JSON.stringify({ message: `no stub for ${key}` }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    let outcome;
    try {
      outcome = typeof handler === "function" ? await handler({ url: parsed, method, body, calls }) : handler;
    } catch (error) {
      throw error;
    }
    const status = outcome?.status ?? 200;
    const payload = outcome?.body ?? {};
    return new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

export const READY_ROUTES = {
  "GET /health": ({ url }) =>
    url.port === "3001"
      ? { body: { success: true, data: { status: "UP", service: "orchestrator", ready: true } } }
      : { body: { success: true, data: { status: "UP", service: "gateway" } } },
  "GET /health/ready": { status: 200, body: { status: "ok" } },
};

/** Two connection cards: one healthy codex account and one opencode. */
export function connectionCards() {
  return [
    {
      connectionId: "conn:codex",
      name: "codex",
      runtimeKind: "codex",
      executorId: "local-host",
      status: "AVAILABLE",
      reasonCode: null,
      revoked: false,
      codexAccount: { alias: "primary", state: "READY" },
      codexTransport: "app-server",
      capabilities: [
        { key: "invocation", supported: true, source: "configured" },
        { key: "structuredResult", supported: true, source: "configured" },
      ],
    },
    {
      connectionId: "conn:opencode",
      name: "opencode",
      runtimeKind: "opencode",
      executorId: "local-host",
      status: "AVAILABLE",
      reasonCode: null,
      revoked: false,
      capabilities: [
        { key: "invocation", supported: true, source: "configured" },
        { key: "structuredResult", supported: true, source: "configured" },
      ],
    },
  ];
}

export function teamTemplate() {
  return {
    templateId: "software-engineering",
    name: "Software Engineering",
    defaultBounds: {
      maxIterations: 3,
      maxWorkersPerIteration: 4,
      maxTotalWorkers: 12,
      loopDeadlineMs: 3_600_000,
      delegationDepthMax: 1,
    },
  };
}
