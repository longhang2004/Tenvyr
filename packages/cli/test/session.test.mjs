import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { Conversation } from "../src/session.mjs";
import { scriptedIo } from "./helpers.mjs";

const running = {
  execution: { id: "exec-1", status: "RUNNING", goal: { preview: "fix retries" } },
  coordination: {
    run: {
      runId: "run-1",
      phase: "WORKING",
      currentIterationNumber: 1,
      maxIterations: 3,
      remainingDeadlineMs: 60_000,
    },
    iterations: [{ iterationNumber: 1, workerManifest: [{ taskId: "t1", status: "RUNNING" }] }],
  },
  attempts: [],
  approvals: { pending: 0, decided: 0 },
};

const waiting = {
  ...running,
  coordination: {
    ...running.coordination,
    run: { ...running.coordination.run, phase: "WAITING_FOR_HUMAN", waitReason: "verifier wants a human" },
    iterations: [{ iterationNumber: 1, workerManifest: [], decisionAction: "WAIT_FOR_HUMAN", decisionReason: "risky edit" }],
  },
};

const accepted = {
  execution: { id: "exec-1", status: "COMPLETED", goal: { preview: "fix retries" } },
  coordination: {
    ...running.coordination,
    run: {
      ...running.coordination.run,
      phase: "ACCEPTED",
      executionWorkspace: { mode: "git-worktree", path: "/worktrees/run-abc", state: "PRESERVED", hasUncommittedWork: true },
    },
    iterations: [{ iterationNumber: 1, workerManifest: [{ taskId: "t1", status: "COMPLETED" }], decisionAction: "ACCEPT" }],
  },
  attempts: [{ stepId: "t1", attemptNumber: 1, status: "SUCCESS", codexAccountAlias: "primary" }],
  approvals: { pending: 0, decided: 0 },
};

class FakeClient {
  constructor({ projection = running, diff = null, child = null } = {}) {
    this.projection = projection;
    this.diff = diff;
    this.child = child;
    this.calls = [];
  }

  async getExecution(id) {
    this.calls.push(["getExecution", id]);
    return this.projection;
  }

  async listEvents() {
    return { events: [], next: null };
  }

  async getExecutionDiff(id) {
    this.calls.push(["getExecutionDiff", id]);
    if (!this.diff) throw new Error("HTTP 404");
    return this.diff;
  }

  async getCapsule(id) {
    this.calls.push(["getCapsule", id]);
    return { capsule: { coordination: { run: { config: { schemaVersion: 1, marker: "frozen" } } } } };
  }

  async resolveWait(runId, approve, key) {
    this.calls.push(["resolveWait", runId, approve, key]);
    return { action: "resolve-wait", idempotencyKey: key, outcome: "executed", result: { runId, phase: "PLANNING" } };
  }

  async cancelExecution(id, key) {
    this.calls.push(["cancelExecution", id, key]);
    return { action: "cancel-execution", idempotencyKey: key, outcome: "executed", result: { executionId: id } };
  }

  async continueExecution(id, request) {
    this.calls.push(["continueExecution", id, request]);
    return {
      action: "continue-run",
      idempotencyKey: request.idempotencyKey,
      outcome: "executed",
      result: { executionId: this.child ?? "exec-2", sourceExecutionId: id },
    };
  }

  count(name) {
    return this.calls.filter((call) => call[0] === name).length;
  }
}

const conversationFor = (client, io, options = {}) =>
  new Conversation({
    client,
    io,
    executionId: "exec-1",
    config: { schemaVersion: 1, marker: "frozen" },
    pollMs: 0,
    // A macrotask sleep: a microtask-only poll loop would starve every timer.
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    ...options,
  });

