import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  MalformedResponseError,
  parseCommandResult,
  parseExecutionDiff,
  pickerReadiness,
  quotaExhausted,
  sanitizeText,
} from "../src/guards.mjs";

const envelopes = {
  executed: { action: "start-team-run", idempotencyKey: "k1", outcome: "executed", result: { executionId: "e1" } },
  duplicate: { action: "start-team-run", idempotencyKey: "k1", outcome: "duplicate", result: { executionId: "e1" } },
  rejected: {
    action: "start-team-run",
    idempotencyKey: "k1",
    outcome: "rejected",
    error: { code: "GOAL_TOO_LARGE", message: "Goal exceeds 4096 characters" },
  },
};

describe("command envelope guard", () => {
  test("accepts executed, duplicate and rejected outcomes", () => {
    for (const [name, envelope] of Object.entries(envelopes)) {
      assert.equal(parseCommandResult(envelope).outcome, name);
    }
  });

  test("never invents an outcome or an idempotency key", () => {
    assert.throws(() => parseCommandResult({ action: "x", idempotencyKey: "k" }), MalformedResponseError);
    assert.throws(() => parseCommandResult({ action: "x", idempotencyKey: "k", outcome: "ok" }), MalformedResponseError);
    assert.throws(() => parseCommandResult({ action: "x", idempotencyKey: "", outcome: "executed" }), MalformedResponseError);
    assert.throws(() => parseCommandResult({ action: "x", idempotencyKey: "k", outcome: "executed", result: "nope" }), MalformedResponseError);
    assert.throws(() => parseCommandResult(null), MalformedResponseError);
  });
});

describe("picker readiness", () => {
  const base = { connectionId: "conn:x", status: "AVAILABLE", reasonCode: null, revoked: false };
  test("matches the Workbench rule for every status", () => {
    assert.deepEqual(pickerReadiness({ ...base, status: "AVAILABLE" }), { selectable: true, reason: null });
    assert.deepEqual(pickerReadiness({ ...base, status: "DEGRADED" }), {
      selectable: true,
      reason: "Degraded — may fail",
    });
    assert.equal(pickerReadiness({ ...base, status: "AUTH_REQUIRED" }).selectable, false);
    assert.equal(pickerReadiness({ ...base, status: "DRAFT" }).selectable, false);
    assert.deepEqual(pickerReadiness({ ...base, status: "UNAVAILABLE", reasonCode: "EXEC_MISSING" }), {
      selectable: false,
      reason: "Unavailable (EXEC_MISSING)",
    });
    assert.equal(pickerReadiness({ ...base, revoked: true }).selectable, false);
    assert.equal(pickerReadiness({ ...base, status: "SOMETHING_NEW" }).selectable, false);
  });

  test("managed account states gate selection without fabricating quota", () => {
    assert.equal(pickerReadiness({ ...base, codexAccount: { state: "AUTH_REQUIRED" } }).selectable, false);
    assert.deepEqual(pickerReadiness({ ...base, codexAccount: { state: "QUOTA_UNKNOWN" } }), {
      selectable: true,
      reason: "Provider did not report quota",
    });
    assert.deepEqual(pickerReadiness({ ...base, codexAccount: { state: "RATE_LIMITED" } }), {
      selectable: true,
      reason: "Rate limited — work will pause",
    });
    assert.equal(quotaExhausted({ codexAccount: { state: "RATE_LIMITED" } }), true);
    assert.equal(quotaExhausted({ codexAccount: { state: "READY" } }), false);
  });
});

describe("terminal sanitization", () => {
  test("strips ANSI CSI/OSC sequences and control bytes", () => {
    assert.equal(sanitizeText("a\u001b[31mred\u001b[0mb"), "aredb");
    assert.equal(sanitizeText("osc\u001b]0;title\u0007end"), "oscend");
    assert.equal(sanitizeText("bell\u0007tab\tkept"), "belltab\tkept");
  });

  test("bounds long text and never returns non-strings", () => {
    assert.equal(sanitizeText("x".repeat(20), 5), "xxxxx…");
    assert.equal(sanitizeText(undefined), "");
    assert.equal(sanitizeText(42), "");
  });
});

describe("execution diff guard", () => {
  test("parses a known, bounded diff", () => {
    const diff = parseExecutionDiff({
      schemaVersion: 1,
      executionId: "e1",
      known: true,
      files: [{ path: "src/a.ts", status: "M", additions: 2, deletions: 1, binary: false }],
      patch: "diff --git a/src/a.ts\n+hi\n",
      patchBytes: 24,
      truncated: false,
    });
    assert.equal(diff.known, true);
    assert.equal(diff.files.length, 1);
    assert.equal(diff.files[0].additions, 2);
  });

  test("keeps `unknown` truthful instead of reporting an empty change set", () => {
    const diff = parseExecutionDiff({ schemaVersion: 1, executionId: "e1", known: false, reason: "NO_EXECUTION_WORKSPACE" });
    assert.equal(diff.known, false);
    assert.equal(diff.reason, "NO_EXECUTION_WORKSPACE");
    assert.deepEqual(diff.files, []);
  });

  test("rejects a malformed diff projection", () => {
    assert.throws(() => parseExecutionDiff({ schemaVersion: 2, executionId: "e1", known: true }), MalformedResponseError);
    assert.throws(() => parseExecutionDiff({ schemaVersion: 1, known: true }), MalformedResponseError);
    assert.throws(() => parseExecutionDiff({ schemaVersion: 1, executionId: "e1" }), MalformedResponseError);
  });
});
