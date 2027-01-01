package io.tenvyr.control;

import io.tenvyr.platform.*;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.Map;

/** Observe a real disposable schema through the same HTTP routes as the operator. */
public final class MonitoringCheck {
    private static final HttpClient CLIENT = HttpClient.newHttpClient();
    private static void check(boolean ok,String label) { if (!ok) throw new AssertionError(label); }
    private static String get(Http http,String path) throws Exception {
        var url = URI.create("http://127.0.0.1:"+http.port()+path);
        var response = CLIENT.send(HttpRequest.newBuilder(url).timeout(Duration.ofSeconds(8)).build(),
                HttpResponse.BodyHandlers.ofString());
        check(response.statusCode()==200,"GET "+path+" returned "+response.statusCode());
        check(!response.body().contains("private-"),"no task content, local endpoints or operator secrets");
        if (path.equals("/metrics"))
            check(response.headers().firstValue("Content-Type").orElse("").startsWith("text/plain"),"Prometheus content type");
        return response.body();
    }

    public static void main(String[] args) throws Exception {
        try (var fixture = new IntegrationDatabase(); var worker = new Http(0)) {
            Db db = fixture.db;
            Migrator.migrate(db);
            worker.route("GET","/health/ready",r -> Http.json(200,Json.object("status","ok","extra","private-agent")));
            worker.start();
            var env=Map.of("LOCAL_EXECUTOR_HOST_URL","http://127.0.0.1:"+worker.port()+"/v1/runs");
            try (var runtime = new ControlPlaneRuntime(db,env,null); var http = new Http(0)) {
                runtime.registerLegacyRoutes(http);
                runtime.startAfterMigrations();
                http.start();
                var sample=Json.parse(get(http,"/workbench/monitoring"));
                check(sample.path("alerts").isArray() && sample.get("alerts").isEmpty(),"healthy fresh installation");
                check(sample.path("executor").asText().equals("ready") && sample.path("database").asText().equals("ready"),
                        "configured executor and ledger ready");
                check(sample.path("hours").size()==24 && sample.at("/metrics/completed").asInt(-1)==0,"empty history");
                String scrape=get(http,"/metrics");
                for (String line : scrape.lines().filter(s -> s.startsWith("# TYPE ")).toList()) {
                    String name=line.split(" ")[2];
                    check(scrape.contains("# HELP "+name+" "),"Prometheus metadata for "+name);
                }
                check(scrape.contains("tenvyr_database_ready 1\n") && scrape.contains("tenvyr_executor_ready 1\n")
                        && scrape.contains("tenvyr_alert{reason=\"dispatch_lag\"} 0\n"),"healthy gauges");
            }
            // Keep the engine stopped while sampling overdue work so the recovery loop cannot drain it.
            db.execute("""
                INSERT INTO executions ("pipelineId",input,status,"endTime")
                SELECT uuid_generate_v4(),'{"secret":"private-goal"}',s,now()-age
                FROM (VALUES ('COMPLETED',interval '23 hours 10 minutes'),('COMPLETED',interval '25 hours'),
                  ('CANCELLED',interval '30 minutes'),('FAILED',interval '5 minutes'),('FAILED',interval '15 minutes'),
                  ('FAILED',interval '35 minutes'),('FAILED',interval '-1 hour'),('RUNNING',NULL),('PENDING',NULL)) t(s,age)
                """);
            db.execute("""
                WITH plan AS (
                    INSERT INTO execution_plan_revisions ("executionId","revisionNumber",plan)
                    SELECT id,1,'{}' FROM executions WHERE status='RUNNING' RETURNING id,"executionId"
                ), steps AS (
                    INSERT INTO step_executions ("executionId","stepId",agent)
                    SELECT id,i::text,'fixture' FROM executions,generate_series(1,5) i WHERE status='RUNNING'
                    RETURNING id,"stepId","executionId"
                ), a AS (
                    INSERT INTO step_attempts ("executionId","logicalStepId","planRevisionId","attemptNumber",
                        "invocationId","frozenSpecHash","executorSnapshot","deadlineAt")
                    SELECT s."executionId",s.id,p.id,1,'private-'||s."stepId",'test','{}',
                        CASE WHEN s."stepId"='5' THEN now()-interval '5 minutes' END
                    FROM steps s JOIN plan p USING ("executionId")
                    RETURNING id, "invocationId"
                )
                INSERT INTO dispatch_outbox ("stepAttemptId",invocation,status,"nextDispatchAt","leaseExpiresAt")
                SELECT id,'{}', CASE WHEN "invocationId" IN ('private-3','private-4') THEN 'LEASED' ELSE 'PENDING' END,
                    now()+CASE WHEN "invocationId"='private-2' THEN interval '1 hour' ELSE interval '-5 minutes' END,
                    now()+CASE WHEN "invocationId"='private-4' THEN interval '-20 seconds' ELSE interval '1 hour' END
                FROM a
                """);
            try (var runtime=new ControlPlaneRuntime(db,Map.of(),null); var http=new Http(0)) {
                runtime.registerLegacyRoutes(http);
                http.start();
                var sample=Json.parse(get(http,"/workbench/monitoring"));
                var m=sample.path("metrics");
                check(m.path("completed").asInt()==1 && m.path("failed").asInt()==3 && m.path("cancelled").asInt()==1
                    && m.path("running").asInt()==1 && m.path("pending").asInt()==1,"rolling range, active and terminal counts");
                check(sample.at("/hours/0/completed").asInt()==1 && sample.at("/hours/23/failed").asInt()==3,"oldest to newest");
                check(m.path("dispatchDue").asInt()==2 && m.path("oldestDueSeconds").asLong()>=300
                    && m.path("overdueAttempts").asInt()==1,"only eligible dispatches, separate expired attempts");
                check(sample.path("executor").asText().equals("not-configured"),"profiles without a bridge are supported");
                String scrape=get(http,"/metrics");
                check(!scrape.contains("tenvyr_executor_ready ") && scrape.contains("tenvyr_dispatch_due 2\n"),
                    "unknown executor does not imply zero");
                for (String code : new String[]{"recovery_stale","dispatch_lag","attempt_overdue","failure_spike"}) {
                    check(sample.path("alerts").toString().contains("\""+code+"\"")
                        && scrape.contains("tenvyr_alert{reason=\""+code+"\"} 1\n"),"matching alert "+code);
                }
            }
            db.execute("UPDATE dispatch_outbox SET status='COMPLETED'");
            db.execute("UPDATE step_attempts SET status='FAILED'");
            db.execute("UPDATE step_executions SET status='RETRYING',error='CODEX_QUOTA_PAUSED:private-account' WHERE \"stepId\"='2'");
            db.execute("UPDATE executions SET \"endTime\"=now()-interval '2 hours' WHERE status='FAILED'");
            worker.close();
            try (var runtime=new ControlPlaneRuntime(db,env,null); var http=new Http(0)) {
                runtime.registerLegacyRoutes(http);
                http.start();
                var sample=Json.parse(get(http,"/workbench/monitoring"));
                check(sample.path("executor").asText().equals("unavailable")
                        && sample.at("/metrics/quotaPaused").asInt()==1,"offline executor, quota pauses counted");
                check(sample.path("alerts").equals(Json.array("executor_unavailable","recovery_stale","quota_paused")),
                        "completed leases and past failures clear without dropping current alerts");
            }
            db.execute("DELETE FROM migrations");
            try (var runtime=new ControlPlaneRuntime(db,Map.of("LOCAL_EXECUTOR_HOST_URL","https://private-example.invalid/v1/runs"),null);
                 var http=new Http(0)) {
                runtime.registerLegacyRoutes(http);
                http.start();
                var sample=Json.parse(get(http,"/workbench/monitoring"));
                check(sample.path("database").asText().equals("migrations-required") && sample.path("metrics").isNull(),
                        "missing ledger is not zero work");
                check(sample.path("executor").asText().equals("unsupported"),"never probe nonlocal URLs");
                String scrape=get(http,"/metrics");
                check(scrape.contains("tenvyr_database_ready 0\n") && !scrape.contains("tenvyr_dispatch_due ")
                        && !scrape.contains("reason=\"dispatch_lag\""),
                        "omit unknown counts");
            }
        }
        System.out.println("MonitoringCheck PASS: PostgreSQL, executor readiness, redaction, time windows, alerts and scrape");
    }
}
