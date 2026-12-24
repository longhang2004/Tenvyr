"use client";

import { useState } from "react";
import { tenvyrApi } from "../../../lib/tenvyr-api/client.ts";
import type {
  ExecutionDiffV1,
  ExecutionEventSummary,
  WorkbenchExecutionProjectionV1,
} from "../../../lib/tenvyr-api/types.ts";
import { StatusBadge } from "../../../components/shared/StatusBadge.tsx";

export function RunTimeline({ view, events, partial, catchingUp, unavailable }: {
  view: WorkbenchExecutionProjectionV1;
  events: ExecutionEventSummary[];
  partial: boolean;
  catchingUp: boolean;
  unavailable: boolean;
}) {
  const [diff, setDiff] = useState<ExecutionDiffV1 | null>();
  const [loading, setLoading] = useState(false);
  const readDiff = async () => {
    setLoading(true);
    setDiff(undefined);
    setDiff(await tenvyrApi.getExecutionDiff(view.execution.id).catch(() => null));
    setLoading(false);
  };

  const roles = new Map<string, string>();
  for (const iteration of view.coordination?.iterations ?? []) {
    const round = `Iteration ${iteration.iterationNumber}`;
    if (iteration.plannerStepId) roles.set(iteration.plannerStepId, `${round} · Planner`);
    for (const worker of iteration.workerManifest) roles.set(worker.taskId, `${round} · Worker`);
    if (iteration.verifierStepId) roles.set(iteration.verifierStepId, `${round} · Verifier`);
  }
  const decision = view.coordination?.iterations.at(-1)?.decisionAction;
  return (
    <section className="card" aria-label="Run timeline" style={{ overflowWrap: "anywhere" }}>
      <div className="card-header">
        <h2 className="card-title">Run timeline</h2>
        <button className="btn btn-secondary btn-sm" onClick={readDiff} disabled={loading}>
          {loading ? "Reading changes…" : diff === undefined ? "View changes" : "Refresh changes"}
        </button>
      </div>
      {diff !== undefined && (
        <div role="status">
          {!diff?.known ? "Workspace changes unknown." : (
            <>
              <strong>Workspace snapshot · {diff.files.length} {diff.files.length === 1 ? "file" : "files"}</strong>
              <ul style={{ maxHeight: "14rem", overflow: "auto", listStyle: "none" }}>
                {diff.files.map((file, index) => (
                  <li key={index}>
                    <code>{file.path}</code> · {file.status === "??" ? "Untracked" : [
                      file.status[0]?.trim() && `Staged ${file.status[0]}`,
                      file.status[1]?.trim() && `Unstaged ${file.status[1]}`,
                    ].filter(Boolean).join(" · ")}
                    {file.binary ? " · Binary" : file.additions !== null && file.deletions !== null
                      ? ` · +${file.additions} −${file.deletions}` : " · Line counts unknown"}
                  </li>
                ))}
              </ul>
              {(diff.truncated || diff.filesTruncated) && <p>File evidence is truncated.</p>}
            </>
          )}
        </div>
      )}
      <p role="status">Verifier decision · {decision ?? "Unknown"} · Tool activity unknown</p>
      <ol style={{ maxHeight: "14rem", overflowY: "auto", listStyle: "none", margin: "0.75rem 0" }}>
        {view.attempts.map((attempt) => (
          <li key={attempt.attemptId ?? `${attempt.stepId}:${attempt.attemptNumber}`} style={{ paddingBlock: "0.35rem" }}>
            <StatusBadge status={attempt.status} /> {roles.get(attempt.stepId) ?? "Role unknown"} · {attempt.stepId}
            {attempt.codexAccountAlias && ` · Codex ${attempt.codexAccountAlias}`}
            <div style={{ fontSize: "0.8rem", color: "var(--text-secondary)" }}>
              Attempt {attempt.attemptNumber} · <code>{attempt.attemptId ?? "Unknown"}</code>
            </div>
          </li>
        ))}
      </ol>
      <details>
        <summary>Agent events ({events.length}){catchingUp && " · Catching up…"}</summary>
        <ol style={{ maxHeight: "14rem", overflowY: "auto", listStyle: "none" }}>
          {events.slice().reverse().map((row) => (
            <li key={row.id}>
              <time dateTime={row.receivedAt}>{new Date(row.receivedAt).toLocaleTimeString()}</time>
              {" · "}{row.type} · Attempt <code>{row.stepAttemptId}</code> · Event {row.sequence}
            </li>
          ))}
        </ol>
      </details>
      {unavailable && <p role="status">Event history unavailable. Reconnecting…</p>}
      {partial && <p>Event history has gaps or is truncated. Showing up to 100 recent events.</p>}
      {(view.attemptsTruncated || view.coordination?.truncated || view.artifactsTruncated || view.delegation?.truncated) &&
        <p>Some execution evidence is truncated.</p>}
    </section>
  );
}