describe("supervision commands", () => {
  test("tool decisions require the current full digest and stay separate from coordinator waits", async () => {
    const hash = "b".repeat(64);
    const tool = { proposalId: "p", actionHash: hash, preview: { path: "notes.txt" }, tool: "apply_patch" };
    const client = new FakeClient({ projection: { ...running, pendingTools: [tool] } });
    const calls = [];
    client.decideTool = async (...args) => {
      calls.push(args);
      return { result: { status: "DENIED" } };
    };
    const io = scriptedIo(["/status", "/approve", "/allow-tool wrong", `/deny-tool ${hash}`, "/exit"]);
    await conversationFor(client, io).loop();
    assert.match(io.text(), /notes.txt/);
    assert.match(io.text(), /No matching pending tool/);
    assert.deepEqual(calls, [["p", hash, false]]);
    assert.equal(client.count("resolveWait"), 0);
  });

  test("/status reads authoritative state and /exit detaches without cancelling", async () => {
    const client = new FakeClient({ projection: running });
    const io = scriptedIo(["/status", "/exit"]);
    const conversation = conversationFor(client, io);

    const code = await conversation.loop();
    assert.equal(code, 0);
    assert.match(io.text(), /phase WORKING/);
    assert.match(io.text(), /reconnect: tenvyr resume exec-1/);
    assert.match(io.text(), /leaves the run and its workspace unchanged/);
    assert.equal(client.count("cancelExecution"), 0);
  });

  test("EOF detaches instead of cancelling", async () => {
    const client = new FakeClient({ projection: running });
    const io = scriptedIo([]);
    await conversationFor(client, io).loop();
    assert.equal(client.count("cancelExecution"), 0);
    assert.match(io.text(), /detached from execution exec-1/);
  });

  test("exiting a completed run does not claim it is still running", async () => {
    const client = new FakeClient({ projection: accepted });
    const io = scriptedIo(["/status", "/exit"]);
    await conversationFor(client, io).loop();
    assert.match(io.text(), /phase ACCEPTED/);
    assert.match(io.text(), /reconnect: tenvyr resume exec-1/);
    assert.doesNotMatch(io.text(), /keeps going/);
  });

  test("/diff shows unknown when the evidence source is missing", async () => {
    const client = new FakeClient({ projection: running, diff: null });
    const io = scriptedIo(["/diff", "/exit"]);
    await conversationFor(client, io).loop();
    assert.match(io.text(), /diff\s+unknown/);
  });

  test("/diff renders bounded evidence when the server supplies it", async () => {
    const client = new FakeClient({
      projection: running,
      diff: {
        schemaVersion: 1,
        executionId: "exec-1",
        known: true,
        files: [{ path: "src/retry.ts", status: "M", additions: 4, deletions: 1, binary: false }],
        patch: "diff --git a/src/retry.ts\n+fixed\n",
        patchBytes: 30,
      },
    });
    const io = scriptedIo(["/diff", "/exit"]);
    await conversationFor(client, io).loop();
    assert.match(io.text(), /src\/retry\.ts\s+\+4 -1/);
    assert.doesNotMatch(io.text(), /\+fixed/, "raw file content stays private");
  });

  test("/approve resolves only the exact pending coordinator wait", async () => {
    const client = new FakeClient({ projection: waiting });
    const io = scriptedIo(["/approve", "/exit"]);
    await conversationFor(client, io).loop();
    const calls = client.calls.filter((call) => call[0] === "resolveWait");
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], "run-1");
    assert.equal(calls[0][2], true);
    assert.match(io.text(), /verifier wants a human/);
  });

  test("/deny is a real decision, and a non-waiting run is never decided", async () => {
    const denied = new FakeClient({ projection: waiting });
    await conversationFor(denied, scriptedIo(["/deny", "/exit"])).loop();
    assert.equal(denied.calls.filter((call) => call[0] === "resolveWait")[0][2], false);

    const runningClient = new FakeClient({ projection: running });
    const io = scriptedIo(["/approve", "/exit"]);
    await conversationFor(runningClient, io).loop();
    assert.equal(runningClient.count("resolveWait"), 0);
    assert.match(io.text(), /no coordinator wait to approve/);
  });

  test("a changed wait and a command with trailing text cannot grant approval", async () => {
    const client = new FakeClient();
    let calls = 0;
    client.getExecution = async () => {
      const view = structuredClone(waiting);
      view.coordination.run.currentIterationNumber = ++calls;
      return view;
    };
    const io = scriptedIo(["/approve no", "/approve", "/exit"]);
    await conversationFor(client, io).loop();
    assert.equal(calls, 2);
    assert.equal(client.count("resolveWait"), 0);
    assert.match(io.text(), /wait changed/);
  });

  test("/cancel calls the audited cancel command once", async () => {
    const client = new FakeClient({ projection: running });
    const io = scriptedIo(["/cancel", "/exit"]);
    await conversationFor(client, io).loop();
    assert.equal(client.count("cancelExecution"), 1);
    assert.match(io.text(), /cancel pending/);
  });
});

