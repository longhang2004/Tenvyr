import { test, describe, mock } from "node:test";
import assert from "node:assert/strict";
import { TenvyrApiClient } from "./client.ts";
import { TenvyrApiError } from "./errors.ts";
import {
  automaticTeam,
  parseLaunchedExecution,
  parseConnectionTestResult,
  parseOpenCodeAuthBegin,
  parseProviderDiscovery,
  parseTestTargetEvidence,
  parseWorkbenchCommandResult,
} from "./guards.ts";

describe("TenvyrApiClient", () => {
  const fakeBaseUrl = "http://fake-gateway.local";

  test("automatic roles exclude stale, depleted and incompatible profiles and freeze distinct workers", () => {
    const card = (id, extra = {}) => ({
      connectionId: id, executorId: "exec", revoked: false, status: "AVAILABLE",
      capabilities: ["invocation", "structuredResult"].map((key) => ({ key, supported: true })),
      ...extra,
    });
    const bounds = { maxIterations: 3, maxWorkersPerIteration: 2, maxTotalWorkers: 6, loopDeadlineMs: 60000, delegationDepthMax: 1 };
    const excluded = [
      card("a", { status: "AUTH_REQUIRED" }), card("b", { revoked: true }),
      card("c", { codexAccount: { state: "RATE_LIMITED" } }),
      card("d", { codexAccount: { state: "STALE" } }), card("e", { capabilities: [] }),
      card("f", { codexAccount: { state: "READY", primary: { usedPercent: 100 } } }),
    ];
    assert.equal(automaticTeam(excluded, bounds), null);
    const cards = [card("y"), card("z"), ...excluded, card("x"), card("x")];
    const { config } = automaticTeam(cards, bounds);
    assert.deepEqual(config, automaticTeam(cards.reverse(), bounds).config);
    assert.equal(config.planner.name, "x");
    assert.equal(config.verifier.name, "x");
    assert.deepEqual(config.allowedTargets, [{ connectionId: "x" }, { connectionId: "y" }]);
    assert.equal(config.roleIsolation, true);
    assert.equal(config.delegationDepthMax, 1);
    assert.deepEqual(config.allowedExecutors, ["exec"]);
    assert.equal(automaticTeam([card("solo")], bounds).config.allowedWorkers.length, 1);
  });

  test("timeline follows both cursor fields, discards provider data and deduplicates on reconnect", async (t) => {
    const client = new TenvyrApiClient(fakeBaseUrl);
    const receivedAt = "2026-12-22T11:01:00.123456Z";
    const row = { id: "a", stepAttemptId: "att", executionId: "exec", receivedAt,
      type: "progress", sequence: 0, payload: { transcript: "private" } };
    const next = { id: row.id, receivedAt };
    const later = { ...row, id: "b", type: "private", sequence: 2 };
    const pages = [{ events: [row], next }, { events: [row, later], next: null }, { events: [later], next: null }];
    const cursors = [];
    t.mock.method(globalThis, "fetch", async (url) => {
      const { pathname, searchParams } = new URL(url);
      assert.equal(pathname, "/api/executions/exec/events");
      cursors.push([searchParams.get("afterReceivedAt"), searchParams.get("afterId")]);
      return Response.json({ success: true, data: pages.shift() });
    });
    const page = await client.readTimeline("exec", []);
    assert.equal(page.gap, true);
    assert.equal(page.events.length, 2);
    assert.equal(page.events[1].type, "unknown");
    assert.doesNotMatch(JSON.stringify(page), /private/);
    assert.deepEqual((await client.readTimeline("exec", page.events)).events, page.events);
    assert.deepEqual(cursors, [[null, null], [receivedAt, "a"], [receivedAt, "b"]]);
  });

  test("timeline bounds paging and rejects out-of-scope events", async (t) => {
    const client = new TenvyrApiClient(fakeBaseUrl);
    let sequence = 0;
    t.mock.method(globalThis, "fetch", async () => {
      const events = Array.from({ length: 50 }, () => ({
        id: "event-" + sequence, stepAttemptId: "att", executionId: "exec",
        receivedAt: "2026-12-22T11:01:00Z", type: "heartbeat", sequence: sequence++,
      }));
      return Response.json({ success: true, data: { events, next: events.at(-1) } });
    });
    const page = await client.readTimeline("exec", []);
    assert.equal(page.more, true);
    assert.equal(page.truncated, true);
    assert.equal(sequence, 200);
    assert.equal(page.events.length, 100);
    await assert.rejects(client.readTimeline("other", []), /malformed/);
  });

  test("diff reads only bounded file metadata from the expected execution", async (t) => {
    const client = new TenvyrApiClient(fakeBaseUrl);
    const file = { path: "src/test.ts", status: " M", additions: 3, deletions: 1, binary: false };
    const body = { schemaVersion: 1, executionId: "exec", known: true, patch: "private", filesTruncated: true,
      truncated: true, files: [file, { ...file, path: "image", binary: true, additions: null, deletions: null }] };
    t.mock.method(globalThis, "fetch", async (url) => {
      assert.equal(url, fakeBaseUrl + "/api/workbench/executions/exec/diff");
      return Response.json(body);
    });
    const diff = await client.getExecutionDiff("exec");
    assert.equal(diff.filesTruncated, true);
    assert.deepEqual(diff.files, body.files);
    assert.ok(!("patch" in diff));
    for (const path of ["../escape", "/tmp/outside", "file\u001b[31m", "bidi\u202e"]) {
      body.files[0].path = path;
      await assert.rejects(client.getExecutionDiff("exec"), /malformed/);
    }
    body.known = false;
    assert.deepEqual((await client.getExecutionDiff("exec")).files, []);
    body.executionId = "other";
    await assert.rejects(client.getExecutionDiff("exec"), /malformed/);
  });

  test("tool receipt binds a decision to a single proposal and stable retry key", async (t) => {
    const client = new TenvyrApiClient(fakeBaseUrl);
    const requests = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(url, fakeBaseUrl + "/api/workbench/commands/decide-tool");
      const body = JSON.parse(options.body);
      requests.push(body);
      return Response.json({ action: "decide-tool", idempotencyKey: body.idempotencyKey, outcome: "duplicate",
        result: { proposalId: "p", status: "APPROVED" } });
    });
    await client.decideTool("p", "digest", true);
    await client.decideTool("p", "digest", true);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(requests[0].actionHash, "digest");
    await assert.rejects(client.decideTool("p", "digest", false), /malformed/);
    await assert.rejects(client.decideTool("different", "digest", true), /malformed/);
  });

  test("only explicit current coordinator choices POST and successful HTTP rejections stay rejected", async (t) => {
    const client = new TenvyrApiClient(fakeBaseUrl);
    const run = { phase: "WAITING_FOR_HUMAN", waitReason: "Choose now", currentIterationNumber: 2, runId: "run" };
    const posts = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (options.method === "GET") return Response.json({ schemaVersion: 1, execution: { id: "exec", status: "RUNNING" },
        attempts: [], coordination: { run, iterations: [] } });
      assert.equal(url, fakeBaseUrl + "/api/workbench/commands/waits/run");
      const body = JSON.parse(options.body);
      posts.push(body);
      return Response.json({ action: "resolve-wait", idempotencyKey: body.idempotencyKey,
        outcome: body.approve ? "rejected" : "executed", result: { runId: "run" } });
    });
    const decide = (approve, confirm, expected = run) => client.decideCoordinatorWait("exec", approve, confirm, expected);
    assert.equal(await decide(true, () => false), false);
    await assert.rejects(decide(true, () => true, { ...run, currentIterationNumber: 1 }), /changed/);
    await assert.rejects(decide(true, () => true, { ...run, waitReason: "stale" }), /changed/);
    assert.equal(posts.length, 0);
    await assert.rejects(decide(true, () => true), /rejected/);
    assert.equal(await decide(false, (message) => message.includes(run.waitReason)), true);
    assert.equal(posts[1].approve, false);
    assert.equal(posts[1].expectedIterationNumber, 2);
    assert.equal(posts[1].expectedWaitReason, run.waitReason);
  });

  test("follow-up preserves old omission and retries recover only a matching destination", async (t) => {
    const client = new TenvyrApiClient(fakeBaseUrl);
    const bodies = [];
    const result = { sourceExecutionId: "source", executionId: "child", runId: "run" };
    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(url, fakeBaseUrl + "/api/workbench/commands/executions/source/continue");
      bodies.push(JSON.parse(options.body));
      if (bodies.length === 2) throw new Error("Lost response");
      return Response.json({ action: "continue-run", idempotencyKey: bodies.at(-1).idempotencyKey, outcome: "duplicate", result });
    });
    const legacy = { idempotencyKey: "old", config: { schemaVersion: 1 } };
    const request = { ...legacy, idempotencyKey: "same", followUpGoal: "Check previous work" };
    await client.continueWorkbenchExecution("source", legacy);
    await assert.rejects(client.continueWorkbenchExecution("source", request), /Lost response/);
    const { data } = await client.continueWorkbenchExecution("source", request);
    assert.deepEqual(bodies, [legacy, request, request]);
    assert.equal(parseLaunchedExecution(data, "same", "source"), "child");
    for (const changed of [
      { outcome: "rejected" }, { action: "start-team-run" }, { idempotencyKey: "changed" },
      { result: { ...result, executionId: "source" } }, { result: { ...result, sourceExecutionId: "wrong" } },
      { result: { ...result, runId: "" } },
    ]) assert.throws(() => parseLaunchedExecution({ ...data, ...changed }, "same", "source"));
  });

  test("getRuntimeOnboarding fetches runtime kind status", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(async (url) => {
      assert.equal(url, `${fakeBaseUrl}/api/workbench/onboarding/codex`);
      return new Response(
        JSON.stringify({
          status: {
            runtimeKind: "codex",
            detected: true,
            executable: "/usr/local/bin/codex",
            version: "0.2.0",
            pinnedVersion: "0.2.0",
            authReady: true,
            guidance: [],
            docUrl: "https://tenvyr.dev",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      const res = await client.getRuntimeOnboarding("codex");
      assert.equal(res.status.runtimeKind, "codex");
      assert.equal(res.status.detected, true);
      assert.equal(res.status.version, "0.2.0");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("only explicit Codex onboarding opts into App Server", async (t) => {
    const bodies = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(url, `${fakeBaseUrl}/api/workbench/commands/onboard-runtime`);
      assert.equal(options.method, "POST");
      bodies.push(JSON.parse(options.body));
      return Response.json({ data: {} });
    });
    const client = new TenvyrApiClient(fakeBaseUrl);
    await client.onboardRuntime("codex", "default");
    await client.onboardRuntime("codex", "opt-in", "app-server");
    await client.onboardRuntime("claude", "other", "app-server");
    assert.deepEqual(bodies, [
      { runtimeKind: "codex", idempotencyKey: "default" },
      { runtimeKind: "codex", idempotencyKey: "opt-in", codexTransport: "app-server" },
      { runtimeKind: "claude", idempotencyKey: "other" },
    ]);
  });

  test("team runs send Codex consent only when explicitly supplied", async (t) => {
    const bodies = [];
    t.mock.method(globalThis, "fetch", async (_, options) => {
      bodies.push(JSON.parse(options.body));
      return Response.json({ data: {} });
    });
    const client = new TenvyrApiClient(fakeBaseUrl);
    const run = { workspace: { workspaceId: "ws" }, config: { schemaVersion: 1 } };
    const codexSession = { consent: true, retentionHours: 8 };
    await client.startTeamRun(run);
    await client.startTeamRun({ ...run, codexSession });
    assert.deepEqual(bodies, [run, { ...run, codexSession }]);
  });

  test("startTeamRun sends payload with idempotency key", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(async (url, options) => {
      assert.equal(url, `${fakeBaseUrl}/api/workbench/commands/start-team-run`);
      assert.equal(options.method, "POST");
      const body = JSON.parse(options.body);
      assert.equal(body.goal, "Fix authentication bug");
      assert.equal(body.idempotencyKey, "test-idempotency-key");
      return new Response(
        JSON.stringify({
          // P2 closure: the REAL gateway envelope — the command result is
          // nested under data, never at the top level.
          success: true,
          data: {
            action: "start-team-run",
            idempotencyKey: "test-idempotency-key",
            outcome: "executed",
            result: { executionId: "exec-123", workspace: "/srv/work" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      const res = await client.startTeamRun({
        idempotencyKey: "test-idempotency-key",
        goal: "Fix authentication bug",
        config: {
          schemaVersion: 1,
          planner: { kind: "agent", name: "planner" },
          verifier: { kind: "agent", name: "verifier" },
          allowedWorkers: [{ kind: "agent", name: "codex" }],
          maxIterations: 3,
          maxWorkersPerIteration: 4,
          maxTotalWorkers: 12,
          loopDeadlineMs: 3600000,
          delegationDepthMax: 2,
          allowedExecutors: ["local-host"],
        },
      });
      const command = parseWorkbenchCommandResult(res.data);
      assert.equal(command.outcome, "executed");
      assert.equal(command.result?.executionId, "exec-123");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("wraps a top-level command envelope so callers can parse res.data", async () => {
    // Live gateway forwards orchestrator command JSON verbatim (the HTML
    // Workbench page reads data.outcome at the top level). Next.js pages
    // parse res.data. The client must expose the envelope under data
    // without requiring a second wrap from the gateway.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(async () => {
      return new Response(
        JSON.stringify({
          action: "compare-executions",
          idempotencyKey: "e2e-compare-1",
          outcome: "executed",
          result: { comparison: { schemaVersion: "1" } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      const res = await client.compareExecutions("exec-a", "exec-b", "e2e-compare-1");
      const command = parseWorkbenchCommandResult(res.data);
      assert.equal(command.action, "compare-executions");
      assert.equal(command.outcome, "executed");
      assert.equal(command.result?.comparison?.schemaVersion, "1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("getAttention keeps the projection at the top level", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(async (url) => {
      assert.equal(url, `${fakeBaseUrl}/api/workbench/attention`);
      return new Response(
        JSON.stringify({ items: [], serverTime: "2026-09-15T14:43:29.160Z" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      const res = await client.getAttention();
      assert.equal(Array.isArray(res.items), true);
      assert.equal(res.items.length, 0);
      assert.equal(res.serverTime, "2026-09-15T14:43:29.160Z");
      assert.equal("success" in res, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Workbench preserves gateway failures even when HTTP reports success", async (t) => {
    const client = new TenvyrApiClient(fakeBaseUrl);
    const conflict = "This source bundle already has child child-1 for a different goal or team.";
    t.mock.method(globalThis, "fetch", async (_url, options) => {
      const post = options.method === "POST";
      return Response.json(
        { success: false, data: null, error: post ? conflict : "Execution missing" },
        { status: post ? 201 : 200 },
      );
    });
    await assert.rejects(
      client.continueWorkbenchExecution("parent", { idempotencyKey: "retry", config: {}, followUpGoal: "Other goal" }),
      { name: "TenvyrApiError", message: conflict, status: 201 },
    );
    await assert.rejects(client.getWorkbenchExecution("missing"), { name: "TenvyrApiError", message: "Execution missing" });
  });

  test("normalizes HTTP error responses into TenvyrApiError", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(async () => {
      return new Response(
        JSON.stringify({
          error: {
            code: "EXECUTION_NOT_FOUND",
            message: "Execution does not exist",
          },
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      await assert.rejects(
        () => client.getWorkbenchExecution("nonexistent-id"),
        (err) => {
          assert(err instanceof TenvyrApiError);
          assert.equal(err.status, 404);
          assert.equal(err.code, "EXECUTION_NOT_FOUND");
          assert.match(err.message, /Execution does not exist/);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("testConnection surfaces the nested AUTH_REQUIRED receipt (P2 regression: never READY)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(async (url, options) => {
      assert.equal(url, `${fakeBaseUrl}/api/connections/conn%3Acodex/test`);
      assert.equal(options.method, "POST");
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            action: "test-connection",
            idempotencyKey: "key-1",
            outcome: "executed",
            result: {
              connectionId: "conn:codex",
              receipt: {
                connectionId: "conn:codex",
                revisionNumber: 3,
                testedAt: "2026-08-15T00:00:00.000Z",
                state: "AUTH_REQUIRED",
                reasonCode: "auth-required",
                durationMs: 42,
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      const res = await client.testConnection("conn:codex");
      const parsed = parseConnectionTestResult(res.data);
      assert.equal(parsed.result.receipt.state, "AUTH_REQUIRED");
      // The top-level envelope has no status/state; the old page code
      // would have fallen through to the "READY" literal here.
      assert.equal(res.data.status, undefined);
      assert.equal(res.data.state, undefined);
      assert.notEqual(parsed.result.receipt.state, "READY");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("model-source commands parse the REAL nested envelope (P2 closure: never read outcome at top level)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(async (url, options) => {
      assert.equal(url, `${fakeBaseUrl}/api/model-sources`);
      assert.equal(options.method, "POST");
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            action: "model-source-create",
            idempotencyKey: "ms-key-1",
            outcome: "executed",
            result: {
              source: {
                sourceId: "src:generic",
                kind: "openai-compatible",
                displayName: "Generic",
                baseUrl: "https://example.com/v1",
                status: "UNKNOWN",
                reasonCode: "none",
                createdAt: "2026-08-16T00:00:00.000Z",
                updatedAt: "2026-08-16T00:00:00.000Z",
                modelCount: 0,
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      const res = await client.createModelSource({
        sourceId: "src:generic",
        kind: "openai-compatible",
        displayName: "Generic",
        baseUrl: "https://example.com/v1",
      });
      // The bug class: res.outcome was undefined at the top level, so the
      // UI always fell into the error branch. The envelope is under res.data.
      assert.equal(res.data.outcome, "executed");
      const command = parseWorkbenchCommandResult(res.data);
      assert.equal(command.action, "model-source-create");
      assert.equal(command.result?.source?.sourceId, "src:generic");
      // The runtimes page handlers consume exactly this shape.
      assert.equal(
        command.outcome === "executed" || command.outcome === "duplicate",
        true,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("connection-scoped provider discovery + audited test-target envelope (P2 closure round 2)", async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = mock.fn(async (url, options) => {
      const body = options?.body ? JSON.parse(options.body) : undefined;
      calls.push({ url, method: options?.method, body });
      if (String(url).endsWith("/provider-discovery/discover")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              connectionId: body.connectionId,
              revisionNumber: 2,
              runtimeKind: "opencode",
              providers: [
                { providerId: "openai", authenticated: true, loginCommand: "opencode auth login --provider openai" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (String(url).endsWith("/provider-discovery/commands/test-target")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              action: "test-runtime-target",
              idempotencyKey: "tt-key",
              outcome: "executed",
              result: {
                evidence: {
                  connectionId: "conn:opencode-A",
                  revisionNumber: 2,
                  runtimeKind: "opencode",
                  requestedModelId: "openai/gpt-5.5",
                  status: "ok",
                  exitCode: 0,
                  durationMs: 812,
                  outputTruncated: false,
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${url}`);
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      const discovered = await client.discoverRuntimeProviders("conn:opencode-A");
      const discovery = parseProviderDiscovery(discovered.data);
      assert.equal(discovery.connectionId, "conn:opencode-A");
      assert.equal(discovery.providers[0].providerId, "openai");

      const res = await client.testRuntimeTarget("conn:opencode-A", "openai/gpt-5.5", "tt-key");
      const command = parseWorkbenchCommandResult(res.data);
      assert.equal(command.outcome, "executed");
      const evidence = parseTestTargetEvidence(command.result?.evidence);
      assert.equal(evidence.status, "ok");
      assert.equal(evidence.requestedModelId, "openai/gpt-5.5");
      // The audited command posts the exact connection + model.
      const targetCall = calls.find((c) =>
        String(c.url).endsWith("/provider-discovery/commands/test-target"),
      );
      assert.equal(targetCall.body.connectionId, "conn:opencode-A");
      assert.equal(targetCall.body.modelId, "openai/gpt-5.5");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("oauth begin posts the SELECTED METHOD INDEX; complete posts authFlowId + bounded code (P2 final closure)", async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = mock.fn(async (url, options) => {
      const body = options?.body ? JSON.parse(options.body) : undefined;
      calls.push({ url, body });
      if (String(url).endsWith("/oauth-begin")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              action: "opencode-oauth-begin",
              idempotencyKey: body.idempotencyKey,
              outcome: "executed",
              result: {
                authFlowId: "b".repeat(32),
                url: "https://provider.example/authorize?state=x",
                method: "code",
                instructions: "Enter the code.",
                connectionId: "conn:opencode-A",
                connectionRevision: 1,
                providerId: "openai",
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (String(url).endsWith("/oauth-complete")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              action: "opencode-oauth-complete",
              idempotencyKey: body.idempotencyKey,
              outcome: "executed",
              result: { providerId: "openai", connectionId: "conn:opencode-A", connected: true },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${url}`);
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      const begun = await client.openCodeOauthBegin("conn:opencode-A", "openai", 1, "flow-key-1");
      const flow = parseOpenCodeAuthBegin(parseWorkbenchCommandResult(begun.data).result);
      assert.equal(flow.method, "code");
      const beginCall = calls.find((c) => String(c.url).endsWith("/oauth-begin"));
      assert.equal(beginCall.body.methodIndex, 1);

      const completed = await client.openCodeOauthComplete(flow.authFlowId, "abc123", "flow-key-2");
      const completeCall = calls.find((c) => String(c.url).endsWith("/oauth-complete"));
      assert.equal(completeCall.body.authFlowId, "b".repeat(32));
      assert.equal(completeCall.body.code, "abc123");
      assert.equal(parseWorkbenchCommandResult(completed.data).result?.connected, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("handles gateway offline / network failure gracefully", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock.fn(async () => {
      throw new Error("ECONNREFUSED");
    });

    try {
      const client = new TenvyrApiClient(fakeBaseUrl);
      await assert.rejects(
        () => client.getHealth(),
        (err) => {
          assert(err instanceof TenvyrApiError);
          assert.equal(err.code, "NETWORK_ERROR");
          assert.match(err.message, /Failed to reach Tenvyr Gateway/);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("monitoring preserves unavailable readings and rejects incomplete or contradictory health data", async () => {
  const old = globalThis.fetch;
  const client = new TenvyrApiClient("http://gateway.test");
  const counters = { completed: 1, failed: 0, cancelled: 0 };
  const metrics = { ...counters, running: 2, pending: 1, waiting: 0, dispatchDue: 0,
    oldestDueSeconds: 0, overdueAttempts: 0, quotaPaused: 0 };
  const good = { sampledAt: "2027-01-01T12:00:00.000Z", executor: "ready", database: "ready",
    recoveryAgeSeconds: 0, alerts: [], metrics,
    hours: Array.from({ length: 24 }, (_, i) => ({ ...counters, completed: Number(i === 23) })) };
  let response = good;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "http://gateway.test/api/workbench/monitoring");
    assert.ok(options.signal);
    return Response.json(response);
  };
  try {
    assert.deepEqual(await client.getMonitoring(), good);
    response = { ...good, database: "postgres-unreachable", alerts: ["database_unavailable"], metrics: null, hours: [] };
    assert.equal((await client.getMonitoring()).metrics, null);
    for (const change of [{ executor: "REDACTED" }, { database: "postgres-unreachable" },
      { metrics: null }, { metrics: { ...metrics, dispatchDue: -1 } }, { hours: good.hours.slice(1) },
      { alerts: ["private-server-message"] }, { sampledAt: "bad" }, { executor: "unavailable" }]) {
      response = { ...good, ...change };
      await assert.rejects(client.getMonitoring(), /malformed response/);
    }
  } finally { globalThis.fetch = old; }
});
