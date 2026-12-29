/**
 * Portable Gateway client for the terminal.
 *
 * Mirrors the request shapes of `frontend/src/lib/tenvyr-api/client.ts` and
 * keeps React/Next.js out. It holds no credentials, never touches the
 * database and never launches a provider: every authority decision stays in
 * the Java control plane.
 */
import { parseCommandResult, parseExecutionDiff, MalformedResponseError } from "./guards.mjs";

export const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3000";
const READ_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 35_000;

export class GatewayError extends Error {
  constructor(message, { status = 0, code = "GATEWAY_ERROR", path = "" } = {}) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

const trimBase = (baseUrl) => String(baseUrl).replace(/\/+$/, "");

function unwrapData(body) {
  if (body && typeof body === "object" && body.success === true && "data" in body) return body.data;
  return body;
}

/** Session-stable identity for one extraction of the same logical selection. */
export class GatewayClient {
  #base;
  #fetch;
  #readTimeoutMs;
  #commandTimeoutMs;

  constructor(baseUrl = DEFAULT_GATEWAY_URL, options = {}) {
    this.#base = trimBase(baseUrl);
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#readTimeoutMs = options.readTimeoutMs ?? READ_TIMEOUT_MS;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
  }

  get baseUrl() {
    return this.#base;
  }

  async #request(path, { method = "GET", body, timeoutMs } = {}) {
    const url = `${this.#base}${path.startsWith("/") ? path : `/${path}`}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.#readTimeoutMs);
    let response, text;
    try {
      response = await this.#fetch(url, {
        method,
        redirect: "error",
        signal: controller.signal,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      text = await response.text();
    } catch (error) {
      const reason = error?.name === "AbortError" ? "timed out" : String(error?.message ?? error);
      throw new GatewayError(`Gateway ${method} ${path} ${reason}`, {
        code: "NETWORK_ERROR",
        path,
      });
    } finally {
      clearTimeout(timer);
    }


    let parsed = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (!response.ok) {
          throw new GatewayError(`Gateway returned HTTP ${response.status}`, {
            status: response.status,
            code: `HTTP_${response.status}`,
            path,
          });
        }
        throw new GatewayError("Gateway returned a non-JSON body", {
          status: response.status,
          code: "MALFORMED_BODY",
          path,
        });
      }
    }

    if (!response.ok) {
      const detail =
        parsed?.message ?? parsed?.error?.message ?? parsed?.error ?? `HTTP ${response.status}`;
      throw new GatewayError(String(detail), {
        status: response.status,
        code: `HTTP_${response.status}`,
        path,
      });
    }
    if (parsed && parsed.success === false) {
      const detail = parsed?.error?.message ?? parsed?.error ?? parsed?.message ?? "Gateway rejected the request";
      throw new GatewayError(String(detail), { status: response.status, code: "REJECTED", path });
    }
    return parsed;
  }

  /** Raw readiness probe: never throws, returns the transport outcome. */
  async probe(path, timeoutMs = 1500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.#fetch(`${this.#base}${path}`, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      const text = await response.text();
      let body = null;
      try {
        body = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { reached: true, status: response.status, body };
    } catch (error) {
      return {
        reached: false,
        status: 0,
        body: null,
        error: error?.name === "AbortError" ? "timeout" : String(error?.message ?? error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async getHealth() {
    return unwrapData(await this.#request("/health"));
  }

  async getConnections() {
    const body = await this.#request("/api/workbench/connections");
    if (!Array.isArray(body?.cards)) {
      throw new GatewayError("Connection cards are malformed", { code: "MALFORMED_RESPONSE" });
    }
    return body.cards;
  }

  async getWorkspaces() {
    const body = await this.#request("/api/workbench/workspaces");
    if (!Array.isArray(body?.workspaces)) {
      throw new GatewayError("Workspace list is malformed", { code: "MALFORMED_RESPONSE" });
    }
    return body.workspaces;
  }

  async getTeamTemplates() {
    const body = await this.#request("/api/workbench/commands/team-templates");
    if (!Array.isArray(body?.templates)) {
      throw new GatewayError("Team templates are malformed", { code: "MALFORMED_RESPONSE" });
    }
    return body.templates;
  }

  async createWorkspace(input, idempotencyKey) {
    return this.#command(
      "/api/workbench/commands/create-workspace",
      { ...input, idempotencyKey },
      "workspaceId",
    );
  }

  async refreshCodexAccount(connectionId) {
    const body = await this.#request("/api/workbench/codex/accounts/refresh", {
      method: "POST",
      body: { connectionId },
    });
    if (body?.connectionId !== connectionId) {
      throw new GatewayError("Codex account refresh failed for this connection", {
        code: "REFRESH_FAILED",
      });
    }
    return body;
  }

  async startTeamRun(request) {
    return this.#command("/api/workbench/commands/start-team-run", request, "executionId");
  }

  async continueExecution(executionId, { idempotencyKey, config, followUpGoal }) {
    return this.#command(
      `/api/workbench/commands/executions/${encodeURIComponent(executionId)}/continue`,
      {
        idempotencyKey,
        config,
        ...(followUpGoal === undefined ? {} : { followUpGoal }),
      },
      "executionId",
    );
  }

  async decideTool(proposalId, actionHash, approve) {
    return this.#command("/api/workbench/commands/decide-tool", {
      proposalId, actionHash, approve, idempotencyKey: `tool:${proposalId}:${approve}`,
    }, "proposalId");
  }

