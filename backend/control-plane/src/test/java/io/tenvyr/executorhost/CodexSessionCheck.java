package io.tenvyr.executorhost;

import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.Db;
import io.tenvyr.platform.Json;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;

/** Replay the native worker dispatch after shutdown, before the disposable schema is dropped. */
public final class CodexSessionCheck {
    private static void check(boolean ok, String label) {
        if (!ok) throw new AssertionError(label);
    }

    private static void refused(Runnable action, String reason) {
        try { action.run(); }
        catch (CodexSession.Refused e) {
            check(e.getMessage().contains(reason), e.getMessage());
            return;
        }
        throw new AssertionError("Expected refusal: " + reason);
    }

    public static void run(Db db) {
        var row = db.one("""
            SELECT a.id, o.invocation FROM dispatch_outbox o
            JOIN step_attempts a ON a.id=o."stepAttemptId"
            JOIN step_executions s ON s.id=a."logicalStepId" WHERE s."stepId"='native-work'
            """);
        var invocation = row.get("invocation");
        var ref = invocation.path("connection");
        var lease = HostConfig.workspace(invocation).workspaceExecutionId();
        db.execute("UPDATE workspace_executions SET state='IN_USE' WHERE id=?", lease);
        db.execute("UPDATE step_attempts SET status='RUNNING', efficiency='{\"session\":{}}' WHERE id=?", row.get("id"));
        db.execute("""
            UPDATE coordination_runs r SET "activeIterationId"=i.id FROM coordination_iterations i
            WHERE i."coordinationRunId"=r.id AND r."executionId"=?
            """, invocation.get("executionId"));
        db.transaction(lock -> {
            var before = lock.connection().setSavepoint();
            var member = HostConfig.workspace(invocation);
            lock.execute("UPDATE executions SET status='RUNNING' WHERE id=?", invocation.get("executionId"));
            lock.execute("UPDATE coordination_runs SET phase='WORKING', \"loopDeadlineAt\"=now()+interval '1 minute' WHERE \"executionId\"=?", invocation.get("executionId"));
            lock.execute("UPDATE step_attempts SET \"deadlineAt\"=now()+interval '1 minute' WHERE id=?",row.get("id"));
            check(Main.lockWorkspace(lock,member,invocation),"generic CLI takes the dispatch path lock");
            check(!db.transaction(other -> other.exists("SELECT 1 WHERE pg_try_advisory_xact_lock(hashtextextended(?::text,2))",member.path())),
                    "executor excludes another lease on the same path");
            lock.execute("UPDATE step_attempts SET status='CANCELLED' WHERE id=?",row.get("id"));
            check(!Main.lockWorkspace(lock,member,invocation),"a cancelled queued invocation cannot launch");
            lock.connection().rollback(before);
            return null;
        });
        check(db.transaction(tx -> CodexSession.open(db,tx,invocation)) == null, "no persistence without consent");
        var consent = Json.object("owner","local-operator","workspaceExecutionId",lease,
                "targets",Json.object(ref.path("connectionId").asText(),ref),"entries",Json.object(),
                "expiresAt",Instant.now().plusSeconds(300).toString());
        String update = "UPDATE coordination_runs SET \"codexSessions\"=? WHERE \"executionId\"=?";
        db.execute(update,consent,invocation.get("executionId"));
        var account = Json.object("type","chatgpt","email","fixture@example.invalid");
        db.transaction(lock -> {
            var session = CodexSession.open(db,lock,invocation);
            check(!session.resuming(), "first use");
            refused(() -> db.transaction(other -> CodexSession.open(db,other,invocation)), "Another invocation");
            session.identify(account);
            session.submitting("thread-1","fixture-model");
            session.accepted("turn-1");
            return null;
        });
        db.transaction(lock -> {
            var session = CodexSession.open(db,lock,invocation);
            check("RUNNING".equals(session.state()) && session.sameInvocation()
                    && "thread-1".equals(session.threadId()) && "turn-1".equals(session.turnId()), "durable checkpoint");
            refused(() -> session.identify(Json.object("type","chatgpt","email","other@example.invalid")), "account");
            session.identify(account);
            session.review();
            return null;
        });
        db.transaction(lock -> {
            var session = CodexSession.open(db,lock,invocation);
            check("REVIEW_REQUIRED".equals(session.state()), "review survives reopen");
            var usage = session.terminal("READY",Json.object("totalTokens",12));
            check(usage.path("totalTokens").asLong()==12, "fresh baseline");
            return null;
        });
        // The original native fixture has one worker. Assign its checkpoint to a previous invocation.
        var stored = db.one("SELECT \"codexSessions\" FROM coordination_runs WHERE \"executionId\"=?",
                invocation.get("executionId")).get("codexSessions");
        ObjectNode entry = (ObjectNode) stored.path("entries").elements().next();
        entry.put("invocationId", "previous");
        db.execute(update,stored,invocation.get("executionId"));
        Path cwd = Path.of(HostConfig.workspace(invocation).path());
        var sent = new ByteArrayOutputStream();
        String prefix = """
                {"id":1,"result":{}}
                {"id":5,"result":{"account":%s}}
                """.formatted(account);
        String read = """
                {"id":6,"result":{"thread":{"id":"thread-1","cwd":%s,"ephemeral":false,"turns":[{"id":"turn-1","status":"completed","items":[{"type":"agentMessage","text":"ok"}]}]}}}
                """.formatted(Json.quote(cwd.toString()));
        String resumed = prefix + read + """
                {"id":2,"result":{"thread":{"id":"thread-1","cwd":%1$s,"ephemeral":false,"turns":[{"id":"turn-1","status":"completed"}]},"cwd":%1$s,"model":"fixture-model","approvalPolicy":"on-request","approvalsReviewer":"user","sandbox":{"type":"readOnly","networkAccess":false}}}
                {"id":3,"result":{"turn":{"id":"turn-2"}}}
                {"method":"thread/tokenUsage/updated","params":{"threadId":"thread-1","turnId":"turn-2","tokenUsage":{"total":{"totalTokens":14}}}}
                {"method":"thread/tokenUsage/updated","params":{"threadId":"thread-1","turnId":"turn-2","tokenUsage":{"total":{"totalTokens":17}}}}
                {"method":"item/completed","params":{"threadId":"thread-1","turnId":"turn-2","item":{"type":"agentMessage","text":"ok"}}}
                {"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-2","status":"completed"}}}
                """.formatted(Json.quote(cwd.toString()));
        java.util.function.Function<String,Supervisor.Outcome> exchange = frames -> db.transaction(lock -> {
            sent.reset();
            var server = new CodexAppServer(new ByteArrayInputStream(frames.getBytes(StandardCharsets.UTF_8)),sent,8192);
            return server.run(invocation,null,cwd,CodexSession.open(db,lock,invocation));
        });
        var result = exchange.apply(resumed);
        check("succeeded".equals(result.kind()) && result.usage().path("totalTokens").asInt()==5,
                "resumed multi-call turn charges only the delta");
        check(sent.toString().contains("thread/resume") && !sent.toString().contains("thread/start"), "exact resume");
        check(db.exists("SELECT 1 FROM step_attempts WHERE id=? AND efficiency #>> '{session,mode}'='resumed'",row.get("id")), "resume mode");
        var recovered = exchange.apply(prefix + read.replace("turn-1","turn-2"));
        check("ok".equals(recovered.stdout()) && recovered.usage().path("totalTokens").asLong()==5
                && !sent.toString().contains("turn/start"), "redelivery recovers the completed answer without replay");
        check("rpc_failed".equals(exchange.apply(prefix + read).kind()) && !sent.toString().contains("turn/start"),
                "unexpected latest turn cannot be replayed");
        db.transaction(lock -> {
            var session = CodexSession.open(db,lock,invocation);
            check("REVIEW_REQUIRED".equals(session.state()), "foreign turn needs review");
            session.submitting(session.threadId(),session.model());
            return null;
        });
        check("rpc_failed".equals(exchange.apply(prefix).kind()) && !sent.toString().contains("turn/start"),
                "unconfirmed submission is never sent twice");
        var total = Json.object("totalTokens",12);
        check(CodexSession.delta(total,Json.object("totalTokens",1),true)==null, "counter reset");
        check(CodexSession.delta(null,total,true)==null && CodexSession.delta(total,null,true)==null, "missing evidence");
        db.execute(update,consent.put("expiresAt",Instant.EPOCH.toString()),invocation.get("executionId"));
        refused(() -> db.transaction(tx -> CodexSession.open(db,tx,invocation)), "expired");
    }
}
