import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { requestFingerprint } from "../src/team.mjs";
import { EXIT, main } from "../src/main.mjs";
import { loadManifest, resolveInstallRoot } from "../src/stack.mjs";
import { cleanup, connectionCards, makeRepo, scriptedIo, stubFetch, teamTemplate } from "./helpers.mjs";

const installRoot = resolveInstallRoot();
const manifest = await loadManifest(installRoot);
const PORT = {
  gateway: manifest.services.get("gateway").port,
  orchestrator: manifest.services.get("orchestrator").port,
  host: manifest.services.get("host").port,
};

const projectionFor = (repoRoot) => ({
  execution: { id: "exec-1", status: "COMPLETED", goal: { preview: "add a regression test" } },
  coordination: {
    run: {
      runId: "run-1",
      phase: "ACCEPTED",
      currentIterationNumber: 1,
      maxIterations: 3,
      remainingDeadlineMs: 0,
      workspace: { workspaceId: "ws-1", path: repoRoot, branch: "main", headSha: "a".repeat(40) },
      executionWorkspace: {
        mode: "git-worktree",
        path: join(repoRoot, "..", "worktree-run-abc"),
        state: "PRESERVED",
        hasUncommittedWork: true,
      },
    },
    iterations: [
      {
        iterationNumber: 1,
        workerManifest: [{ taskId: "t1", status: "COMPLETED" }],
        decisionAction: "ACCEPT",
        decisionReason: "tests pass",
      },
    ],
  },
  attempts: [{ stepId: "t1", attemptNumber: 1, status: "SUCCESS", codexAccountAlias: "primary" }],
  approvals: { pending: 0, decided: 0 },
});

/** Routes for a healthy stack with one eligible workspace and one run. */
function routes(repoRoot, overrides = {}) {
  return {
    "GET /health": ({ url }) =>
      url.port === String(PORT.orchestrator)
        ? { body: { success: true, data: { status: "UP", service: "orchestrator", ready: true } } }
        : { body: { success: true, data: { status: "UP", service: "gateway" } } },
    "GET /health/ready": { body: { status: "ok" } },
    "GET /api/workbench/connections": { body: { cards: connectionCards(), serverTime: "now" } },
    "POST /api/workbench/codex/accounts/refresh": ({ body }) => ({ body: { connectionId: body.connectionId } }),
    "GET /api/workbench/workspaces": {
      body: {
        workspaces: [{ workspaceId: "ws-1", name: "checkout", path: repoRoot, snapshot: { repoRoot } }],
      },
    },
    "GET /api/workbench/commands/team-templates": { body: { templates: [teamTemplate()] } },
    "POST /api/workbench/commands/start-team-run": ({ body }) => ({
      body: {
        action: "start-team-run",
        idempotencyKey: body.idempotencyKey,
        outcome: "executed",
        result: { executionId: "exec-1", runId: "run-1", iterationNumber: 1 },
      },
    }),
    "GET /api/workbench/executions/exec-1": { body: projectionFor(repoRoot) },
    "GET /api/executions/exec-1/events": { body: { success: true, data: { events: [], next: null } } },
    "GET /api/workbench/executions/exec-1/diff": {
      body: {
        schemaVersion: 1,
        executionId: "exec-1",
        known: true,
        files: [{ path: "src/retry.ts", status: "M", additions: 4, deletions: 1, binary: false }],
        patch: "diff --git a/src/retry.ts\n+fixed\n",
        patchBytes: 30,
      },
    },
    "GET /api/workbench/executions/exec-2": { body: projectionFor(repoRoot) },
    ...overrides,
  };
}

const runCli = async (args, repoRoot, io, fetchImpl) =>
  main(["--goal", "add a regression test", ...args], {
    cwd: repoRoot,
    io,
    env: { XDG_STATE_HOME: join(repoRoot, ".git") },
    stdout: { write() {}, isTTY: false },
    fetchImpl,
  });