  async resolveWait(runId, approve, idempotencyKey, expected) {
    return this.#command(
      `/api/workbench/commands/waits/${encodeURIComponent(runId)}`,
      { approve, idempotencyKey, ...expected },
      null,
    );
  }

  async cancelExecution(executionId, idempotencyKey) {
    return this.#command(
      `/api/workbench/commands/executions/${encodeURIComponent(executionId)}/cancel`,
      { idempotencyKey },
      null,
    );
  }

  async getExecution(executionId) {
    const body = unwrapData(await this.#request('/api/workbench/executions/' + encodeURIComponent(executionId)));
    if (!body?.error && body?.execution?.id !== executionId) {
      throw new GatewayError("Execution identity mismatch", { code: "MALFORMED_RESPONSE" });
    }
    return body;
  }

  async findStart(key) {
    const history = await this.#request("/api/workbench/commands/audit?action=start-team-run");
    return history?.items?.find(row => row.action === "start-team-run" && row.idempotencyKey === key)?.outcome;
  }

  async getExecutionDiff(executionId) {
    const body = await this.#request(
      `/api/workbench/executions/${encodeURIComponent(executionId)}/diff`,
      { timeoutMs: 20_000 },
    );
    const diff = parseExecutionDiff(unwrapData(body));
    if (diff.executionId !== executionId) throw new GatewayError("Diff identity mismatch", { code: "MALFORMED_RESPONSE" });
    return diff;
  }

  /** One incremental page of execution events (`afterReceivedAt` + `afterId`). */
  async listEvents(executionId, cursor = null, limit = 50) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (cursor?.receivedAt && cursor?.id) {
      params.set("afterReceivedAt", cursor.receivedAt);
      params.set("afterId", cursor.id);
    }
    const body = await this.#request(
      `/api/executions/${encodeURIComponent(executionId)}/events?${params.toString()}`,
    );
    const data = unwrapData(body);
    if (!Array.isArray(data?.events) || data.events.length > limit ||
        data.events.some(event => event.executionId !== executionId || typeof event.id !== "string" ||
          typeof event.receivedAt !== "string" || !Number.isFinite(Date.parse(event.receivedAt))) ||
        (data.next != null && (data.next.id !== data.events.at(-1)?.id || data.next.id === cursor?.id ||
          !Number.isFinite(Date.parse(data.next.receivedAt))))) {
      throw new GatewayError("Invalid execution event page", { code: "MALFORMED_RESPONSE" });
    }
    return {
      events: data.events.map(({ id, receivedAt, type }) => ({ id, receivedAt, type })),
      next:
        data?.next && typeof data.next.receivedAt === "string" && typeof data.next.id === "string"
          ? { receivedAt: data.next.receivedAt, id: data.next.id }
          : null,
    };
  }

  async #command(path, payload, requiredResultField) {
    const body = await this.#request(path, {
      method: "POST",
      body: payload,
      timeoutMs: this.#commandTimeoutMs,
    });
    let parsed;
    try {
      parsed = parseCommandResult(body);
    } catch (error) {
      if (error instanceof MalformedResponseError) {
        throw new GatewayError(error.message, { code: "MALFORMED_COMMAND_RESULT", path });
      }
      throw error;
    }
    if (parsed.outcome === "rejected") {
      const code = "COMMAND_REJECTED";
      const message = parsed.error?.message ?? "Command rejected";
      throw new GatewayError(message, { status: 200, code, path });
    }
    const action = path.endsWith("/continue") ? "continue-run"
      : path.endsWith("/cancel") ? "cancel-execution"
      : path.includes("/waits/") ? "resolve-wait" : path.split("/").at(-1);
    const validId = value => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,255}$/.test(value);
    const target = decodeURIComponent(path.split("/").at(action === "resolve-wait" ? -1 : -2));
    if (parsed.action !== action || parsed.idempotencyKey !== payload.idempotencyKey
      || (requiredResultField && !validId(parsed.result?.[requiredResultField]))
      || (requiredResultField === "executionId" && !validId(parsed.result?.runId))
      || (action === "decide-tool" && (parsed.result?.proposalId !== payload.proposalId ||
            parsed.result?.status !== (payload.approve ? "APPROVED" : "DENIED")))
      || (action === "resolve-wait" && parsed.result?.runId !== target)
      || (action === "cancel-execution" && parsed.result?.executionId !== target)
      || (action === "continue-run" && parsed.result?.sourceExecutionId !== target)) {
      throw new GatewayError(`Command result is missing ${requiredResultField}`, {
        code: "MALFORMED_COMMAND_RESULT",
        path,
      });
    }
    return parsed;
  }
}
