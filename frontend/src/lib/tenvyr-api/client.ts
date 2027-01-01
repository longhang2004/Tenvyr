import { gatewayRequest } from "./transport.ts";
import { TenvyrApiError } from "./errors.ts";
import { MalformedResponseError, parseMonitoring, parseExecutionDiff, parseExecutionEvents, parseWorkbenchCommandResult } from "./guards.ts";
import type {
  ExecutionEventCursor,
  ExecutionEventSummary,
  ActiveAuthFlowV1,
  ApiResponse,
  RuntimeKind,
  RuntimeOnboardingStatusV1,
  WorkbenchConnectionCardV1,
  ConnectionTemplateV1,
  WorkbenchWorkspaceV1,
  TeamTemplateV1,
  StartTeamRunRequest,
  WorkbenchCommandResultV1,
  WorkbenchExecutionSummaryV1,
  WorkbenchExecutionProjectionV1,
  AttentionViewV1,
  CoordinationConfigV1,
  CapsuleSummaryV1,
  AuditItemV1,
  Pipeline,
  LegacyExecution,
  ConnectionTestResultV1,
  ModelSourceV1,
  ModelCatalogSnapshotV1,
  ProviderDiscoveryV1,
  RuntimeModelsRefreshV1,
  ProviderAuthMethodsV1,
  TestTargetEvidenceV1,
  OpenCodeAuthBeginV1,
} from "./types.ts";

// Internal loopback default (server-side rendering / node clients) — IPv4
// explicit so it never depends on localhost address-family resolution.
export const GATEWAY_API_URL =
  process.env.NEXT_PUBLIC_API_URL ||
  (typeof window !== "undefined" ? "" : "http://127.0.0.1:3000");

/** Gateway command JSON is unwrapped; Next.js pages parse res.data. */
function asCommandApiResponse(data: unknown): unknown {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return data;
  }
  const body = data as Record<string, unknown>;
  if (body.success === true && typeof body.data === "object" && body.data !== null) {
    return data;
  }
  if (
    typeof body.action === "string" &&
    body.action.length > 0 &&
    typeof body.idempotencyKey === "string" &&
    body.idempotencyKey.length > 0 &&
    (body.outcome === "executed" ||
      body.outcome === "duplicate" ||
      body.outcome === "rejected")
  ) {
    return { success: true, data };
  }
  return data;
}

export class TenvyrApiClient {
  private baseUrl: string;

  constructor(baseUrl: string = GATEWAY_API_URL) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    let response: Response;

