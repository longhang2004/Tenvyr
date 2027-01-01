package io.tenvyr.control;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.control.engine.ExecutionService;
import io.tenvyr.platform.*;
import java.io.IOException;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import java.util.function.Supplier;

/** One process-local sample shared by the Workbench and Prometheus. No provider or workspace access. */
final class OperationalMonitor {
    private static final List<String> ALERTS = List.of("database_unavailable","executor_unavailable",
            "recovery_stale","dispatch_lag","attempt_overdue","failure_spike","quota_paused");
    private static final Map<String,String> GAUGES = Map.of(
            "running","executions_running","pending","executions_pending","waiting","runs_waiting_for_human",
            "dispatchDue","dispatch_due","oldestDueSeconds","oldest_dispatch_due_seconds",
            "overdueAttempts","attempts_overdue","quotaPaused","steps_quota_paused",
            "completed","executions_completed_24h","failed","executions_failed_24h","cancelled","executions_cancelled_24h");
    private final Db db;
    private final Supplier<Instant> lastSweep;
    private final String executor;
    private ObjectNode cached;
    private long sampled;

    OperationalMonitor(Db db, Map<String,String> env, Supplier<Instant> lastSweep) {
        this.db=db;
        this.lastSweep=lastSweep;
        executor=env.getOrDefault("LOCAL_EXECUTOR_HOST_URL",env.get("EXECUTOR_HOST_URL"));
    }

    void register(Http http) {
        http.route("GET","/workbench/monitoring",r -> Http.json(200,snapshot()));
        http.route("GET","/metrics",r -> new Http.Response(200,prometheus(snapshot()).getBytes(StandardCharsets.UTF_8),
                "text/plain; version=0.0.4; charset=utf-8",Map.of("Cache-Control","no-store")));
    }

    private synchronized ObjectNode snapshot() {
        if (cached!=null && System.nanoTime()-sampled<5_000_000_000L) return cached;
        sampled=System.nanoTime();
        Instant now=Instant.now();
        Instant sweep=lastSweep.get();
        var result=Json.object("sampledAt",Protocol.jsInstant(now),"executor",executorState(),
                "recoveryAgeSeconds",sweep==null ? null : Math.max(0,Duration.between(sweep,now).getSeconds()),
                "metrics",null,"hours",Json.array());
        try {
            db.transaction(tx -> {
                tx.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
                tx.execute("SET LOCAL statement_timeout = '2s'");
                var probe=ExecutionService.healthProbe(tx);
                result.set("database",probe.get("reasonCode"));
                if (probe.path("ready").asBoolean()) measure(tx,now,result);
                return null;
            });
        } catch (Db.Failure failure) {
            result.put("database",result.has("database") ? "query-failed" : "postgres-unreachable");
            result.putNull("metrics");
            result.set("hours",Json.array());
        }
        var alerts=result.putArray("alerts");
        for (String reason : ALERTS) if (active(result,reason)) alerts.add(reason);
        cached=result;
        return cached;
    }

    private static void measure(Db tx,Instant now,ObjectNode result) {
        // Match DispatchOutboxService.claim. A future retry or a live lease is not a backlog.
        var metrics=tx.one("""
            WITH due AS (
                SELECT CASE WHEN o.status='PENDING' THEN o."nextDispatchAt" ELSE o."leaseExpiresAt" END AS since
                FROM dispatch_outbox o JOIN step_attempts a ON a.id=o."stepAttemptId"
                JOIN executions e ON e.id=a."executionId"
                WHERE ((o.status='PENDING' AND o."nextDispatchAt"<=?) OR (o.status='LEASED' AND o."leaseExpiresAt"<=?))
                  AND a.status IN ('CREATED','DISPATCHED','RUNNING') AND e.status='RUNNING'
                  AND (a."deadlineAt" IS NULL OR a."deadlineAt">?)
            )
            SELECT count(*) AS "dispatchDue",
              coalesce(floor(extract(epoch FROM (?::timestamp-min(since))))::bigint,0) AS "oldestDueSeconds",
              (SELECT count(*) FROM step_attempts WHERE status IN ('CREATED','DISPATCHED','RUNNING')
                 AND "deadlineAt"<=?) AS "overdueAttempts",
              (SELECT count(*) FROM coordination_runs WHERE phase='WAITING_FOR_HUMAN') AS waiting,
              (SELECT count(*) FROM step_executions s JOIN executions e ON e.id=s."executionId"
                 WHERE e.status='RUNNING' AND s.status IN ('READY','RETRYING')
                 AND starts_with(s.error,'CODEX_QUOTA_PAUSED:')) AS "quotaPaused"
            FROM due
            """,now,now,now,now,now);
        var hours=result.putArray("hours");
        for (int i=0;i<24;i++) hours.add(Json.object("completed",0,"failed",0,"cancelled",0));
        for (String name : List.of("running","pending","completed","failed","cancelled")) metrics.put(name,0);
        // Aggregate in PostgreSQL, returning at most 24 hourly groups per terminal status.
        for (var row : tx.query("""
            SELECT lower(status) AS state, count(*) AS n,
              CASE WHEN status IN ('PENDING','RUNNING') THEN -1
                   ELSE 23-floor(extract(epoch FROM (?::timestamp-"endTime"))/3600)::int END AS bucket
            FROM executions
            WHERE status IN ('PENDING','RUNNING')
               OR (status IN ('COMPLETED','FAILED','CANCELLED') AND "endTime">? AND "endTime"<=?)
            GROUP BY state,bucket
            """,now,now.minusSeconds(86400),now)) {
            String name=row.get("state").asText();
            int bucket=row.get("bucket").asInt();
            long count=row.get("n").asLong();
            metrics.put(name,metrics.get(name).asLong()+count);
            if (bucket>=0) ((ObjectNode)hours.get(bucket)).put(name,count);
        }
        result.set("metrics",metrics);
    }