describe("follow-ups", () => {
  test("a message during active work never starts a second execution", async () => {
    const client = new FakeClient({ projection: running });
    const io = scriptedIo(["also cover timeouts", "/exit"]);
    await conversationFor(client, io).loop();
    assert.equal(client.count("continueExecution"), 0);
    assert.match(io.text(), /still WORKING; a follow-up needs a finished run/);
  });

  test("a follow-up after the terminal run creates one linked child", async () => {
    const client = new FakeClient({ projection: accepted });
    const io = scriptedIo(["also cover timeouts", "/exit"]);
    await conversationFor(client, io).loop();
    const calls = client.calls.filter((call) => call[0] === "continueExecution");
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], "exec-1");
    assert.equal(calls[0][2].followUpGoal, "also cover timeouts");
    assert.equal(calls[0][2].config.marker, "frozen");
    assert.match(io.text(), /child exec-2/);
  });

  test("an empty or oversized follow-up is refused before the request", async () => {
    const client = new FakeClient({ projection: accepted });
    const io = scriptedIo(["x".repeat(4097), "/exit"]);
    const conversation = conversationFor(client, io);
    await conversation.loop();
    assert.equal(client.count("continueExecution"), 0);
    assert.match(io.text(), /the limit is 4096/);

    // A blank message is not a goal at all: it must never reach the server.
    const blankIo = scriptedIo([]);
    const blank = conversationFor(client, blankIo);
    assert.equal(await blank.followUp("   "), null);
    assert.match(blankIo.text(), /Goal is required/);
    assert.equal(client.count("continueExecution"), 0);
  });

  test("/new clears the association so the next goal is a fresh run", async () => {
    const client = new FakeClient({ projection: accepted });
    const started = [];
    const io = scriptedIo(["/new", "start something unrelated", "/exit"]);
    const conversation = conversationFor(client, io, {
      startNewRun: async (goal) => {
        started.push(goal);
        return { executionId: "exec-3", config: { schemaVersion: 1 } };
      },
    });
    await conversation.loop();
    assert.deepEqual(started, ["start something unrelated"]);
    assert.equal(client.count("continueExecution"), 0);
    assert.match(io.text(), /context cleared/);
  });

  test("duplicate events are counted once and never re-printed", async () => {
    const events = {
      events: [
        { id: "1", receivedAt: "2026-01-01T00:00:00Z", type: "progress" },
        { id: "2", receivedAt: "2026-01-01T00:00:01Z", type: "progress" },
      ],
      next: { id: "2", receivedAt: "2026-01-01T00:00:01Z" },
    };
    const client = new FakeClient({ projection: running });
    client.listEvents = async () => events;
    const io = scriptedIo(["/exit"]);
    const conversation = conversationFor(client, io);
    await conversation.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await conversation.stop();
    await conversation.loop();
    const printed = io.lines.filter((line) => line.startsWith("events")).length;
    assert.equal(printed, 1);
    assert.match(io.text(), /progress:2/);
  });
});
