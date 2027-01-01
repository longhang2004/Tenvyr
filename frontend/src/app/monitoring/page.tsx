"use client";

import { useContext, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowUpRight, CheckCircle2, Database, HeartPulse, Layers, RefreshCw, Server } from "lucide-react";
import { MonitoringContext } from "../../components/app-shell/AppShell.tsx";
import type { MonitoringAlert, MonitoringHour, MonitoringSnapshot } from "../../lib/tenvyr-api/types.ts";

const alerts: Record<MonitoringAlert, [string, string, string?]> = {
  database_unavailable: ["Database check failed", "Check PostgreSQL connectivity, migrations and query timeouts."],
  executor_unavailable: ["Local executor unavailable", "Check the local host process and its readiness endpoint.", "/runtimes"],
  recovery_stale: ["Recovery loop delayed", "No completed sweep in two minutes. Check control plane logs and database locks."],
  dispatch_lag: ["Dispatch is delayed", "Work has been ready for at least two minutes. Check worker capacity and transport.", "/runs"],
  attempt_overdue: ["Attempt past deadline", "Review timed-out attempts and verify that recovery is running.", "/runs"],
  failure_spike: ["Failure rate elevated", "At least three failures and 20% of non-cancelled outcomes in the last hour. Inspect failed runs.", "/runs"],
  quota_paused: ["Codex quota paused", "Refresh the affected account after its quota resets.", "/runtimes"],
};
const outcomes = ["completed", "failed", "cancelled"] as const;
const total = (hour: MonitoringHour) => hour.completed + hour.failed + hour.cancelled;
const time = (timestamp: number) => new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const age = (seconds: number) => seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";

function History({ hours, sampledAt, metrics }: MonitoringSnapshot) {
  const [selected, setSelected] = useState(23);
  if (!metrics) return null;
  const max = Math.max(...hours.map(total));
  const start = Date.parse(sampledAt) - 86400000;
  const tick = (i: number) => time(start + i * 3600000);
  const label = (i: number) => tick(i) + " – " + tick(i + 1) + " · " +
    outcomes.map(key => hours[i][key] + " " + key).join(", ");

  return <section className="card monitor-history" aria-label="Execution history">
    <div className="monitor-heading"><h2>Execution outcomes</h2><span>Last 24 hours</span></div>
    <div className="monitor-totals">
      {outcomes.map(key => <div key={key}>
        <span><i className={"monitor-" + key} />{key}</span>
        <strong>{metrics[key].toLocaleString()}</strong>
      </div>)}
    </div>
    {max ? <>
      <div className="monitor-chart" role="group" aria-label="Hourly outcomes. Select an hour for details.">
        {hours.map((hour, i) =>
          <button type="button" key={i} aria-pressed={selected === i} aria-label={label(i)}
            onMouseEnter={() => setSelected(i)} onFocus={() => setSelected(i)} onClick={() => setSelected(i)}>
            {outcomes.map(key => <span key={key} className={"monitor-" + key}
              style={{ height: (100 * hour[key] / max) + "%" }} />)}
          </button>)}
      </div>
      <div className="monitor-axis">{[0, 6, 12, 18, 24].map(i => <span key={i}>{i === 24 ? "Now" : tick(i)}</span>)}</div>
      <p className="monitor-caption">{label(selected)}</p>
    </> : <p className="monitor-empty">No executions finished in the last 24 hours.</p>}
  </section>;
}

function Services({ executor, database, recoveryAgeSeconds, alerts: active }: MonitoringSnapshot) {
  const executorLabel = { ready: "Ready", unavailable: "Unavailable", unsupported: "Not probed", "not-configured": "Not configured" };
  const databaseLabel = { ready: "Ready", "postgres-unreachable": "Unreachable", "migrations-required": "Migration required", "query-failed": "Query failed" };
  const items = [
    { icon: Server, title: "Control plane", state: "Reachable", status: "ok" },
    { icon: Database, title: "PostgreSQL", state: databaseLabel[database], status: database === "ready" ? "ok" : "bad" },
    { icon: Layers, title: "Local executor", state: executorLabel[executor],
      status: executor === "ready" ? "ok" : executor === "unavailable" ? "bad" : "unknown" },
    { icon: HeartPulse, title: "Last recovery sweep", state: recoveryAgeSeconds === null ? "No reading" : age(recoveryAgeSeconds) + " ago",
      status: active.includes("recovery_stale") ? "bad" : "ok" },
  ];
  return <section className="card monitor-services">
    <h2>Services</h2>
    <dl>
      {items.map(({ title, state, status, icon: Icon }) => <div key={title}>
        <dt><Icon size={16} aria-hidden="true" />{title}</dt>
        <dd className={"monitor-" + status}>{state}</dd>
      </div>)}
    </dl>
    <p className="monitor-caption">Only a configured local executor is probed. No model requests are sent.</p>
  </section>;
}

export default function MonitoringPage() {
  const { sample, refresh, refreshing } = useContext(MonitoringContext);
  const m = sample?.metrics;
  return <div className="page-container monitor">
    <header className="monitor-heading">
      <div>
        <h1>System health</h1>
        <p>Updates every 15 seconds{sample && " · Last sample " + new Date(sample.sampledAt).toLocaleTimeString()}</p>
      </div>
      <button type="button" className="btn btn-secondary btn-sm" onClick={refresh} disabled={refreshing}>
        <RefreshCw size={14} aria-hidden="true" />{refreshing ? "Refreshing…" : "Refresh"}
      </button>
    </header>
    {sample === undefined ? <p role="status">Checking services…</p> : sample === null ?
      <div role="alert" className="notice notice-error">
        <strong>Monitoring unavailable</strong> Check the gateway and control plane. Current readings are unknown.
      </div> : <>
      <section aria-live="polite" className={sample.alerts.length ? "monitor-alerts" : "monitor-clear"}>
        {sample.alerts.length === 0 ? <><CheckCircle2 size={17} aria-hidden="true" />No active alerts</> :
          sample.alerts.map(code => {
            const [title, detail, href] = alerts[code];
            return <div className="monitor-alert" key={code}>
              <AlertTriangle size={17} aria-hidden="true" />
              <div><strong>{title}</strong><p>{detail}</p></div>
              {href && <Link href={href}>{href === "/runs" ? "View runs" : "Runtimes"} <ArrowUpRight size={14} aria-hidden="true" /></Link>}
            </div>;
          })}
      </section>
      <div className="monitor-grid">
        {m ? <History {...sample} /> :
          <section className="card"><h2>Execution outcomes unavailable</h2><p className="monitor-caption">Waiting for database readings.</p></section>}
        <Services {...sample} />
      </div>
      {m && <section className="card">
        <div className="monitor-heading"><h2>Current workload</h2><Link href="/runs">View all runs <ArrowUpRight size={14} aria-hidden="true" /></Link></div>
        <dl className="monitor-work">
          {[
            ["Running", m.running], ["Pending", m.pending], ["Human waits", m.waiting], ["Dispatch due", m.dispatchDue],
            ["Oldest due", m.dispatchDue ? age(m.oldestDueSeconds) : "—"], ["Past deadline", m.overdueAttempts], ["Quota pauses", m.quotaPaused],
          ].map(([title, value]) => <div key={title}><dt>{title}</dt><dd>{value}</dd></div>)}
        </dl>
      </section>}
    </>}
  </div>;
}