    try {
      response = await gatewayRequest(url, {
        method: options.method || "GET",
        ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
        headers: {
          ...(options.body !== undefined
            ? { "Content-Type": "application/json" }
            : {}),
          ...options.headers,
        },
        body:
          options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new TenvyrApiError(
        `Failed to reach Tenvyr Gateway at ${this.baseUrl}: ${message}`,
        0,
        "NETWORK_ERROR",
        { path, originalError: message },
      );
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      if (!response.ok) {
        throw new TenvyrApiError(
          `Gateway returned HTTP ${response.status} ${response.statusText}`,
          response.status,
          `HTTP_${response.status}`,
        );
      }
      return null as unknown as T;
    }

    // The gateway can forward an upstream rejection as HTTP 200/201.
    // Workbench calls expect projections or receipts, never a failed envelope.
    if (!response.ok || (path.startsWith("/api/workbench/") && data !== null &&
        typeof data === "object" && "success" in data && data.success === false)) {
      throw TenvyrApiError.fromResponse(response.status, data);
    }

    return asCommandApiResponse(data) as T;
  }

  // Health
  async getHealth(): Promise<ApiResponse<{ status: string; service: string }>> {
    return this.request("/health");
  }

  async getMonitoring() {
    return parseMonitoring(await this.request("/api/workbench/monitoring", { timeoutMs: 8000 }));
  }

  // Runtime Onboarding
  async getRuntimeOnboarding(
    kind: RuntimeKind | string,
  ): Promise<{ status: RuntimeOnboardingStatusV1 }> {
    return this.request(
      `/api/workbench/onboarding/${encodeURIComponent(kind)}`,
    );
  }

  async onboardRuntime(
    runtimeKind: RuntimeKind | string,
    idempotencyKey: string = crypto.randomUUID(),
    codexTransport?: "app-server",
  ): Promise<ApiResponse<WorkbenchCommandResultV1<{ connectionId: string }>>> {
    return this.request("/api/workbench/commands/onboard-runtime", {
      method: "POST",
      body: { runtimeKind, idempotencyKey, codexTransport: runtimeKind === "codex" ? codexTransport : undefined },
    });
  }

  // Runtime Connections
  startCodexLogin(alias: string) {
    return this.request<unknown>("/api/workbench/codex/accounts/start", {
      method: "POST", body: { alias },
    });
  }

  async refreshCodexAccount(connectionId: string) {
    const response = await this.request<{ connectionId?: string }>("/api/workbench/codex/accounts/refresh", {
      method: "POST", body: { connectionId },
    });
    if (response?.connectionId !== connectionId) throw new Error("Codex account refresh failed");
    return response;
  }

  async cancelCodexLogin(connectionId: string, flowId: string) {
    const response = await this.request<{ connectionId?: string }>("/api/workbench/codex/accounts/cancel", {
      method: "POST", body: { connectionId, flowId },
    });
    if (response?.connectionId !== connectionId) throw new Error("Codex sign-in cancellation failed");
    return response;
  }

  async getWorkbenchConnections(): Promise<{
    cards: WorkbenchConnectionCardV1[];
    serverTime: string;
  }> {
    return this.request("/api/workbench/connections");
  }

  async getConnectionTemplates(): Promise<ApiResponse<ConnectionTemplateV1[]>> {
    return this.request("/api/connections/templates");
  }

  async getConnections(): Promise<ApiResponse<unknown[]>> {
    return this.request("/api/connections");
  }

  async getConnection(connectionId: string): Promise<ApiResponse<unknown>> {
    return this.request(`/api/connections/${encodeURIComponent(connectionId)}`);
  }

  async createConnection(
    connectionId: string,
    profile: unknown,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<unknown>> {
    return this.request("/api/connections", {
      method: "POST",
      body: { connectionId, profile, idempotencyKey },
    });
  }

  async reviseConnection(
    connectionId: string,
    profile: unknown,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<unknown>> {
    return this.request(
      `/api/connections/${encodeURIComponent(connectionId)}`,
      {
        method: "PATCH",
        body: { profile, idempotencyKey },
      },
    );
  }

  async testConnection(
    connectionId: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<ConnectionTestResultV1>> {
    return this.request(
      `/api/connections/${encodeURIComponent(connectionId)}/test`,
      {
        method: "POST",
        body: { idempotencyKey },
      },
    );
  }

  async revokeConnection(
    connectionId: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<unknown>> {
    return this.request(
      `/api/connections/${encodeURIComponent(connectionId)}/revoke`,
      {
        method: "POST",
        body: { idempotencyKey },
      },
    );
  }

  // Workspaces
  async getWorkspaces(): Promise<{ workspaces: WorkbenchWorkspaceV1[] }> {
    return this.request("/api/workbench/workspaces");
  }

  async createWorkspace(
    data: { name?: string; path: string },
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1<{ workspace: WorkbenchWorkspaceV1 }>>> {
    return this.request("/api/workbench/commands/create-workspace", {
      method: "POST",
      body: { ...data, idempotencyKey },
    });
  }

  // Team Templates & Team Run
  async getTeamTemplates(): Promise<{ templates: TeamTemplateV1[] }> {
    return this.request("/api/workbench/commands/team-templates");
  }

  async startTeamRun(
    request: StartTeamRunRequest,
  ): Promise<
    ApiResponse<WorkbenchCommandResultV1<{ executionId: string; runId: string; workspace?: string }>>
  > {
    return this.request("/api/workbench/commands/start-team-run", {
      method: "POST",
      body: request,
      timeoutMs: 60_000,
    });
  }

  async releaseExecutionWorkspace(
    workspaceExecutionId: string,
    idempotencyKey: string = crypto.randomUUID(),
    reason?: string,
  ): Promise<
    ApiResponse<
      WorkbenchCommandResultV1<{
        workspaceExecutionId: string;
        state: string;
      }>
    >
  > {
    return this.request(
      `/api/workbench/commands/workspaces/${encodeURIComponent(workspaceExecutionId)}/release`,
      {
        method: "POST",
        body: { idempotencyKey, ...(reason ? { reason } : {}) },
      },
    );
  }

  // Model Sources
  async getModelSources(): Promise<ApiResponse<ModelSourceV1[]>> {
    return this.request("/api/model-sources");
  }

  async createModelSource(
    source: unknown,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1<{ source: ModelSourceV1 }>>> {
    return this.request("/api/model-sources", {
      method: "POST",
      body: { idempotencyKey, source },
    });
  }

  async updateModelSource(
    sourceId: string,
    patch: unknown,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1<{ source: ModelSourceV1 }>>> {
    return this.request(`/api/model-sources/${encodeURIComponent(sourceId)}`, {
      method: "PATCH",
      body: { idempotencyKey, patch },
    });
  }

  async deleteModelSource(
    sourceId: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1>> {
    return this.request(`/api/model-sources/${encodeURIComponent(sourceId)}`, {
      method: "DELETE",
      body: { idempotencyKey },
    });
  }

  /** Test Model Source (endpoint/auth/catalog — never inference). */
  async testModelSource(
    sourceId: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1<{ source: ModelSourceV1 }>>> {
    return this.request(
      `/api/model-sources/${encodeURIComponent(sourceId)}/test`,
      {
        method: "POST",
        body: { idempotencyKey },
      },
    );
  }

  /** Refresh Models: bounded on-demand catalog projection. */
  async refreshModelSource(
    sourceId: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<
    ApiResponse<
      WorkbenchCommandResultV1<{ source: ModelSourceV1; catalog: ModelCatalogSnapshotV1 }>
    >
  > {
    return this.request(
      `/api/model-sources/${encodeURIComponent(sourceId)}/refresh`,
      {
        method: "POST",
        body: { idempotencyKey },
      },
    );
  }

  // P2 closure round 2: CONNECTION-SCOPED provider/model discovery. The
  // backend resolves the connection's CURRENT revision and uses its fixed
  // profile — the frontend never supplies executables/cwd/env/runtimeKind.

  async discoverRuntimeProviders(
    connectionId: string,
  ): Promise<ApiResponse<ProviderDiscoveryV1>> {
    return this.request("/api/provider-discovery/discover", {
      method: "POST",
      body: { connectionId },
    });
  }

  async refreshRuntimeModels(
    connectionId: string,
    providerId?: string,
  ): Promise<ApiResponse<RuntimeModelsRefreshV1>> {
    return this.request("/api/provider-discovery/refresh-models", {
      method: "POST",
      body: { connectionId, ...(providerId ? { providerId } : {}) },
    });
  }

  async getRuntimeProviderAuthMethods(
    connectionId: string,
    providerId: string,
  ): Promise<ApiResponse<ProviderAuthMethodsV1>> {
    return this.request("/api/provider-discovery/auth-methods", {
      method: "POST",
      body: { connectionId, providerId },
    });
  }

  /** Audited: a SMALL BOUNDED REAL invocation through the connection.
   *  May consume provider credits/tokens. */
  async testRuntimeTarget(
    connectionId: string,
    modelId: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1<{ evidence: TestTargetEvidenceV1 }>>> {
    return this.request("/api/provider-discovery/commands/test-target", {
      method: "POST",
      body: { idempotencyKey, connectionId, modelId },
    });
  }

  /** Audited: BEGIN the runtime-owned OpenCode auth flow with the SELECTED
   *  METHOD INDEX plus its expected fingerprint (type + label) from the
   *  selection UI. Idempotent BEFORE external side effects: an existing
   *  compatible flow is returned unchanged; a reordered/changed method
   *  fails closed. The same live management session completes the flow;
   *  Tenvyr never sees tokens. */
  async openCodeOauthBegin(
    connectionId: string,
    providerId: string,
    methodIndex: number,
    expected?: { type: "oauth" | "api"; label: string },
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1<OpenCodeAuthBeginV1>>> {
    return this.request("/api/provider-discovery/commands/oauth-begin", {
      method: "POST",
      body: {
        idempotencyKey,
        connectionId,
        providerId,
        methodIndex,
        ...(expected ? { expectedMethodType: expected.type, expectedMethodLabel: expected.label } : {}),
      },
    });
  }

  /** Post-PP1 hardening: browser-reload resume read — the active unexpired
   *  auth flow(s) for a connection (optionally one provider). Bounded
   *  non-secret data only (authFlowId, method identity, authorization URL,
   *  instructions, expiry); never the management-server password/token. */
  async getActiveAuthFlows(
    connectionId: string,
    providerId?: string,
  ): Promise<ApiResponse<ActiveAuthFlowV1[]>> {
    const params = new URLSearchParams({ connectionId });
    if (providerId) params.set("providerId", providerId);
    return this.request(
      `/api/provider-discovery/auth-flows/active?${params.toString()}`,
    );
  }

  /** Audited: COMPLETE the flow through the same live session. The bounded
   *  code (code flow only) is sent once and never logged/persisted. */
  async openCodeOauthComplete(
    authFlowId: string,
    code?: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1<{ connected: boolean }>>> {
    return this.request("/api/provider-discovery/commands/oauth-complete", {
      method: "POST",
      body: { idempotencyKey, authFlowId, ...(code !== undefined ? { code } : {}) },
    });
  }

  /** Cancel an in-flight auth flow (closes its management session). */
  async openCodeOauthCancel(authFlowId: string): Promise<ApiResponse<{ cancelled: boolean }>> {
    return this.request("/api/provider-discovery/commands/oauth-cancel", {
      method: "POST",
      body: { authFlowId },
    });
  }

  // Workbench Executions & Supervision
  async getWorkbenchExecutions(page: number = 1): Promise<{
    items: WorkbenchExecutionSummaryV1[];
    serverTime: string;
    page: number;
    truncated: boolean;
  }> {
    return this.request(
      `/api/workbench/executions?page=${encodeURIComponent(page)}`,
    );
  }

  async getWorkbenchExecution(
    executionId: string,
  ): Promise<WorkbenchExecutionProjectionV1> {
    const view = await this.request<WorkbenchExecutionProjectionV1>(
      `/api/workbench/executions/${encodeURIComponent(executionId)}`,
      { timeoutMs: 10_000 },
    );
    if (view?.schemaVersion !== 1 || view.execution?.id !== executionId ||
        typeof view.execution.status !== "string" || !Array.isArray(view.attempts) ||
        (view.coordination !== null && (!view.coordination?.run?.runId || !Array.isArray(view.coordination.iterations)))) {
      throw new MalformedResponseError("execution projection");
    }
    return view;
  }

  async getExecutionDiff(executionId: string) {
    const view = await this.request(
      `/api/workbench/executions/${encodeURIComponent(executionId)}/diff`, { timeoutMs: 20_000 },
    );
    return parseExecutionDiff(view, executionId);
  }

  async getExecutionEvents(executionId: string, after?: ExecutionEventCursor) {
    const params = new URLSearchParams({ limit: "50" });
    if (after) {
      params.set("afterReceivedAt", after.receivedAt);
      params.set("afterId", after.id);
    }
    const response = await this.request(
      `/api/executions/${encodeURIComponent(executionId)}/events?${params}`, { timeoutMs: 10_000 },
    );
    return parseExecutionEvents(response, executionId);
  }

  async readTimeline(executionId: string, previous: ExecutionEventSummary[]) {
    const rows = new Map(previous.map((row) => [row.id, row]));
    const sequences = new Map(previous.map((row) => [row.stepAttemptId, row.sequence]));
    let cursor: ExecutionEventCursor | undefined = previous.at(-1);
    let more = false;
    let gap = false;
    for (let page = 0; page < 4; page++) {
      const { events, next } = await this.getExecutionEvents(executionId, cursor);
      const size = rows.size;
      for (const row of events) {
        if (rows.has(row.id)) continue;
        const last = sequences.get(row.stepAttemptId);
        if (last !== undefined && row.sequence !== last + 1) gap = true;
        sequences.set(row.stepAttemptId, row.sequence);
        rows.set(row.id, row);
      }
      more = next !== null;
      if (!next) break;
      if (next.id === cursor?.id || rows.size === size) throw new MalformedResponseError("stalled cursor");
      cursor = next;
    }
    return { events: Array.from(rows.values()).slice(-100), more, gap, truncated: rows.size > 100 };
  }

  /** PP1 Slice B: exception-driven Attention queue (READ projection). */
  async getAttention(): Promise<AttentionViewV1> {
    return this.request(`/api/workbench/attention`);
  }

  async decideTool(proposalId: string, actionHash: string, approve: boolean) {
    const idempotencyKey = `tool:${proposalId}:${approve}`;
    const response = await this.request<ApiResponse<WorkbenchCommandResultV1>>(
      "/api/workbench/commands/decide-tool", {
        method: "POST", body: { proposalId, actionHash, approve, idempotencyKey }, timeoutMs: 20_000,
      },
    );
    const command = parseWorkbenchCommandResult<{ proposalId: string; status: string }>(response.data);
    if (command.outcome === "rejected") throw new Error(command.error?.message || "Decision rejected");
    if (command.action !== "decide-tool" || command.idempotencyKey !== idempotencyKey ||
        command.result?.proposalId !== proposalId || command.result.status !== (approve ? "APPROVED" : "DENIED")) {
      throw new MalformedResponseError("tool receipt");
    }
  }

  async resolveWait(
    runId: string,
    approve: boolean,
    idempotencyKey: string = crypto.randomUUID(),
    expected?: { expectedIterationNumber: number; expectedWaitReason: string },
  ): Promise<ApiResponse<WorkbenchCommandResultV1>> {
    return this.request(
      `/api/workbench/commands/waits/${encodeURIComponent(runId)}`,
      {
        method: "POST",
        body: { approve, idempotencyKey, ...expected },
        timeoutMs: 20_000,
      },
    );
  }

  async decideCoordinatorWait(
    executionId: string, approve: boolean, confirm: (summary: string) => boolean,
    expected?: { runId: string; currentIterationNumber: number; waitReason: string | null },
  ) {
    const projection = await this.getWorkbenchExecution(executionId);
    const run = projection.coordination?.run;
    if (!run || run.phase !== "WAITING_FOR_HUMAN" ||
        !Number.isSafeInteger(run.currentIterationNumber) || run.currentIterationNumber < 1 ||
        typeof run.waitReason !== "string" || !run.waitReason.trim() ||
        (expected && (expected.runId !== run.runId || expected.currentIterationNumber !== run.currentIterationNumber ||
          expected.waitReason !== run.waitReason))) {
      throw new Error("This coordinator decision changed. Refresh and review the current wait.");
    }
    if (!confirm(`${approve ? "Approve" : "Deny"} coordinator wait on ${executionId}, iteration ${run.currentIterationNumber}?\nThis decision only controls the loop. Tool and policy approvals are separate.\n\n${run.waitReason}`)) return false;
    const key = crypto.randomUUID();
    const res = await this.resolveWait(run.runId, approve, key, {
      expectedIterationNumber: run.currentIterationNumber, expectedWaitReason: run.waitReason,
    });
    const command = parseWorkbenchCommandResult<{ runId: string }>(res.data);
    if (command.outcome === "rejected") throw new Error(command.error?.message || "Decision rejected");
    if (command.action !== "resolve-wait" || command.idempotencyKey !== key || command.result?.runId !== run.runId) {
      throw new MalformedResponseError("wait receipt");
    }
    return true;
  }

  async cancelWorkbenchExecution(
    executionId: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1>> {
    return this.request(
      `/api/workbench/commands/executions/${encodeURIComponent(executionId)}/cancel`,
      {
        method: "POST",
        body: { idempotencyKey },
        timeoutMs: 20_000,
      },
    );
  }

  async replayWorkbenchExecution(
    executionId: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1<{ targetExecutionId: string }>>> {
    return this.request(
      `/api/workbench/commands/executions/${encodeURIComponent(executionId)}/replay`,
      {
        method: "POST",
        body: { idempotencyKey },
      },
    );
  }

  /** PP1 Slice C: continue a TERMINAL run on a NEW runtime team (bounded
   *  HandoffBundle as initial context, exclusive workspace transfer). */
  async continueWorkbenchExecution(
    executionId: string,
    request: {
      idempotencyKey: string;
      config: CoordinationConfigV1;
      followUpGoal?: string;
    },
  ): Promise<
    ApiResponse<
      WorkbenchCommandResultV1<{
        executionId: string;
        runId: string;
        bundleHash: string;
        sourceExecutionId: string;
      }>
    >
  > {
    return this.request(
      `/api/workbench/commands/executions/${encodeURIComponent(executionId)}/continue`,
      {
        method: "POST",
        body: request,
        timeoutMs: 60_000,
      },
    );
  }

  // Capsule, Compare, Audit
  async getCapsule(
    executionId: string,
  ): Promise<{ capsule: CapsuleSummaryV1 }> {
    return this.request(
      `/api/workbench/executions/${encodeURIComponent(executionId)}/capsule`,
    );
  }

  async compareExecutions(
    executionA: string,
    executionB: string,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<ApiResponse<WorkbenchCommandResultV1<{ comparison: unknown }>>> {
    return this.request("/api/workbench/commands/compare", {
      method: "POST",
      body: { executionA, executionB, idempotencyKey },
    });
  }

  async getAuditTrail(
    action?: string,
  ): Promise<{ items: AuditItemV1[]; truncated: boolean; serverTime: string }> {
    const query = action ? `?action=${encodeURIComponent(action)}` : "";
    return this.request(`/api/workbench/commands/audit${query}`);
  }

  // Legacy Pipelines
  async getPipelines(): Promise<ApiResponse<Pipeline[]>> {
    return this.request("/api/pipelines");
  }

  async getPipeline(id: string): Promise<ApiResponse<Pipeline>> {
    return this.request(`/api/pipelines/${encodeURIComponent(id)}`);
  }

  async createPipeline(body: unknown): Promise<ApiResponse<Pipeline>> {
    return this.request("/api/pipelines", {
      method: "POST",
      body,
    });
  }

  async getLegacyExecutions(): Promise<ApiResponse<LegacyExecution[]>> {
    return this.request("/api/executions");
  }

  async getLegacyExecution(id: string): Promise<ApiResponse<LegacyExecution>> {
    return this.request(`/api/executions/${encodeURIComponent(id)}`);
  }

  async triggerLegacyExecution(body: {
    pipelineId: string;
    input?: unknown;
  }): Promise<ApiResponse<LegacyExecution>> {
    return this.request("/api/executions", {
      method: "POST",
      body,
    });
  }

  async cancelLegacyExecution(id: string): Promise<ApiResponse<unknown>> {
    return this.request(`/api/executions/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
    });
  }
}

export const tenvyrApi = new TenvyrApiClient();
