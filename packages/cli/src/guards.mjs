/**
 * Portable subset of `frontend/src/lib/tenvyr-api/guards.ts`.
 *
 * Policy is identical: a missing or malformed authority field is an error,
 * never an optimistic default. `test/parity.test.mjs` compares this module
 * against the frontend guards on the same fixtures.
 */

export class MalformedResponseError extends Error {
  constructor(path) {
    super(`Unknown / malformed response (invalid field: ${path})`);
    this.name = "MalformedResponseError";
    this.path = path;
  }
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === "string" && value.length > 0;

/**
 * Strict parse of the audited Workbench command envelope
 * `{ action, idempotencyKey, outcome, result?, error? }`.
 */
export function parseCommandResult(value) {
  if (!isRecord(value)) throw new MalformedResponseError("workbench command result");
  if (!isNonEmptyString(value.action)) {
    throw new MalformedResponseError(`action (got ${String(value.action)})`);
  }
  if (!isNonEmptyString(value.idempotencyKey)) throw new MalformedResponseError("idempotencyKey");
  if (
    value.outcome !== "executed" &&
    value.outcome !== "duplicate" &&
    value.outcome !== "rejected"
  ) {
    throw new MalformedResponseError(`outcome (got ${String(value.outcome)})`);
  }
  const result = {
    action: value.action,
    idempotencyKey: value.idempotencyKey,
    outcome: value.outcome,
  };
  if (value.result !== undefined) {
    if (!isRecord(value.result)) throw new MalformedResponseError("result");
    result.result = value.result;
  }
  if (value.error !== undefined) {
    if (
      !isRecord(value.error) ||
      typeof value.error.code !== "string" ||
      typeof value.error.message !== "string"
    ) {
      throw new MalformedResponseError("error");
    }
    result.error = { code: value.error.code, message: value.error.message };
  }
  return result;
}

/**
 * Truthful run-picker readiness — byte-for-byte the frontend rule.
 * REVOKED is never selectable; AUTH_REQUIRED points at sign-in; UNAVAILABLE
 * carries its reason; DEGRADED stays selectable but visibly warned.
 */
export function pickerReadiness(card) {
  if (card.revoked || card.status === "REVOKED") return { selectable: false, reason: "Revoked" };
  const state = card.codexAccount?.state;
  if (
    card.codexAccount &&
    state !== "READY" &&
    state !== "QUOTA_UNKNOWN" &&
    state !== "RATE_LIMITED"
  ) {
    return { selectable: false, reason: `${state || "Unknown"} — check Runtimes` };
  }
  if ((card.status === "AVAILABLE" || card.status === "DEGRADED") && state === "QUOTA_UNKNOWN") {
    return { selectable: true, reason: "Provider did not report quota" };
  }
  if ((card.status === "AVAILABLE" || card.status === "DEGRADED") && state === "RATE_LIMITED") {
    return { selectable: true, reason: "Rate limited — work will pause" };
  }
  switch (card.status) {
    case "AVAILABLE":
      return { selectable: true, reason: null };
    case "DEGRADED":
      return { selectable: true, reason: "Degraded — may fail" };
    case "AUTH_REQUIRED":
      return { selectable: false, reason: "Sign in on Runtimes" };
    case "UNAVAILABLE":
      return {
        selectable: false,
        reason: card.reasonCode ? `Unavailable (${card.reasonCode})` : "Unavailable",
      };
    case "DRAFT":
      return { selectable: false, reason: "Not tested yet" };
    default:
      return { selectable: false, reason: "Status unknown" };
  }
}

/**
 * A quota-exhausted managed account may never be chosen automatically; the
 * operator has to opt in and understand the run will wait.
 */
export function quotaExhausted(card) {
  const state = card.codexAccount?.state;
  return state === "RATE_LIMITED" || state === "QUOTA_EXHAUSTED" ||
    [card.codexAccount?.primary, card.codexAccount?.secondary].some(window => window && window.usedPercent >= 100);
}

/** Strip terminal control sequences from server-controlled text. */
export function sanitizeText(value, max = 4096) {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const stripped = value
    .replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/gu, "")
    .replace(/\b(?:sk-[\w-]{10,}|gh[pousr]_[\w-]+|Bearer\s+\S+)/gi, "[redacted]")
    .replace(/\b(token|password|secret|api[_-]?key|device[_-]?code)\s*[:=]\s*\S+/gi, "$1=[redacted]");
  return stripped.length > max ? `${stripped.slice(0, max)}…` : stripped;
}

/**
 * Strict parse of the bounded server-side diff projection
 * (`GET /api/workbench/executions/:id/diff`). `known:false` is a truthful
 * "no evidence source", never an empty result presented as "no changes".
 */
export function parseExecutionDiff(value) {
  if (!isRecord(value)) throw new MalformedResponseError("execution diff");
  if (value.schemaVersion !== 1) {
    throw new MalformedResponseError(`schemaVersion (got ${String(value.schemaVersion)})`);
  }
  if (!isNonEmptyString(value.executionId)) throw new MalformedResponseError("executionId");
  if (typeof value.known !== "boolean") throw new MalformedResponseError("known");
  const diff = {
    schemaVersion: 1,
    executionId: value.executionId,
    known: value.known,
    reason: typeof value.reason === "string" && value.reason.length > 0 ? value.reason : null,
    workspaceExecutionId: typeof value.workspaceExecutionId === "string" ? value.workspaceExecutionId : null,
    mode: typeof value.mode === "string" ? value.mode : null,
    path: typeof value.path === "string" ? value.path : null,
    baseHeadSha: typeof value.baseHeadSha === "string" ? value.baseHeadSha : null,
    hasUncommittedWork:
      typeof value.hasUncommittedWork === "boolean" ? value.hasUncommittedWork : null,
    files: [],
    truncated: value.truncated === true,
    filesTruncated: value.filesTruncated === true,
  };
  if (value.known && (!Array.isArray(value.files) || value.files.length > 128)) throw new MalformedResponseError("files");
  if (Array.isArray(value.files)) {
    for (const entry of value.files) {
      if (!isRecord(entry) || !isNonEmptyString(entry.path)) {
        throw new MalformedResponseError("files entry");
      }
      diff.files.push({
        path: entry.path.slice(0, 4096),
        status: typeof entry.status === "string" ? sanitizeText(entry.status.slice(0, 2)) : "??",
        additions: typeof entry.additions === "number" ? entry.additions : null,
        deletions: typeof entry.deletions === "number" ? entry.deletions : null,
        binary: entry.binary === true,
      });
    }
  }
  return diff;
}
