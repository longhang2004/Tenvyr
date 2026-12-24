/**
 * Explainable team selection and the one-shot team-run payload.
 *
 * Order per role: explicit session choice → saved preference for this
 * operator + repository → eligible connections sorted by stable connection ID.
 * Only identifiers and bounds are ever persisted; the payload mirrors
 * `frontend/src/app/runs/new/page.tsx` so both surfaces freeze the same run.
 */
import { createHash } from "node:crypto";
import { pickerReadiness, quotaExhausted } from "./guards.mjs";

export const GOAL_MAX = 4096;
const NAME_MAX = 255;
/** Software Engineering template bounds (`TeamTemplates.java`). */
export const TEMPLATE_BOUNDS = Object.freeze({
  maxIterations: 3,
  maxWorkersPerIteration: 4,
  maxTotalWorkers: 12,
  loopDeadlineMs: 3_600_000,
  delegationDepthMax: 1,
});

const ROLE_CAPABILITY = {
  planner: "structuredResult",
  verifier: "structuredResult",
  worker: "invocation",
};

export function capabilitySupported(card, key) {
  const entries = Array.isArray(card.capabilities) ? card.capabilities : [];
  return entries.some((entry) => entry?.key === key && entry.supported === true);
}

export function readyFor(card, role) {
  if (!card?.connectionId || !card.executorId || typeof card.revoked !== "boolean") return { ok: false, reason: "Missing or revoked connection" };
  const readiness = pickerReadiness(card);
  if (!readiness.selectable) return { ok: false, reason: readiness.reason };
  if (!capabilitySupported(card, "invocation")) return { ok: false, reason: "No invocation capability" };
  if (!capabilitySupported(card, ROLE_CAPABILITY[role])) {
    return { ok: false, reason: `No ${ROLE_CAPABILITY[role]} capability` };
  }
  return { ok: true, reason: readiness.reason };
}

export const sortByConnectionId = (cards) =>
  [...cards].sort((left, right) => left.connectionId < right.connectionId ? -1 : left.connectionId > right.connectionId ? 1 : 0);

/**
 * Resolve one role.
 * @returns {{card:object|null, reason:string, rejected:Array<{connectionId:string,reason:string}>}}
 */
export function resolveRole({ role, cards, explicitId = null, preference = null }) {
  const rejected = [];
  const eligible = [];
  for (const card of sortByConnectionId(cards)) {
    const verdict = readyFor(card, role);
    if (verdict.ok) eligible.push({ card, note: verdict.reason });
    else rejected.push({ connectionId: card.connectionId, reason: verdict.reason });
  }

  if (explicitId) {
    const card = cards.find((candidate) => candidate.connectionId === explicitId);
    if (!card) {
      return {
        card: null,
        reason: `explicit choice ${explicitId} is not a known connection`,
        rejected,
        explicitMissing: true,
      };
    }
    const verdict = readyFor(card, role);
    if (!verdict.ok) {
      return {
        card: null,
        reason: `explicit choice ${explicitId} is not eligible: ${verdict.reason}`,
        rejected,
        explicitStale: true,
      };
    }
    return { card, reason: "explicit session choice", rejected };
  }

  if (preference) {
    const card = cards.find((candidate) => candidate.connectionId === preference);
    if (card) {
      const verdict = readyFor(card, role);
      if (verdict.ok && !quotaExhausted(card)) {
        return { card, reason: "saved preference for this repository", rejected };
      }
      rejected.push({ connectionId: preference, reason: `saved preference no longer eligible: ${verdict.reason}` });
    }
  }

  const automatic = eligible.find((entry) => !quotaExhausted(entry.card));
  if (!automatic) return { card: null, reason: "no eligible connection", rejected };
  return { card: automatic.card, reason: "automatic: lowest eligible connection ID", rejected };
}

/** True when one connection is asked to cover more than one role. */
export function needsRoleIsolation({ planner, verifier, workers, cards }) {
  const coordinators = [planner, verifier].filter(Boolean).map((card) => card.connectionId);
  const workerIds = new Set(workers.map((card) => card.connectionId));
  return (
    new Set(coordinators).size !== coordinators.length ||
    coordinators.some((id) => workerIds.has(id)) ||
    cards.some(
      (card) =>
        card.codexAccount &&
        (workerIds.has(card.connectionId) || coordinators.includes(card.connectionId)),
    )
  );
}

/**
 * Select the whole team.
 * @returns {{ok:boolean, planner:object, verifier:object, workers:object[],
 *   roleIsolation:boolean, rejected:Array, blocked:Array<{role:string,reason:string}>}}
 */
