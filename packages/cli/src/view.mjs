/**
 * Terminal rendering. Every server-supplied string is sanitized here first:
 * agent output, task IDs and reasons never reach the terminal raw.
 */
import { sanitizeText } from "./guards.mjs";

export function useColor(env = process.env, stdout = process.stdout) {
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR) return env.FORCE_COLOR !== "0";
  if (env.CI) return false;
  return Boolean(stdout?.isTTY);
}

const TERMINAL_PHASES = new Set(["ACCEPTED", "FAILED", "CANCELLED", "LIMIT_REACHED"]);

export const isTerminalPhase = (phase) => TERMINAL_PHASES.has(String(phase));

export function formatRepo(repo) {
  const branch = repo.detached ? "detached HEAD" : repo.branch;
  const dirty = repo.dirty
    ? `dirty (${repo.dirtyEntries.length}${repo.dirtyEntries.length >= 50 ? "+" : ""} path${repo.dirtyEntries.length === 1 ? "" : "s"})`
    : "clean";
  return [
    `repository  ${repo.root}`,
    `branch      ${sanitizeText(branch || "unknown", 120)} @ ${repo.headSha.slice(0, 12)} · ${dirty}`,
  ];
}

export function formatTeam(team, cards) {
  const lines = [];
  const describe = (role, card, reason) => {
    if (!card) return `  ${role.padEnd(9)} — unavailable`;
    const found = cards?.find((candidate) => candidate.connectionId === card.connectionId) ?? card;
    const alias = found.codexAccount?.alias ? ` (codex:${sanitizeText(found.codexAccount.alias, 64)})` : "";
    const quota = found.codexAccount?.state ? ` · quota ${sanitizeText(found.codexAccount.state, 32)}` : "";
    const transport = found.codexTransport === "app-server" ? " · read-only (App Server)" : " · write capability unknown";
    return `  ${role.padEnd(9)} ${sanitizeText(found.connectionId, 120)}${alias} · ${sanitizeText(
      found.runtimeKind ?? "runtime",
      32,
    )} · runtime default${quota}${transport}\n            reason: ${sanitizeText(reason, 160)}`;
  };
  lines.push(describe("planner", team.planner, team.plannerReason));
  lines.push(describe("verifier", team.verifier, team.verifierReason));
  for (const worker of team.workers) {
    lines.push(describe("worker", worker, team.workerReason));
  }
  return lines;
}

export function formatTeamBounds(bounds, { roleIsolation, isolation, workspaceLabel, templateId, budget }) {
  return [
    `  template    ${templateId} · ${isolation}${roleIsolation ? " · role isolation on" : ""}`,
    `  bounds      ${bounds.maxIterations} iterations · ${bounds.maxWorkersPerIteration}/iteration · ${bounds.maxTotalWorkers} workers total`,
    `  deadline    ${Math.round(bounds.loopDeadlineMs / 60000)} min loop deadline`,
    `  workspace   ${sanitizeText(workspaceLabel, 200)}`,
    `  budget      ${budget || "runtime default"} · spend unknown until reported`,
  ];
}

export function formatStackPlan(plan) {
  const lines = ["Tenvyr is not running yet. Cold start would:"];
  for (const service of plan.services) {
    lines.push(`  ${service.state === "UP" ? "keep " : "start"} ${service.name.padEnd(12)} ${sanitizeText(service.url, 120)}`);
  }
  lines.push(`  ports       ${plan.ports.join(", ")}`);
  lines.push(`  infra       ${plan.infra.join(", ")}`);
  lines.push("  note        services stay alive after this terminal exits");
  return lines;
}

export function formatIteration(iteration) {
  const tasks = Array.isArray(iteration.workerManifest) ? iteration.workerManifest : [];
  const done = tasks.filter((task) => task.status === "COMPLETED" || task.status === "SUCCESS").length;
  const parts = tasks
    .slice(0, 4)
    .map((task) => `${sanitizeText(task.taskId, 40)}=${sanitizeText(task.status, 16)}`);
  return `iteration ${iteration.iterationNumber} · workers ${done}/${tasks.length}${
    parts.length > 0 ? ` · ${parts.join(" ")}` : ""
  }${iteration.decisionAction ? ` · decision ${sanitizeText(iteration.decisionAction, 24)}` : ""}`;
}