    private static boolean active(JsonNode sample,String reason) {
        var metrics=sample.path("metrics");
        var hour=sample.path("hours").path(23);
        long failures=hour.path("failed").asLong();
        return switch (reason) {
            case "database_unavailable" -> !"ready".equals(sample.path("database").asText());
            case "executor_unavailable" -> "unavailable".equals(sample.path("executor").asText());
            case "recovery_stale" -> !sample.hasNonNull("recoveryAgeSeconds") || sample.path("recoveryAgeSeconds").asLong()>=120;
            case "dispatch_lag" -> metrics.path("oldestDueSeconds").asLong()>=120;
            case "attempt_overdue" -> metrics.path("overdueAttempts").asLong()>0;
            case "failure_spike" -> failures>=3 && failures*5>=failures+hour.path("completed").asLong();
            case "quota_paused" -> metrics.path("quotaPaused").asLong()>0;
            default -> throw new IllegalArgumentException(reason);
        };
    }

    private String executorState() {
        if (executor==null || executor.isBlank()) return "not-configured";
        if (!executor.matches("http://(?:127\\.0\\.0\\.1|localhost):[1-9][0-9]{0,4}/v1/runs")) return "unsupported";
        int port=URI.create(executor).getPort();
        if (port>65535) return "unsupported";
        HttpURLConnection connection=null;
        try {
            URI url=URI.create("http://127.0.0.1:"+port+"/health/ready");
            connection=(HttpURLConnection)url.toURL().openConnection(Proxy.NO_PROXY);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(750);
            connection.setReadTimeout(1000);
            if (connection.getResponseCode()!=200) return "unavailable";
            try (var body=connection.getInputStream()) {
                byte[] bytes=body.readNBytes(1025);
                if (bytes.length<=1024 && "ok".equals(Json.parse(new String(bytes,StandardCharsets.UTF_8)).path("status").asText()))
                    return "ready";
            }
        } catch (IOException | RuntimeException ignored) {
            // Never expose a host, URL, response or exception to the renderer or scrape.
        } finally { if (connection!=null) connection.disconnect(); }
        return "unavailable";
    }

    private static String prometheus(JsonNode sample) {
        StringBuilder out=new StringBuilder();
        gauge(out,"database_ready","ready".equals(sample.get("database").asText()) ? 1 : 0);
        String executor=sample.get("executor").asText();
        if (Set.of("ready","unavailable").contains(executor)) gauge(out,"executor_ready","ready".equals(executor) ? 1 : 0);
        if (sample.hasNonNull("recoveryAgeSeconds")) gauge(out,"recovery_age_seconds",sample.get("recoveryAgeSeconds").asLong());
        if (sample.hasNonNull("metrics")) new TreeMap<>(GAUGES).forEach((key,name) ->
                gauge(out,name,sample.get("metrics").get(key).asLong()));
        out.append("# TYPE tenvyr_alert gauge\n");
        for (String reason : ALERTS) {
            if (!sample.hasNonNull("metrics") && !Set.of("database_unavailable","executor_unavailable","recovery_stale").contains(reason))
                continue;
            if (reason.equals("executor_unavailable") && !Set.of("ready","unavailable").contains(executor)) continue;
            out.append("tenvyr_alert{reason=\"").append(reason).append("\"} ").append(active(sample,reason) ? 1 : 0).append('\n');
        }
        return out.toString();
    }

    private static void gauge(StringBuilder out,String name,long value) {
        out.append("# TYPE tenvyr_").append(name).append(" gauge\ntenvyr_").append(name).append(' ').append(value).append('\n');
    }
}
