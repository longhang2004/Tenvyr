/**
 * Parity with the authoritative Workbench client.
 *
 * The CLI keeps React/Next.js out, but the *rules* it applies must match
 * `frontend/src/lib/tenvyr-api/{guards,client}.ts` exactly. This test imports
 * the real TypeScript modules (Node type stripping) and compares outputs.
 */
import assert from "node:assert/strict";
import { TenvyrApiClient } from "../../../frontend/src/lib/tenvyr-api/client.ts";
import { parseWorkbenchCommandResult, pickerReadiness as frontendReadiness } from "../../../frontend/src/lib/tenvyr-api/guards.ts";
import { GatewayClient } from "../src/client.mjs";
import { describe, test } from "node:test";

import { parseCommandResult, pickerReadiness } from "../src/guards.mjs";

const COMMAND_RESULTS = [
  { action: "a", idempotencyKey: "k", outcome: "executed", result: { executionId: "e" } },
  { action: "a", idempotencyKey: "k", outcome: "duplicate", result: { executionId: "e" } },
  { action: "a", idempotencyKey: "k", outcome: "rejected", error: { code: "C", message: "m" } },
  { action: "a", idempotencyKey: "k", outcome: "nope" },
  { action: "a", idempotencyKey: "", outcome: "executed" },
  { action: "", idempotencyKey: "k", outcome: "executed" },
  { action: "a", idempotencyKey: "k", outcome: "executed", result: "text" },
  { action: "a", idempotencyKey: "k", outcome: "executed", error: { code: 1 } },
  null,
  [],
];

const CARD_STATUSES = ["AVAILABLE", "DEGRADED", "AUTH_REQUIRED", "UNAVAILABLE", "DRAFT", "REVOKED", "WHAT"];
const ACCOUNT_STATES = [undefined, "READY", "QUOTA_UNKNOWN", "RATE_LIMITED", "AUTH_REQUIRED"];

function cardMatrix() {
  const cards = [];
  for (const status of CARD_STATUSES) {
    for (const state of ACCOUNT_STATES) {
      for (const revoked of [false, true]) {
        cards.push({
          connectionId: `conn:${status}:${state ?? "none"}:${revoked}`,
          status,
          reasonCode: status === "UNAVAILABLE" ? "EXEC_MISSING" : null,
          revoked,
          ...(state ? { codexAccount: { state } } : {}),
        });
      }
    }
  }
  return cards;
}

/** Attempt a call, capturing the result or the failure name. */
function outcomeOf(action) {
  try {
    return { ok: true, value: action() };
  } catch (error) {
    return { ok: false, error: error?.name ?? "Error" };
  }
}

describe("parity with the Workbench client", () => {
  test("parseWorkbenchCommandResult matches field for field", () => {
    for (const value of COMMAND_RESULTS) {
      assert.deepEqual(outcomeOf(() => parseCommandResult(value)), outcomeOf(() => parseWorkbenchCommandResult(value)));
    }
  });

  test("pickerReadiness matches for every status/account combination", () => {
    for (const card of cardMatrix()) assert.deepEqual(pickerReadiness(card), frontendReadiness(card));
  });

  test("request paths and command bodies match the Workbench client", async (t) => {
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
      const path = new URL(String(url)).pathname;
      const data = options.body && JSON.parse(options.body);
      calls.push([options.method ?? "GET", path, data]);
      const action = path.endsWith("/continue") ? "continue-run"
        : path.endsWith("/cancel") ? "cancel-execution"
        : path.includes("/waits/") ? "resolve-wait" : path.split("/").at(-1);
      const body = path.endsWith("/connections") ? { cards: [] }
        : path.endsWith("/workspaces") ? { workspaces: [] }
        : path.endsWith("/team-templates") ? { templates: [] }
        : path.endsWith("/accounts/refresh") ? { connectionId: "conn:a" }
        : path.endsWith("/executions/exec-1") ? { schemaVersion: 1, execution: { id: "exec-1", status: "COMPLETED" }, attempts: [], coordination: null }
        : { action, idempotencyKey: "k", outcome: "executed", result: {
            executionId: action === "continue-run" ? "exec-2" : "exec-1", sourceExecutionId: "exec-1",
            runId: "run-1", workspaceId: "ws-1", phase: "PLANNING", status: "CANCELLED"
          } };
      return Response.json(body);
    };
    t.mock.method(globalThis, "fetch", fetchImpl);
    const web = new TenvyrApiClient("http://stub.local");
    const cli = new GatewayClient("http://stub.local", { fetchImpl });
    const request = { idempotencyKey: "k", goal: "g", config: { schemaVersion: 1 } };
    const continuation = { idempotencyKey: "k", config: request.config, followUpGoal: "second goal" };
    const workspace = { name: "n", path: "/p" };
    await web.getWorkbenchConnections();
    await web.getWorkspaces();
    await web.getTeamTemplates();
    await web.refreshCodexAccount("conn:a");
    await web.startTeamRun(request);
    await web.getWorkbenchExecution("exec-1");
    await web.resolveWait("run-1", true, "k");
    await web.cancelWorkbenchExecution("exec-1", "k");
    await web.continueWorkbenchExecution("exec-1", continuation);
    await web.createWorkspace(workspace, "k");
    const expected = calls.splice(0);
    await cli.getConnections();
    await cli.getWorkspaces();
    await cli.getTeamTemplates();
    await cli.refreshCodexAccount("conn:a");
    await cli.startTeamRun(request);
    await cli.getExecution("exec-1");
    await cli.resolveWait("run-1", true, "k");
    await cli.cancelExecution("exec-1", "k");
    await cli.continueExecution("exec-1", continuation);
    await cli.createWorkspace(workspace, "k");
    assert.deepEqual(calls, expected);
  });
});
