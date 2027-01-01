---
title: Workbench monitoring and alerts
status: current
audience:
  - operator
  - developer
last_verified: 2027-01-01
sources:
  - backend/control-plane/src/main/java/io/tenvyr/control/OperationalMonitor.java
  - backend/control-plane/src/main/java/io/tenvyr/control/engine/RuntimeRecoveryService.java
  - frontend/src/app/monitoring/page.tsx
  - monitoring/prometheus.yml
  - monitoring/alerts.yml
---

# Workbench monitoring and alerts

Choose **Monitoring** in the web or Linux desktop Workbench. On the
development stack open [System health](http://127.0.0.1:4000/monitoring).
The single-owner Java deployment also serves these read-only endpoints.

```sh
curl -fsS http://127.0.0.1:3000/api/workbench/monitoring
curl -fsS http://127.0.0.1:3001/metrics
```

The self-hosted core profile supplies the gateway and control plane.
The Next.js dashboard requires the frontend. Desktop uses paired IPC
instead of the normal web gateway. Keep all ports private. The control
plane exposes privileged operations on the same listener as the scrape.
Do not forward port 3001 to a public network.

## Read the dashboard

- The gateway indicator checks the gateway itself. The Monitoring badge
  counts current alerts across the Workbench. The page refreshes every
  15 seconds and on focus. **Refresh** requests a new reading. Overlapping
  reads are skipped. The server reuses a sample for up to five seconds.
  An invalid response, timeout or failed fetch clears previous readings.
- The control plane checks PostgreSQL and the migration ledger. If the
  check or aggregate fails, task counts are unknown. Recovery age measures
  time since the last completed sweep on this process. Individual tasks
  may still require review.
- A configured Java bridge using HTTP on 127.0.0.1 or localhost with
  an explicit port and `/v1/runs` gets a direct loopback `GET /health/ready`
  check. Other URLs are unprobed. An unconfigured bridge is optional.
  No login, model request, tool execution, remote provider check or
  proof of Kafka delivery is part of the sample.
- Hourly bars show a rolling 24-hour window by execution end time, oldest
  first. Select a bar for exact counts. Cancelled executions are separate.
  Current workload counts running and pending executions, human waits,
  eligible dispatches, overdue attempts and quota-paused steps. These
  categories overlap. Future retries and unexpired leases are excluded
  from the dispatch backlog. Recoverable expired leases count from expiry.
- Current figures come from a read-only repeatable-read transaction with
  a two-second statement timeout. The outcomes aggregate can scan execution
  history. Measure its cost on the target dataset before increasing poll
  frequency. Scrapes use a fixed set of gauges with no per-run, account,
  workspace or prompt labels.

## Respond to alerts

| Reason | Trigger | Operator response |
| --- | --- | --- |
| `database_unavailable` | Connection, migration ledger or aggregate failed | Check `/health`, PostgreSQL logs, locks and migration version. Follow the [recovery runbooks](self-hosted-runbooks.md) before modifying data. |
| `executor_unavailable` | Configured loopback worker did not return a ready response | Check the executor process and its `/health/ready` response. Restart the owned service if needed. |
| `recovery_stale` | No completed sweep yet or age at least 120 seconds | Inspect control plane logs and PostgreSQL lock waits. Check worker activity before restarting. |
| `dispatch_lag` | Oldest eligible dispatch at least 120 seconds overdue | Review Runs, worker availability and transport errors. Avoid resubmitting a live run. |
| `attempt_overdue` | At least one active attempt past its deadline | Check attempts and recovery. Look for retained worker processes. |
| `failure_spike` | At least three failures and at least 20% failures among completed plus failed executions in the last hour | Inspect failed runs, recent releases and runtime authorization. |
| `quota_paused` | A ready or retrying step is paused for Codex quota in a running execution | Open Runtimes, wait for the reset and refresh the affected account. |

These are operational signals. They do not approve, retry, cancel or
otherwise change any run.

## Optional Prometheus collection

The dashboard works without Prometheus. For history and alert evaluation,
run Prometheus on the same private host. Adjust the target in a private
copy if the control plane uses a custom port. Use a dedicated, persistent
data directory. From the repository root, validate the sample configuration
and run the rule tests before starting a new local collector.

```sh
curl -fsS http://127.0.0.1:3001/metrics | promtool check metrics
promtool check config monitoring/prometheus.yml
promtool test rules monitoring/alerts.test.yml
prometheus --config.file=monitoring/prometheus.yml \
  --web.listen-address=127.0.0.1:9095 \
  --storage.tsdb.path="$HOME/.local/share/tenvyr-prometheus"
```

The [sample job](../../monitoring/prometheus.yml) scrapes every 15 seconds.
Check `up{job="tenvyr"}` and `tenvyr_alert == 1`. The
[rules](../../monitoring/alerts.yml) fire after 30 seconds of failed
scrapes or one minute of a sustained operator alert. A missing series is
unknown. Database failure omits workload and dependent alert series.
An unprobed executor omits its readiness and alert series. A successful
scrape alone does not prove database health. Configure your own Alertmanager
and receiver for external delivery. Tenvyr sends no external notifications.