describe("one goal, one execution", () => {
  test("cold attach, team preview, one submission, then observe and detach", async () => {
    const repo = makeRepo();
    try {
      const stub = stubFetch(routes(repo));
      const io = scriptedIo(["/status", "/diff", "/exit"]);
      const code = await runCli(["--yes"], repo, io, stub.fetchImpl);
      assert.equal(code, EXIT.OK, io.text());

      const submissions = stub.calls.filter((call) => call.path === "/api/workbench/commands/start-team-run");
      assert.equal(submissions.length, 1, "exactly one submission");
      const body = submissions[0].body;
      assert.equal(body.goal, "add a regression test");
      assert.equal(body.executionIsolation, "git-worktree");
      assert.deepEqual(body.workspace, { workspaceId: "ws-1" });
      assert.equal(body.config.planner.name, "conn:codex");
      assert.equal(body.config.maxIterations, 3);
      assert.match(body.idempotencyKey, /^[0-9a-f-]{36}$/);

      // The record holds the key and intent, never the goal text.
      const record = readFileSync(join(repo, ".git", "tenvyr", requestFingerprint({ installRoot, repo }), ".tenvyr", "cli-state.json"), "utf8");
      assert.equal(record.includes("add a regression test"), false);
      assert.match(record, new RegExp(`"key": "${body.idempotencyKey}"`));

      assert.match(io.text(), /execution {3}exec-1/);
      assert.match(io.text(), /src\/retry\.ts\s+\+4 -1/);
      assert.match(io.text(), /reconnect: tenvyr resume exec-1/);
      assert.equal(stub.calls.filter((call) => call.path.endsWith("/cancel")).length, 0);
    } finally {
      cleanup(repo);
    }
  });

  test("a lost response is reconciled by retrying the same key", async () => {
    const repo = makeRepo();
    try {
      const seen = [];
      const stub = stubFetch(
        routes(repo, {
          "POST /api/workbench/commands/start-team-run": ({ body }) => {
            seen.push(body.idempotencyKey);
            if (seen.length === 1) throw new Error("socket hang up");
            return {
              body: {
                action: "start-team-run",
                idempotencyKey: body.idempotencyKey,
                outcome: "duplicate",
                result: { executionId: "exec-1", runId: "run-1" },
              },
            };
          },
        }),
      );
      const io = scriptedIo(["/exit"]);
      const code = await runCli(["--yes"], repo, io, stub.fetchImpl);
      assert.equal(code, EXIT.OK, io.text());
      assert.equal(seen.length, 2, "one retry");
      assert.equal(seen[0], seen[1], "the retry reuses the same idempotency key");
      assert.match(io.text(), /lost the response; retrying the same idempotency key once/);
      assert.match(io.text(), /execution {3}exec-1 · duplicate/);

      // The operator record keeps the original intent, not a second submission.
      const record = JSON.parse(readFileSync(join(repo, ".git", "tenvyr", requestFingerprint({ installRoot, repo }), ".tenvyr", "cli-state.json"), "utf8"));
      const entries = record.submissions.filter((entry) => entry.key === seen[0]);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].executionId, "exec-1");
    } finally {
      cleanup(repo);
    }
  });

  test("after a hard transport loss a restart reuses the recorded key", async () => {
    const repo = makeRepo();
    try {
      const down = stubFetch(
        routes(repo, {
          "POST /api/workbench/commands/start-team-run": () => {
            throw new Error("ECONNREFUSED");
          },
        }),
      );
      const firstIo = scriptedIo([]);
      assert.equal(await runCli(["--yes"], repo, firstIo, down.fetchImpl), EXIT.TRANSPORT);
      const keyLine = firstIo.lines.find((line) => line.startsWith("recovery"));
      assert.ok(keyLine, firstIo.text());
      const firstKey = keyLine.split("key ")[1].split(" ")[0];

      // Restart: same intent must reuse the key, not invent a second submission.
      const second = stubFetch(routes(repo));
      const secondIo = scriptedIo(["/exit"]);
      assert.equal(await runCli(["--yes"], repo, secondIo, second.fetchImpl), EXIT.OK, secondIo.text());
      const posted = second.calls.filter((call) => call.path === "/api/workbench/commands/start-team-run");
      assert.equal(posted.length, 1);
      assert.equal(posted[0].body.idempotencyKey, firstKey);
    } finally {
      cleanup(repo);
    }
  });

  test("explicit Codex worker write access applies only to the first isolated run", async () => {
    const repo = makeRepo();
    try {
      const stub = stubFetch(routes(repo));
      const io = scriptedIo(["/new", "add a regression test", "/exit"]);
      const args = ["--yes", "--codex-session-hours", "1", "--workers", "conn:codex", "--codex-worker-write"];
      assert.equal(await runCli(args, repo, io, stub.fetchImpl), EXIT.OK, io.text());
      const posts = stub.calls.filter(call => call.path.endsWith("/start-team-run"));
      assert.equal(posts[0].body.config.maxWorkersPerIteration, 1);
      assert.equal(posts[0].body.executionIsolation, "git-worktree");
      assert.deepEqual(posts[0].body.codexSession, { consent: true, retentionHours: 1, workerWrite: true });
      assert.equal(posts[1].body.codexSession, undefined);
    } finally { cleanup(repo); }
  });

  test("a completed submission gets a new key on /new and does not carry session consent", async () => {
    const repo = makeRepo();
    try {
      const stub = stubFetch(routes(repo));
      const io = scriptedIo(["/new", "add a regression test", "/exit"]);
      assert.equal(await runCli(["--yes", "--codex-session-hours", "2"], repo, io, stub.fetchImpl), EXIT.OK, io.text());
      const posts = stub.calls.filter(call => call.path.endsWith("/start-team-run"));
      assert.equal(posts.length, 2);
      assert.notEqual(posts[0].body.idempotencyKey, posts[1].body.idempotencyKey);
      assert.deepEqual(posts[0].body.codexSession, { consent: true, retentionHours: 2 });
      assert.equal(posts[1].body.codexSession, undefined);
    } finally { cleanup(repo); }
  });

  test("lost receipts are recovered from history before checking mutated quota and checkout", async () => {
    const repo = makeRepo();
    try {
      const broken = stubFetch(routes(repo, {
        "POST /api/workbench/commands/start-team-run": () => { throw new Error("ECONNRESET"); },
      }));
      assert.equal(await runCli(["--yes"], repo, scriptedIo([]), broken.fetchImpl), EXIT.TRANSPORT);
      const { idempotencyKey } = broken.calls.find(call => call.path.endsWith("/start-team-run")).body;
      writeFileSync(join(repo, "dirty"), "new changes");
      const retry = stubFetch(routes(repo, {
        "GET /api/workbench/commands/audit": { body: { items: [{ action: "start-team-run", idempotencyKey,
          outcome: { executionId: "exec-1", runId: "run-1" } }] } },
        "GET /api/workbench/connections": { body: { cards: [] } },
      }));
      const io = scriptedIo(["/exit"]);
      assert.equal(await runCli(["--yes"], repo, io, retry.fetchImpl), EXIT.OK, io.text());
      assert.equal(retry.calls.some(call => call.method === "POST"), false);
      assert.match(io.text(), /reattached  exec-1/);
    } finally { cleanup(repo); }
  });

  test("explicit exhausted accounts require a separate decision even with --yes", async () => {
    const repo = makeRepo();
    try {
      const cards = connectionCards();
      cards[0].codexAccount.state = "RATE_LIMITED";
      const stub = stubFetch(routes(repo, { "GET /api/workbench/connections": { body: { cards } } }));
      assert.equal(await runCli(["--yes", "--planner", "conn:codex"], repo, scriptedIo(["n"]), stub.fetchImpl), EXIT.REFUSED);
      assert.equal(stub.calls.some(call => call.path.endsWith("/start-team-run")), false);
    } finally { cleanup(repo); }
  });

  test("a dirty checkout is refused unless shared mode is explicit", async () => {
    const repo = makeRepo();
    try {
      writeFileSync(join(repo, "local.txt"), "uncommitted\n");
      const stub = stubFetch(routes(repo));
      const io = scriptedIo([]);
      assert.equal(await runCli(["--yes"], repo, io, stub.fetchImpl), EXIT.REFUSED);
      assert.match(io.text(), /commit or stash outside Tenvyr, or re-run with --shared/);
      assert.equal(stub.calls.filter((call) => call.path.endsWith("/start-team-run")).length, 0);
    } finally {
      cleanup(repo);
    }
  });

  test("a dry run prints the frozen request and submits nothing", async () => {
    const repo = makeRepo();
    try {
      const stub = stubFetch(routes(repo));
      const io = scriptedIo([]);
      assert.equal(await runCli(["--yes", "--dry-run"], repo, io, stub.fetchImpl), EXIT.OK);
      assert.match(io.text(), /"executionIsolation": "git-worktree"/);
      assert.match(io.text(), /dry run — nothing was submitted/);
      assert.equal(stub.calls.filter((call) => call.path.endsWith("/start-team-run")).length, 0);
    } finally {
      cleanup(repo);
    }
  });

  test("resume refuses a run that belongs to another checkout", async () => {
    const repo = makeRepo();
    try {
      const stub = stubFetch(routes("/some/other/checkout"));
      const io = scriptedIo([]);
      const code = await main(["resume", "exec-1"], {
        cwd: repo,
        io,
        env: {},
        stdout: { write() {}, isTTY: false },
        fetchImpl: stub.fetchImpl,
      });
      assert.equal(code, EXIT.REFUSED);
      assert.match(io.text(), /belongs to \/some\/other\/checkout/);
      assert.equal(existsSync(join(repo, ".git")), true, "the checkout is untouched");
    } finally {
      cleanup(repo);
    }
  });
});