/** One compact state line; returns null when nothing user-visible changed. */
export function describeRun(projection) {
  if (!projection || typeof projection !== "object") return null;
  if (projection.error) {
    return { key: `error:${projection.error.code}`, line: `gateway: ${sanitizeText(projection.error.message, 200)}` };
  }
  const execution = projection.execution ?? {};
  const coordination = projection.coordination;
  if (!coordination) {
    return {
      key: `exec:${execution.status}`,
      line: `run ${sanitizeText(execution.status, 24)} (no coordinated run)`,
    };
  }
  const run = coordination.run ?? {};
  const iterations = Array.isArray(coordination.iterations) ? coordination.iterations : [];
  const last = iterations[iterations.length - 1];
  const workers = Array.isArray(projection.attempts)
    ? projection.attempts.filter((attempt) => attempt.status === "RUNNING" || attempt.status === "DISPATCHED")
    : [];
  const paused = Array.isArray(projection.quotaPaused) ? projection.quotaPaused : [];
  const key = [
    run.phase,
    run.currentIterationNumber,
    last?.decisionAction ?? "",
    workers.map(worker => worker.attemptId ?? worker.stepId).join(","),
    paused.join(","),
    run.waitReason,
    last && formatIteration(last),
    execution.status,
  ].join("|");
  const parts = [`phase ${sanitizeText(run.phase ?? "unknown", 32)}`];
  if (run.currentIterationNumber !== undefined) {
    parts.push(`iteration ${sanitizeText(String(run.currentIterationNumber), 8)}/${sanitizeText(String(run.maxIterations ?? "?"), 8)}`);
  }
  parts.push("active attempts " + workers.length);
  if (run.remainingDeadlineMs !== undefined) {
    parts.push(`deadline ${Math.max(0, Math.round(Number(run.remainingDeadlineMs) / 1000))}s left`);
  }
  if (paused.length > 0) parts.push(`quota paused: ${paused.map((entry) => sanitizeText(entry, 40)).join(", ")}`);
  if (last) parts.push(formatIteration(last));
  if (projection.attemptsTruncated || coordination.truncated) parts.push("history truncated");
  if (run.waitReason) parts.push(`wait: ${sanitizeText(run.waitReason, 200)}`);
  if (execution.terminationReason) parts.push(`ended: ${sanitizeText(execution.terminationReason, 200)}`);
  return { key, line: parts.join(" · ") };
}

export function describeWorkspace(projection) {
  const lease = projection?.coordination?.run?.executionWorkspace;
  if (!lease) return null;
  const dirty = lease.hasUncommittedWork === true ? " · uncommitted work" : "";
  return `workspace   ${sanitizeText(lease.mode ?? "unknown", 16)} ${sanitizeText(lease.path ?? "", 400)} [${sanitizeText(
    lease.state ?? "unknown",
    16,
  )}]${dirty}`;
}

export function describeDecisions(projection) {
  const iterations = Array.isArray(projection?.coordination?.iterations)
    ? projection.coordination.iterations
    : [];
  const decided = iterations
    .filter((iteration) => iteration.decisionAction)
    .map(
      (iteration) =>
        `  #${iteration.iterationNumber} ${sanitizeText(iteration.decisionAction, 24)}${
          iteration.decisionReason ? ` — ${sanitizeText(iteration.decisionReason, 200)}` : ""
        }`,
    );
  return decided;
}

export function describeAttempts(projection) {
  const attempts = Array.isArray(projection?.attempts) ? projection.attempts : [];
  return attempts.slice(0, 8).map((attempt) => {
    const alias = attempt.codexAccountAlias ? ` · ${sanitizeText(attempt.codexAccountAlias, 40)}` : "";
    const model = attempt.requestedModelId ? ` · ${sanitizeText(attempt.requestedModelId, 60)}` : "";
    const error = attempt.error ? " · error recorded" : "";
    const id = attempt.attemptId ? " · " + sanitizeText(attempt.attemptId, 80) : "";
    return `  ${sanitizeText(attempt.stepId, 40)} #${attempt.attemptNumber} ${sanitizeText(attempt.status, 16)}${alias}${model}${id}${error}`;
  });
}

/** Bounded, sanitized diff evidence. `known:false` is shown as `unknown`. */
export function formatDiff(diff, { maxFiles = 20 } = {}) {
  if (!diff || diff.known !== true) {
    const reason = sanitizeText(diff?.reason ?? "no diff evidence source", 200);
    return [`diff        unknown (${reason})`];
  }
  const lines = [`diff        ${diff.files.length} changed path${diff.files.length === 1 ? "" : "s"}${diff.truncated ? " (truncated)" : ""}`];
  for (const file of diff.files.slice(0, maxFiles)) {
    const counts = file.binary ? "binary" : file.additions == null ? "counts unknown" : `+${file.additions} -${file.deletions}`;
    lines.push(`  ${file.status.padEnd(2)} ${sanitizeText(file.path, 400)}  ${counts}`);
  }
  if (diff.files.length > maxFiles) lines.push(`  … ${diff.files.length - maxFiles} more paths`);
  if (diff.filesTruncated) lines.push("  (path list truncated by the server)");
  return lines;
}

export function formatPendingDecision(projection) {
  const run = projection?.coordination?.run;
  if (run?.phase !== "WAITING_FOR_HUMAN") return null;
  const lines = [`pending     coordinator decision (run ${sanitizeText(run.runId, 60)})`];
  if (run.waitReason) lines.push(`  reason    ${sanitizeText(run.waitReason, 400)}`);
  lines.push("  this is a coordinator wait; tool/policy approvals are a separate queue");
  return lines;
}

export function formatDetach(executionId) {
  return [
    "",
    `detached from execution ${sanitizeText(executionId, 80)}`,
    `reconnect: tenvyr resume ${sanitizeText(executionId, 80)}`,
    "Detaching leaves the run and its workspace unchanged.",
  ];
}

export function commandHelp() {
  return [
    "commands    /status /diff /approve /deny /allow-tool <hash> /deny-tool <hash> /cancel /exit /new",
    "            any other line is a follow-up goal for the finished run",
  ];
}

export { TERMINAL_PHASES };
