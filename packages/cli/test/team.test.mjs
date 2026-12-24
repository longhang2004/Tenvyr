import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  TEMPLATE_BOUNDS,
  buildTeamRunRequest,
  normalizeGoal,
  requestFingerprint,
  selectTeam,
} from "../src/team.mjs";
import { connectionCards } from "./helpers.mjs";

const repo = { root: "/work/orders api", headSha: "a".repeat(40) };
const cardsBy = (mutate) => mutate(connectionCards());

describe("role resolution order", () => {
  test("explicit choice wins over a saved preference", () => {
    const team = selectTeam({
      cards: connectionCards(),
      explicit: { planner: "conn:opencode" },
      preferences: { planner: "conn:codex" },
    });
    assert.equal(team.planner.connectionId, "conn:opencode");
    assert.equal(team.plannerReason, "explicit session choice");
    assert.equal(team.verifier.connectionId, "conn:codex", "verifier falls back to automatic");
  });

  test("saved preference wins over the automatic order", () => {
    const team = selectTeam({
      cards: connectionCards(),
      preferences: { planner: "conn:opencode", verifier: "conn:opencode" },
    });
    assert.equal(team.planner.connectionId, "conn:opencode");
    assert.equal(team.plannerReason, "saved preference for this repository");
  });

  test("automatic order is the stable connection ID, not input order", () => {
    const shuffled = [...connectionCards()].reverse();
    const team = selectTeam({ cards: shuffled });
    assert.equal(team.planner.connectionId, "conn:codex");
    assert.equal(team.verifier.connectionId, "conn:codex");
    assert.equal(team.workers[0].connectionId, "conn:codex");
    assert.equal(team.roleIsolation, true, "one connection covering both roles needs isolation");
  });

  test("a stale explicit choice is a visible refusal, never a silent fallback", () => {
    const team = selectTeam({ cards: connectionCards(), explicit: { planner: "conn:gone" } });
    assert.equal(team.ok, false);
    assert.equal(team.planner, null);
    assert.ok(team.blocked.some((entry) => entry.role === "planner" && /not a known connection/.test(entry.reason)));
  });
});

describe("readiness filtering", () => {
  test("revoked, unauthenticated and under-capable connections are skipped with reasons", () => {
    const cards = cardsBy((list) => {
      list[1] = { ...list[1], revoked: true };
      return list;
    });
    const team = selectTeam({ cards });
    assert.equal(team.verifier.connectionId, "conn:codex");
    assert.ok(team.rejected.some((entry) => entry.connectionId === "conn:opencode" && entry.reason === "Revoked"));

    const noStructured = selectTeam({
      cards: cardsBy((list) => {
        list[1] = { ...list[1], capabilities: [{ key: "invocation", supported: true }] };
        return list;
      }),
    });
    assert.ok(noStructured.rejected.some((entry) => /structuredResult/.test(entry.reason)));
  });

  test("no eligible connection blocks the team instead of inventing one", () => {
    const team = selectTeam({ cards: [] });
    assert.equal(team.ok, false);
    assert.equal(team.planner, null);
    assert.ok(team.blocked.length >= 2);
  });

  test("an exhausted account is never chosen automatically", () => {
    const cards = cardsBy((list) => {
      list[0] = { ...list[0], codexAccount: { alias: "primary", state: "RATE_LIMITED" } };
      list[1] = { ...list[1], status: "DEGRADED" };
      return list;
    });
    const team = selectTeam({ cards });
    assert.equal(team.ok, true);
    assert.equal(team.planner.connectionId, "conn:opencode");
    assert.ok(
      team.rejected.some((entry) => entry.connectionId === "conn:codex") ||
        !team.workers.some((card) => card.connectionId === "conn:codex" && card.codexAccount),
    );
  });

  test("a saved preference cannot auto-select exhausted quota or missing invocation support", () => {
    const cards = connectionCards();
    const account = cards[0];
    account.codexAccount.secondary = { usedPercent: 100 };
    const preferences = { planner: account.connectionId, workers: [account.connectionId] };
    const team = selectTeam({ cards, preferences });
    assert.equal(team.planner.connectionId, "conn:opencode");
    assert.deepEqual(team.workers.map(worker => worker.connectionId), ["conn:opencode"]);
    cards[1].capabilities = [{ key: "structuredResult", supported: true }];
    assert.equal(selectTeam({ cards, preferences }).ok, false);
  });

  test("duplicate worker targets collapse and the per-iteration bound holds", () => {
    const team = selectTeam({
      cards: connectionCards(),
      explicit: { workers: ["conn:codex", "conn:codex", "conn:opencode"] },
      bounds: { ...TEMPLATE_BOUNDS, maxWorkersPerIteration: 1 },
    });
    assert.equal(team.workers.length, 1);
    assert.equal(team.workers[0].connectionId, "conn:codex");
  });
});

describe("goal validation", () => {
  test("blank and oversized goals are refused before any request", () => {
    assert.equal(normalizeGoal("   \n ").ok, false);
    assert.equal(normalizeGoal("x".repeat(4097)).ok, false);
    assert.equal(normalizeGoal("x".repeat(4096)).ok, true);
    assert.equal(normalizeGoal("  fix it  ").goal, "fix it");
  });
});

describe("team-run payload", () => {
  const team = selectTeam({ cards: connectionCards(), preferences: { planner: "conn:codex" } });

  test("mirrors the Workbench request shape and freezes the template bounds", () => {
    const request = buildTeamRunRequest({
      goal: "add a regression test",
      team,
      repo,
      workspaceId: "ws-1",
      isolation: "git-worktree",
      bounds: TEMPLATE_BOUNDS,
      idempotencyKey: "key-1",
      cards: connectionCards(),
    });
    assert.equal(request.idempotencyKey, "key-1");
    assert.equal(request.goal, "add a regression test");
    assert.deepEqual(request.config.planner, { kind: "connection", name: "conn:codex" });
    assert.deepEqual(
      request.config.allowedWorkers,
      team.workers.map((card) => ({ kind: "connection", name: card.connectionId })),
    );
    assert.equal(request.config.maxIterations, TEMPLATE_BOUNDS.maxIterations);
    assert.equal(request.config.delegationDepthMax, 1);
    assert.deepEqual(request.config.allowedExecutors, ["local-host"]);
    assert.equal(request.config.roleIsolation, true);
    assert.deepEqual(request.workspace, { workspaceId: "ws-1" });
    assert.equal(request.executionIsolation, "git-worktree");
    assert.ok(request.name.length <= 255);
  });

  test("the fingerprint ignores the key but follows the intent", () => {
    const base = buildTeamRunRequest({ goal: "g", team, repo, bounds: TEMPLATE_BOUNDS, idempotencyKey: "a" });
    const sameIntent = buildTeamRunRequest({ goal: "g", team, repo, bounds: TEMPLATE_BOUNDS, idempotencyKey: "b" });
    const otherGoal = buildTeamRunRequest({ goal: "h", team, repo, bounds: TEMPLATE_BOUNDS, idempotencyKey: "a" });
    assert.equal(requestFingerprint(base), requestFingerprint(sameIntent));
    assert.notEqual(requestFingerprint(base), requestFingerprint(otherGoal));
    assert.equal(requestFingerprint(base).length, 32);
  });
});
