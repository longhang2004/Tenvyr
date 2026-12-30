import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gateway, headers } from "../desktop/runtime.mjs";

export async function until(check) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(350);
  }
  assert.fail("Desktop test timed out");
}

export async function team(home, api) {
  const repo = join(home, "source");
  const git = (...args) => execFileSync("git", args, { cwd: home, stdio: "pipe" });
  git("init", "--initial-branch=main", repo);
  writeFileSync(join(repo, "desktop-check.txt"), "desktop fixture original\n");
  git("-C", repo, "add", ".");
  git("-C", repo, "-c", "user.name=Tenvyr", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
  const roles = ["planner", "worker", "verifier"];
  const selection = role => ({ kind: "connection", name: "conn:" + role, agent: "conn__" + role });
  const capability = { supported: true, source: "configured" };
  const fixture = resolve("scripts/desktop-team.mjs");
  for (const role of roles) {
    const connectionId = selection(role).name;
    await api("/connections", {
      idempotencyKey: "create-" + role, connectionId,
      profile: { name: role, runtimeKind: "generic-cli", executorId: "native:" + role, version: "desktop-fixture-1",
        credentialRefs: [], declaredCapabilities: { invocation: capability, structuredResult: capability },
        cli: { command: process.execPath, args: [fixture, join(home, ".local/share/tenvyr-desktop")], cwd: home,
          envAllowlist: {}, probe: { args: [fixture, "probe"], expectsVersion: true, wallTimeMs: 15000, maxOutputBytes: 4096 } } },
    });
    const test = await api("/connections/" + connectionId + "/test", { idempotencyKey: "test-" + role });
    assert.equal(test.result.receipt.state, "AVAILABLE");
  }
  const workspace = await api("/workbench/commands/create-workspace", {
    idempotencyKey: "source", name: "fixture", path: repo,
  });
  return async (name, decide) => {
    const receipt = await api("/workbench/commands/start-team-run", {
      idempotencyKey: name, name, goal: "review isolated change", executionIsolation: "git-worktree",
      workspace: { workspaceId: workspace.result.workspaceId },
      config: {
        schemaVersion: 1, planner: selection("planner"), verifier: selection("verifier"),
        allowedWorkers: [selection("worker")], allowedExecutors: roles.map(r => "native:" + r),
        maxIterations: 2, maxWorkersPerIteration: 1, maxTotalWorkers: 2, loopDeadlineMs: 240_000,
      },
    });
    const path = "/workbench/executions/" + receipt.result.executionId;
    const waiting = await until(async () => {
      const item = await api(path);
      const current = item.coordination.run;
      assert.ok(!["FAILED", "CANCELLED", "LIMIT_REACHED"].includes(current.phase), "Team stopped in " + current.phase);
      return current.phase === "WAITING_FOR_HUMAN" && current;
    });
    await decide(waiting, receipt.result.executionId);
    const finished = await until(async () => {
      const item = await api(path);
      const current = item.coordination.run;
      return current.executionWorkspace?.state === "PRESERVED" && item.execution.status !== "RUNNING" && current;
    });
    assert.equal(finished.phase, name === "deny" ? "FAILED" : "ACCEPTED", finished.waitReason ?? undefined);
    const diff = await api(path + "/diff");
    assert.ok(diff.known && diff.files.some(file => file.path === "desktop-check.txt" && file.additions === 1));
    assert.equal(readFileSync(join(repo, "desktop-check.txt"), "utf8"), "desktop fixture original\n");
    return finished.executionWorkspace.path;
  };
}

export function desktopApi(data) {
  const record = JSON.parse(readFileSync(join(data, "runtime.json"), "utf8"));
  return async (path, body) => {
    const response = await fetch(gateway + "/api" + path, {
      method: body ? "POST" : "GET", headers: { ...headers(record), Connection: "close", "Content-Type": "application/json" },
      body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    const value = await response.json();
    assert.ok(response.ok && value.success !== false && value.outcome !== "rejected",
      path + " failed: " + (value.error?.message ?? value.error ?? response.status));
    return value.data ?? value;
  };
}
