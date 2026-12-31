"use client";

import React, { useState, useEffect, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import {
  CheckCircle2,
  XCircle,
  UserCheck,
  AlertTriangle,
  RotateCcw,
  ArrowRightCircle,
  StopCircle,
  RefreshCw,
} from "lucide-react";
import { tenvyrApi } from "../../../lib/tenvyr-api/client.ts";
import { parseLaunchedExecution, parseWorkbenchCommandResult } from "../../../lib/tenvyr-api/guards.ts";
import type {
  WorkbenchExecutionProjectionV1,
  ExecutionEventSummary,
  CapsuleSummaryV1,
} from "../../../lib/tenvyr-api/types.ts";
import { StatusBadge } from "../../../components/shared/StatusBadge.tsx";
import { LoadingSpinner } from "../../../components/shared/LoadingSpinner.tsx";
import { LoopTab } from "./LoopTab.tsx";
import { EvidenceTab } from "./EvidenceTab.tsx";
import { CapsuleTab } from "./CapsuleTab.tsx";
import { EfficiencyTab } from "./EfficiencyTab.tsx";
import { RunTimeline } from "./RunTimeline.tsx";

function finished(view: WorkbenchExecutionProjectionV1) {
  return ["COMPLETED", "FAILED", "CANCELLED"].includes(view.execution.status) &&
    (!view.coordination || ["ACCEPTED", "FAILED", "CANCELLED", "LIMIT_REACHED"].includes(view.coordination.run.phase));
}

export default function RunDetailPage() {
  const params = useParams();
  const executionId = String(params.executionId || "");
  return <RunDetail key={executionId} executionId={executionId} />;
}

function ToolPreview({ preview }: { preview: Record<string, unknown> }) {
  const { path, startLine, removed, added } = preview;
  const style: React.CSSProperties = {
    maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere",
    background: "var(--bg-app)", color: "var(--text-primary)", padding: 12, borderRadius: "var(--radius-md)",
  };
  const raw = <pre style={style}>{JSON.stringify(preview, null, 2)}</pre>;
  if (typeof path !== "string" || typeof startLine !== "number" ||
      typeof removed !== "string" || typeof added !== "string") return raw;

  const lines = (text: string, prefix: string) => text.split(/(?<=\n)/).filter(Boolean)
    .map(line => prefix + " " + line.replaceAll("\r", "\\r") + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"))
    .join("");
  return (
    <>
      <div><code>{path}</code> · From line {startLine}</div>
      <pre aria-label="Proposed changes" style={style}>
        <span style={{ color: "#fca5a5" }}>{lines(removed, "-")}</span>
        <span style={{ color: "#86efac" }}>{lines(added, "+")}</span>
      </pre>
      <details>
        <summary>Exact preview and file hashes</summary>
        {raw}
      </details>
    </>
  );
}

function RunDetail({ executionId }: { executionId: string }) {
  const router = useRouter();
  const [reload, setReload] = useState(0);
  const [disconnected, setDisconnected] = useState(false);
  const [timelineError, setTimelineError] = useState(false);
  const [events, setEvents] = useState<ExecutionEventSummary[]>([]);
  const [partial, setPartial] = useState(false);
  const [catchingUp, setCatchingUp] = useState(false);
  const [goal, setGoal] = useState("");
  const followUp = useRef<{ goal: string; key: string } | null>(null);
  const cancelKey = useRef<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [projection, setProjection] =
    useState<WorkbenchExecutionProjectionV1 | null>(null);
  const [capsule, setCapsule] = useState<CapsuleSummaryV1 | null>(null);
  const [activeTab, setActiveTab] = useState<
    "loop" | "evidence" | "capsule" | "efficiency"
  >("loop");
  const [acting, setActing] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    type: "success" | "error" | "info";
    message: string;
  } | null>(null);

  const refresh = () => setReload((version) => version + 1);
  const history = useRef<ExecutionEventSummary[]>([]);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let delay = 3000;
    let wasRunning = false;
    const poll = async () => {
      try {
        const view = await tenvyrApi.getWorkbenchExecution(executionId);
        if (stopped) return;
        setProjection(view);
        const terminal = finished(view);
        const justFinished = wasRunning && terminal;
        wasRunning = !terminal;
        if (terminal) setCancelling(false);
        setLoading(false);
        setRefreshing(false);
        setDisconnected(false);
        const page = await tenvyrApi.readTimeline(executionId, history.current).catch(() => null);
        if (stopped) return;
        setTimelineError(!page);
        if (page) {
          history.current = page.events;
          setEvents(page.events);
          setCatchingUp(page.more);
          if (page.truncated || page.gap) setPartial(true);
        }
        // A cancelled execution can precede the host's turn/completed.
        const interrupt = view.execution.status === "CANCELLED" &&
          view.codexSessions?.some(({ state }) => state === "RUNNING" || state === "SUBMITTING");
        if (page && !page.more && !page.gap && terminal && !justFinished && !interrupt) return;
        delay = page ? 3000 : Math.min(delay * 2, 30_000);
        timer = setTimeout(poll, page && (page.more || page.gap || justFinished) ? 250 : delay);
      } catch {
        if (stopped) return;
        setDisconnected(true);
        setLoading(false);
        setRefreshing(false);
        timer = setTimeout(poll, delay);
        delay = Math.min(delay * 2, 30_000);
      }
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [executionId, reload]);

  const loadCapsuleData = async () => {
    try {
      const res = await tenvyrApi.getCapsule(executionId);
      setCapsule(res?.capsule ?? null);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setNotice({
        type: "error",
        message: message || "Failed to load execution capsule",
      });
    }
  };

  const handleTabChange = (
    tab: "loop" | "evidence" | "capsule" | "efficiency",
  ) => {
    setActiveTab(tab);
    if (tab === "capsule" && !capsule) {
      loadCapsuleData();
    }
  };

  const handleTool = async (proposalId: string, hash: string, approve: boolean) => {
    setActing(proposalId);
    try {
      await tenvyrApi.decideTool(proposalId, hash, approve);
      setNotice({ type: "success", message: approve ? "Tool approved. Waiting for execution." : "Tool denied." });
    } catch {
      setNotice({ type: "error", message: "Decision unconfirmed. Check the refreshed request before retrying." });
    } finally {
      refresh();
      setActing(null);
    }
  };

  const handleApproveWait = async (approve: boolean) => {
    if (!projection?.coordination) return;

    setActing(approve ? "approve" : "deny");
    setNotice(null);
    try {
      if (await tenvyrApi.decideCoordinatorWait(
        executionId, approve, (message) => window.confirm(message), projection.coordination.run,
      )) {
        setNotice({ type: "success", message: "Coordinator decision recorded." });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setNotice({
        type: "error",
        message: message || "Approval request failed",
      });
    } finally {
      refresh();
      setActing(null);
    }
  };

  const handleCancel = async () => {
    if (
      !window.confirm(
        "Cancel this execution? Tenvyr requests an interrupt for active Codex turns and stops worker processes if needed.",
      )
    ) {
      return;
    }
    setActing("cancel");
    setNotice(null);
    try {
      cancelKey.current ??= crypto.randomUUID();
      const res = await tenvyrApi.cancelWorkbenchExecution(executionId, cancelKey.current);
      const command = parseWorkbenchCommandResult<{ executionId: string }>(res.data);
      if (command.outcome !== "rejected" && command.action === "cancel-execution" &&
          command.idempotencyKey === cancelKey.current && command.result?.executionId === executionId) {
        setCancelling(true);
      } else {
        setNotice({
          type: "error",
          message: command.error?.message || "Failed to cancel execution",
        });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setNotice({ type: "error", message: message || "Cancel failed" });
    } finally {
      refresh();
      setActing(null);
    }
  };

  const handleReplay = async () => {
    setActing("replay");
    setNotice(null);
    try {
      const res = await tenvyrApi.replayWorkbenchExecution(executionId);
      const command = parseWorkbenchCommandResult<{ targetExecutionId: string }>(res.data);
      if (
        (command.outcome === "executed" || command.outcome === "duplicate") &&
        command.result?.targetExecutionId
      ) {
        setNotice({
          type: "success",
          message: "Replay created. Navigating to new execution…",
        });
        router.push(`/runs/${encodeURIComponent(command.result.targetExecutionId)}`);
      } else {
        setNotice({
          type: "error",
          message: command.error?.message || "Replay failed",
        });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setNotice({ type: "error", message: message || "Replay request failed" });
    } finally {
      setActing(null);
    }
  };

  if (loading && !projection) {
    return (
      <div className="page-container">
        <LoadingSpinner
          text={`Loading execution ${executionId.slice(0, 8)}…`}
        />
      </div>
    );
  }

  const execution = projection?.execution;
  const coordination = projection?.coordination;
  const run = coordination?.run;
  const iterations = coordination?.iterations ?? [];
  const attempts = projection?.attempts ?? [];
  const artifacts = projection?.artifacts ?? [];
  /** P3: bounded execution-level efficiency aggregate; empty defaults when
   *  the projection is unavailable (never invented data). */
  const efficiencyAggregate = projection?.efficiency ?? {
    attemptCount: 0,
    bundleAttempts: 0,
    bundlesReused: 0,
    bundlesBuilt: 0,
    projectedTotalBytes: 0,
    providerCacheEvidenceAttempts: 0,
    providerCacheHitAttempts: 0,
    runtimeDurationMs: null,
    truncated: false,
  };
  const isTerminal = projection && finished(projection);
  const isWaitingHuman = run?.phase === "WAITING_FOR_HUMAN";

  const sendFollowUp = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = goal.trim();
    if (text === "/new") return router.push("/runs/new");
    if (!isTerminal || !run?.config || !text || text.length > 4096 || acting || disconnected) return;
    setActing("continue");
    setNotice(null);
    if (followUp.current?.goal !== text) followUp.current = { goal: text, key: crypto.randomUUID() };
    const { key } = followUp.current;
    try {
      const res = await tenvyrApi.continueWorkbenchExecution(executionId, {
        config: run.config, followUpGoal: text, idempotencyKey: key,
      });
      const child = parseLaunchedExecution(res.data, key, executionId);
      router.push(`/runs/${encodeURIComponent(child)}`);
    } catch (error) {
      setNotice({ type: "error", message: error instanceof Error ? error.message : "Follow-up failed" });
      setActing(null);
    }
  };

  // Parse Goal Preview
  let goalText = execution?.goal?.preview || "";
  try {
    const parsed = JSON.parse(goalText);
    if (!run?.config && parsed && typeof parsed.goal === "string") {
      goalText = parsed.goal;
    }
  } catch {
    // raw string
  }

  return (
    <div className="page-container">
      {/* Top Navigation & Actions Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          flexWrap: "wrap",
          gap: "1rem",
        }}
      >
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.5rem",
              marginBottom: "0.25rem",
            }}
          >
            <Link
              href="/runs"
              style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}
            >
              Runs
            </Link>
            <span style={{ color: "var(--text-muted)" }}>/</span>
            <span
              style={{
                fontFamily: "var(--font-mono)",
                fontWeight: 700,
                fontSize: "1.1rem",
              }}
            >
              {executionId.slice(0, 8)}
            </span>
            <StatusBadge status={execution?.status ?? "UNKNOWN"} />
            {run?.phase && <StatusBadge status={run.phase} />}
          </div>
          <p
            style={{
              color: "var(--text-primary)",
              fontSize: "1.05rem",
              fontWeight: 600,
              maxWidth: "700px",
            }}
          >
            {goalText}{execution?.goal?.truncated && "… (truncated)"}
          </p>
          {projection?.sourceExecutionId && (
            <p>Source <Link href={`/runs/${encodeURIComponent(projection.sourceExecutionId)}`}>
              {projection.sourceExecutionId}
            </Link> → Destination <code>{executionId}</code></p>
          )}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" }}>
          <Link className="btn btn-secondary btn-sm" href="/runs/new">/new · New run</Link>
          <button
            type="button"
            onClick={() => {
              setRefreshing(true);
              refresh();
            }}
            className="btn btn-secondary btn-sm"
            disabled={refreshing}
          >
            <RefreshCw
              size={14}
              style={{
                animation: refreshing ? "spin 1s linear infinite" : "none",
              }}
            />
            <span>Refresh</span>
          </button>

          {projection && !isTerminal && (
            <button
              type="button"
              onClick={handleCancel}
              disabled={acting !== null || disconnected || cancelling}
              className="btn btn-danger btn-sm"
            >
              <StopCircle size={14} />
              <span>{cancelling ? "Awaiting cancellation…" : "Cancel Execution"}</span>
            </button>
          )}

          {isTerminal && (
            <button
              type="button"
              onClick={handleReplay}
              disabled={acting !== null || disconnected}
              className="btn btn-primary btn-sm"
              title="Replay creates a NEW execution from initial configuration"
            >
              <RotateCcw size={14} />
              <span>
                {acting === "replay" ? "Replaying…" : "Replay as New Run"}
              </span>
            </button>
          )}

          {/* PP1 Slice C: continue this terminal run with another runtime —
              a NEW execution whose bounded HandoffBundle is the initial
              context (source runtime/model identity never rewritten). */}
          {isTerminal && run && (
            <Link
              href={`/runs/new?continueFrom=${encodeURIComponent(executionId)}`}
              className="btn btn-secondary btn-sm"
              title="Continue work from this run with a different runtime team"
            >
              <ArrowRightCircle size={14} />
              <span>Continue with another runtime</span>
            </Link>
          )}
        </div>
      </div>

      {disconnected && (
        <p role="alert" className="notice notice-warning">
          Cannot refresh this execution. Reconnecting automatically. Displayed state may be stale.
        </p>
      )}

      {!!projection?.quotaPaused?.length && (
        <p role="status" className="notice notice-warning">
          Run paused for quota on {projection.quotaPaused.join(", ")}. After the limit resets,
          refresh the account on <Link href="/runtimes#codex-accounts">Runtimes</Link> to resume eligible work.
        </p>
      )}

      {!!projection?.codexSessions?.length && (
        <section className="card" aria-label="Codex sessions">
          <h2 className="card-title">Codex sessions</h2>
          {projection.codexSessions.map((session, index) => (
            <p key={index}>
              {session.role} · {session.workerWrite ? "Worktree write" : "Read-only"} · {session.state} · Reference expires{" "}
              <time dateTime={session.expiresAt}>{new Date(session.expiresAt).toLocaleString()}</time>
            </p>
          ))}
          {projection.codexSessions.some((session) => session.reviewRequired) && (
            <p className="notice notice-warning" role="alert">
              Review required. Inspect the uncertain turn in Codex before starting
              a fresh run. Tenvyr will never replay it automatically.
            </p>
          )}
        </section>
      )}

      {notice && (
        <div role="status" className={`notice notice-${notice.type}`}>
          {notice.type === "success" ? (
            <CheckCircle2 size={16} />
          ) : notice.type === "error" ? (
            <XCircle size={16} />
          ) : (
            <AlertTriangle size={16} />
          )}
          <div>{notice.message}</div>
        </div>
      )}

      {run && (
        <form className="card" onSubmit={sendFollowUp}>
          <div className="card-header">
            <label className="card-title" htmlFor="follow-up">Follow up with this team</label>
            <button type="submit" className="btn btn-primary btn-sm"
              disabled={!isTerminal || !run.config || !goal.trim() || acting !== null || disconnected}>
              {acting === "continue" ? "Sending…" : goal.trim() === "/new" ? "New run" : "Send follow-up"}
            </button>
          </div>
          <textarea id="follow-up" rows={2} className="form-textarea" maxLength={4096} style={{ width: "100%" }}
            value={goal} onChange={(event) => setGoal(event.target.value)}
            disabled={!isTerminal || !run.config || acting !== null || disconnected}
            placeholder={!isTerminal ? "Wait for this run to finish before sending another goal."
              : run.config ? "What should the team do next?" : "Choose another runtime team to continue."} />
          {isTerminal && run.config && (
            <small>
              Source <code>{executionId}</code> · A new run inherits the team, limits and preserved work.
              Provider sessions stay separate. Type /new to start independently.
            </small>
          )}
        </form>
      )}

      {projection?.pendingTools?.map((item) => (
        <section key={item.proposalId} className="notice notice-warning"
          style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 10, overflowWrap: "anywhere" }}>
          <h2>Review {item.tool}</h2>
          <div>{item.actor} · {item.role} · Lease <code>{item.workspaceExecutionId}</code></div>
          <div>
            Expires {new Date(item.expiresAt).toLocaleString()} · Budget limits {item.budget
              ? Object.entries(item.budget).map(([unit, amount]) => `${amount.toLocaleString()} ${unit.replaceAll("_", " ")}`).join(" · ")
              : "unreported"}
          </div>
          <ToolPreview preview={item.preview} />
          <div>Action hash <code>{item.actionHash}</code></div>
          <div style={{ display: "flex", gap: 8 }}>
            {[false, true].map((approve) => (
              <button key={String(approve)} className={approve ? "btn btn-primary" : "btn btn-secondary"}
                disabled={acting !== null || disconnected || isTerminal || Date.parse(item.expiresAt) <= Date.now()}
                onClick={() => handleTool(item.proposalId, item.actionHash, approve)}>
                {approve ? "Approve once" : "Deny"}
              </button>
            ))}
          </div>
        </section>
      ))}

      {/* Human Approval Required Attention Panel */}
      {isWaitingHuman && (
        <div
          className="notice notice-warning"
          style={{
            flexDirection: "column",
            gap: "0.75rem",
            padding: "1.25rem",
            borderWidth: "2px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "0.6rem" }}>
            <UserCheck size={24} color="var(--accent-amber)" />
            <div>
              <h2
                style={{
                  fontSize: "1.05rem",
                  color: "var(--accent-amber)",
                  fontWeight: 700,
                }}
              >
                Coordinator decision required · Iteration {run.currentIterationNumber}
              </h2>
              <p
                style={{
                  fontSize: "0.85rem",
                  color: "var(--text-primary)",
                  marginTop: "0.15rem",
                }}
              >
                This decision only controls the supervised loop. Tool and policy approvals are separate.
              </p>
            </div>
          </div>

          {run?.waitReason && (
            <div
              style={{
                backgroundColor: "rgba(0, 0, 0, 0.3)",
                padding: "0.75rem 1rem",
                borderRadius: "var(--radius-md)",
                fontSize: "0.85rem",
                fontFamily: "var(--font-mono)",
                color: "var(--text-primary)",
              }}
            >
              <strong>Reason:</strong> {run.waitReason}
            </div>
          )}

          <div
            style={{ display: "flex", gap: "0.75rem", marginTop: "0.25rem" }}
          >
            <button
              type="button"
              onClick={() => handleApproveWait(true)}
              disabled={acting !== null || disconnected || cancelling || !run.waitReason}
              className="btn btn-success"
              style={{ padding: "0.5rem 1.5rem" }}
            >
              <CheckCircle2 size={16} />
              <span>Approve & Continue</span>
            </button>
            <button
              type="button"
              onClick={() => handleApproveWait(false)}
              disabled={acting !== null || disconnected || cancelling || !run.waitReason}
              className="btn btn-danger"
              style={{ padding: "0.5rem 1.5rem" }}
            >
              <XCircle size={16} />
              <span>Deny & Halt</span>
            </button>
          </div>
        </div>
      )}

      {/* Loop Overview Meta Row */}
      {run && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
            gap: "0.75rem",
          }}
        >
          <div
            style={{
              backgroundColor: "var(--bg-surface)",
              padding: "0.75rem 1rem",
              borderRadius: "var(--radius-md)",
              border: "1px solid var(--border-color)",
            }}
          >
            <div
              style={{
                fontSize: "0.7rem",
                color: "var(--text-muted)",
                textTransform: "uppercase",
              }}
            >
              Iteration Progress
            </div>
            <div
              style={{
                fontSize: "1.1rem",
                fontWeight: 700,
                marginTop: "0.2rem",
              }}
            >
              {run.currentIterationNumber} / {run.maxIterations}
            </div>
          </div>

          <div
            style={{
              backgroundColor: "var(--bg-surface)",
              padding: "0.75rem 1rem",
              borderRadius: "var(--radius-md)",
              border: "1px solid var(--border-color)",
            }}
          >
            <div
              style={{
                fontSize: "0.7rem",
                color: "var(--text-muted)",
                textTransform: "uppercase",
              }}
            >
              Cumulative Workers
            </div>
            <div
              style={{
                fontSize: "1.1rem",
                fontWeight: 700,
                marginTop: "0.2rem",
              }}
            >
              {run.cumulativeWorkers} / {run.maxTotalWorkers}
            </div>
          </div>

          <div
            style={{
              backgroundColor: "var(--bg-surface)",
              padding: "0.75rem 1rem",
              borderRadius: "var(--radius-md)",
              border: "1px solid var(--border-color)",
            }}
          >
            <div
              style={{
                fontSize: "0.7rem",
                color: "var(--text-muted)",
                textTransform: "uppercase",
              }}
            >
              Remaining Deadline
            </div>
            <div
              style={{
                fontSize: "1.1rem",
                fontWeight: 700,
                marginTop: "0.2rem",
              }}
            >
              {Math.max(0, Math.floor(run.remainingDeadlineMs / 1000))}s
            </div>
          </div>

          {run.workspace && (
            <div
              style={{
                backgroundColor: "var(--bg-surface)",
                padding: "0.75rem 1rem",
                borderRadius: "var(--radius-md)",
                border: "1px solid var(--border-color)",
              }}
            >
              <div
                style={{
                  fontSize: "0.7rem",
                  color: "var(--text-muted)",
                  textTransform: "uppercase",
                }}
              >
                {run.executionWorkspace ? "Execution Workspace" : "Workspace"}
              </div>
              <div
                style={{
                  fontSize: "0.85rem",
                  fontWeight: 600,
                  marginTop: "0.2rem",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={run.workspace.path}
              >
                {run.workspace.branch ? `${run.workspace.branch} · ` : ""}
                {run.workspace.headSha
                  ? `@ ${run.workspace.headSha.slice(0, 7)}`
                  : run.workspace.path}
              </div>
              {/* PP1: the run's Tenvyr-owned execution workspace (mode /
                  path / base / lifecycle state) — where every runtime
                  child actually executed. */}
              {run.executionWorkspace && (
                <div
                  style={{
                    marginTop: "0.4rem",
                    fontSize: "0.72rem",
                    color: "var(--text-muted)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.15rem",
                  }}
                >
                  <div>
                    <span style={{ textTransform: "uppercase" }}>Mode:</span>{" "}
                    <code>
                      {run.executionWorkspace.mode === "git-worktree"
                        ? "Git worktree"
                        : "Shared working tree"}
                    </code>
                  </div>
                  <div
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={run.executionWorkspace.path}
                  >
                    <span style={{ textTransform: "uppercase" }}>Path:</span>{" "}
                    {run.executionWorkspace.path}
                  </div>
                  <div>
                    <span style={{ textTransform: "uppercase" }}>Base:</span>{" "}
                    <code>
                      {run.executionWorkspace.baseBranch ?? "HEAD"} @{" "}
                      {run.executionWorkspace.baseHeadSha?.slice(0, 7) ??
                        "—"}
                    </code>
                  </div>
                  <div>
                    <span style={{ textTransform: "uppercase" }}>State:</span>{" "}
                    {run.executionWorkspace.state}
                    {run.executionWorkspace.hasUncommittedWork === true
                      ? " · uncommitted work preserved"
                      : ""}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {projection && <RunTimeline view={projection} events={events}
        partial={partial} catchingUp={catchingUp} unavailable={timelineError} />}

      {/* Tabs */}
      <div
        style={{
          borderBottom: "1px solid var(--border-color)",
          display: "flex",
          flexWrap: "wrap",
          gap: "1.5rem",
        }}
      >
        <button
          type="button"
          onClick={() => handleTabChange("loop")}
          style={{
            background: "none",
            border: "none",
            borderBottom:
              activeTab === "loop"
                ? "2px solid var(--accent-blue)"
                : "2px solid transparent",
            padding: "0.6rem 0",
            color:
              activeTab === "loop"
                ? "var(--text-primary)"
                : "var(--text-secondary)",
            fontWeight: 600,
            fontSize: "0.9rem",
            cursor: "pointer",
          }}
        >
          Supervised Loop ({iterations.length} Iterations)
        </button>

        <button
          type="button"
          onClick={() => handleTabChange("evidence")}
          style={{
            background: "none",
            border: "none",
            borderBottom:
              activeTab === "evidence"
                ? "2px solid var(--accent-blue)"
                : "2px solid transparent",
            padding: "0.6rem 0",
            color:
              activeTab === "evidence"
                ? "var(--text-primary)"
                : "var(--text-secondary)",
            fontWeight: 600,
            fontSize: "0.9rem",
            cursor: "pointer",
          }}
        >
          Evidence & Attempts ({attempts.length})
        </button>

        <button
          type="button"
          onClick={() => handleTabChange("efficiency")}
          style={{
            background: "none",
            border: "none",
            borderBottom:
              activeTab === "efficiency"
                ? "2px solid var(--accent-blue)"
                : "2px solid transparent",
            padding: "0.6rem 0",
            color:
              activeTab === "efficiency"
                ? "var(--text-primary)"
                : "var(--text-secondary)",
            fontWeight: 600,
            fontSize: "0.9rem",
            cursor: "pointer",
          }}
        >
          Efficiency
        </button>

        <button
          type="button"
          onClick={() => handleTabChange("capsule")}
          style={{
            background: "none",
            border: "none",
            borderBottom:
              activeTab === "capsule"
                ? "2px solid var(--accent-blue)"
                : "2px solid transparent",
            padding: "0.6rem 0",
            color:
              activeTab === "capsule"
                ? "var(--text-primary)"
                : "var(--text-secondary)",
            fontWeight: 600,
            fontSize: "0.9rem",
            cursor: "pointer",
          }}
        >
          Execution Capsule
        </button>
      </div>

      {/* TAB 1: Supervised Loop View */}
      {activeTab === "loop" && <LoopTab iterations={iterations} />}

      {/* TAB 2: Evidence & Attempts */}
      {activeTab === "evidence" && (
        <EvidenceTab
          acceptanceEvidence={run?.acceptanceEvidence}
          attempts={attempts}
          artifacts={artifacts}
        />
      )}

      {/* TAB 3: Execution Capsule */}
      {activeTab === "capsule" && <CapsuleTab capsule={capsule} />}

      {/* TAB 4: Efficiency (Invocation Efficiency / Context Projection
          baseline). Only shows data Tenvyr actually possesses: bundle
          identity/reuse, bounded projection metrics, truthful session
          mode, and usage exactly as the runtime reported it. Never raw
          prompts or fabricated numbers. */}
      {activeTab === "efficiency" && (
        <EfficiencyTab
          efficiencyAggregate={efficiencyAggregate}
          attempts={attempts}
        />
      )}
    </div>
  );
}