export function selectTeam({ cards, explicit = {}, preferences = {}, bounds = TEMPLATE_BOUNDS }) {
  const planner = resolveRole({ role: "planner", cards, explicitId: explicit.planner, preference: preferences.planner });
  const verifier = resolveRole({ role: "verifier", cards, explicitId: explicit.verifier, preference: preferences.verifier });

  const blocked = [];
  if (!planner.card) blocked.push({ role: "planner", reason: planner.reason });
  if (!verifier.card) blocked.push({ role: "verifier", reason: verifier.reason });

  const rejectedById = new Map();
  for (const entry of [...planner.rejected, ...verifier.rejected]) {
    if (!rejectedById.has(entry.connectionId)) rejectedById.set(entry.connectionId, entry.reason);
  }

  let workers = [];
  if (explicit.workers && explicit.workers.length > 0) {
    for (const id of explicit.workers) {
      const card = cards.find((candidate) => candidate.connectionId === id);
      if (!card) {
        blocked.push({ role: "worker", reason: `explicit worker ${id} is not a known connection` });
        continue;
      }
      const verdict = readyFor(card, "worker");
      if (!verdict.ok) {
        blocked.push({ role: "worker", reason: `explicit worker ${id} is not eligible: ${verdict.reason}` });
        continue;
      }
      workers.push(card);
    }
  } else if (Array.isArray(preferences.workers) && preferences.workers.length > 0) {
    for (const id of preferences.workers) {
      const card = cards.find((candidate) => candidate.connectionId === id);
      if (!card) continue;
      if (readyFor(card, "worker").ok && !quotaExhausted(card)) workers.push(card);
    }
  }
  if (workers.length === 0) {
    workers = sortByConnectionId(cards).filter(
      (card) => readyFor(card, "worker").ok && !quotaExhausted(card),
    );
  }

  const deduped = [];
  const seen = new Set();
  for (const card of workers) {
    if (seen.has(card.connectionId)) continue;
    seen.add(card.connectionId);
    deduped.push(card);
    if (deduped.length >= bounds.maxWorkersPerIteration) break;
  }
  workers = deduped;

  if (workers.length === 0) blocked.push({ role: "worker", reason: "no eligible worker connection" });

  const ok = Boolean(planner.card && verifier.card && workers.length > 0) && blocked.length === 0;
  return {
    ok,
    planner: planner.card,
    verifier: verifier.card,
    workers,
    workerReason: explicit.workers?.length ? "explicit session choice" :
      workers.every(card => preferences.workers?.includes(card.connectionId)) ? "saved preference" : "automatic: eligible connection IDs",
    plannerReason: planner.reason,
    verifierReason: verifier.reason,
    roleIsolation: needsRoleIsolation({
      planner: planner.card,
      verifier: verifier.card,
      workers,
      cards,
    }),
    rejected: [...rejectedById].map(([connectionId, reason]) => ({ connectionId, reason })),
    blocked,
  };
}

/** Reject blank/oversized goals before any request leaves the terminal. */
export function normalizeGoal(raw) {
  if (typeof raw !== "string") return { ok: false, goal: "", error: "Goal must be text" };
  const goal = raw.replace(/\r\n/g, "\n").trim();
  if (goal.length === 0) return { ok: false, goal: "", error: "Goal is required" };
  if (goal.length > GOAL_MAX) {
    return { ok: false, goal, error: `Goal is ${goal.length} characters; the limit is ${GOAL_MAX}` };
  }
  return { ok: true, goal, error: null };
}

const selection = (card) =>
  card ? { kind: "connection", name: card.connectionId } : { kind: "connection", name: "" };

function executorsFor({ planner, verifier, workers, cards }) {
  const executors = new Set();
  for (const card of [planner, verifier, ...workers]) {
    if (!card) continue;
    const found = cards?.find((candidate) => candidate.connectionId === card.connectionId) ?? card;
    if (found?.executorId) executors.add(found.executorId);
  }
  return [...executors];
}

/**
 * Build the exact `StartTeamRunRequest` the Workbench posts.
 * `idempotencyKey` is supplied by the caller so one user submission keeps one key.
 */
export function buildTeamRunRequest({
  goal,
  team,
  repo,
  workspaceId = null,
  isolation = "git-worktree",
  bounds = TEMPLATE_BOUNDS,
  budgetAccountId = null,
  idempotencyKey,
  cards,
}) {
  const allowedWorkers = team.workers.map(selection);
  const config = {
    schemaVersion: 1,
    planner: selection(team.planner),
    verifier: selection(team.verifier),
    allowedWorkers,
    allowedTargets: team.workers.map(({ connectionId }) => ({ connectionId })),
    ...(team.roleIsolation ? { roleIsolation: true } : {}),
    maxIterations: bounds.maxIterations,
    maxWorkersPerIteration: bounds.maxWorkersPerIteration,
    maxTotalWorkers: bounds.maxTotalWorkers,
    loopDeadlineMs: bounds.loopDeadlineMs,
    delegationDepthMax: bounds.delegationDepthMax,
    allowedExecutors: executorsFor({ ...team, cards }),
    ...(budgetAccountId ? { budgetAccountId } : {}),
  };
  const name = `tenvyr:${String(repo?.root ?? "run").split(/[\\/]/).filter(Boolean).pop() ?? "run"}`.slice(
    0,
    NAME_MAX,
  );
  return {
    idempotencyKey,
    name,
    goal,
    config,
    ...(workspaceId
      ? { workspace: { workspaceId } }
      : repo?.root
        ? { workspace: { path: repo.root } }
        : {}),
    ...(workspaceId || repo?.root ? { executionIsolation: isolation } : {}),
  };
}

/** Canonical, order-stable JSON so a fingerprint survives object churn. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Fingerprint of one user submission: the request without its idempotency key. */
export function requestFingerprint(request) {
  const { idempotencyKey: _ignored, ...rest } = request;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex").slice(0, 32);
}

export function goalHash(goal) {
  return createHash("sha256").update(String(goal)).digest("hex").slice(0, 32);
}
