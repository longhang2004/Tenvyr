package io.tenvyr.executorhost;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.Db;
import io.tenvyr.platform.Json;
import io.tenvyr.platform.CodexAccount;
import java.io.IOException;
import java.time.Instant;
import java.util.Map;
import java.nio.file.*;

/** One writer holds the transaction advisory lock. Each checkpoint commits independently of that lock. */
final class CodexSession {
    static final class Refused extends RuntimeException {
        Refused(String message) { super(message); }
    }

    private final Db db;
    private final String executionId, invocationId, key;
    private final Instant expiry;
    private final ObjectNode entry;

    private CodexSession(Db db, String executionId, String invocationId, String key, Instant expiry, ObjectNode entry) {
        this.db = db;
        this.executionId = executionId;
        this.invocationId = invocationId;
        this.key = key;
        this.expiry = expiry;
        this.entry = entry;
    }

    // Check both sides of Git's registration before trusting the saved execution path.
    static boolean linkedWorktree(Path source, Path tree) {
        try {
            Path marker = tree.resolve(".git");
            String link = gitPointer(marker);
            if (!link.startsWith("gitdir: ")) return false;
            Path admin = tree.resolve(link.substring(8)).toRealPath();
            Path common = source.resolve(".git");
            return common.resolve("worktrees").equals(admin.getParent())
                    && admin.resolve(gitPointer(admin.resolve("commondir"))).toRealPath().equals(common)
                    && admin.resolve(gitPointer(admin.resolve("gitdir"))).toRealPath().equals(marker);
        } catch (IOException | InvalidPathException e) { return false; }
    }

    private static String gitPointer(Path file) throws IOException {
        if (!Files.isRegularFile(file,LinkOption.NOFOLLOW_LINKS) || Files.size(file)>8192) throw new IOException();
        return Files.readString(file).stripTrailing();
    }

    static CodexSession open(Db db, Db lock, JsonNode invocation) {
        return open(db,lock,invocation,Map.of());
    }

    static CodexSession open(Db db, Db lock, JsonNode invocation, Map<String,String> env) {
        String lease = HostConfig.workspace(invocation).workspaceExecutionId();
        String execution = Json.text(invocation, "executionId"), invocationId = Json.text(invocation, "invocationId");
        // Keep a preserved worktree from being released while an interrupted process is draining.
        if (!lock.exists("SELECT 1 WHERE pg_try_advisory_xact_lock_shared(hashtextextended(?::text,0))", lease))
            throw new Refused("Workspace release is in progress");
        ObjectNode run = lock.one("""
            SELECT r."codexSessions", w.mode, w."sourcePath", w."executionPath", CASE
              WHEN i."plannerStepId" = s."stepId" THEN 'planner'
              WHEN i."verifierStepId" = s."stepId" THEN 'verifier'
              WHEN i."workerManifest" @> jsonb_build_array(jsonb_build_object('logicalStepId',s.id::text)) THEN 'worker'
            END AS role
            FROM step_attempts a JOIN dispatch_outbox o ON o."stepAttemptId"=a.id
            JOIN step_executions s ON s.id=a."logicalStepId"
            JOIN coordination_runs r ON r."executionId"=a."executionId"
            JOIN workspace_executions w ON w."ownerRunId"=r.id
            JOIN coordination_iterations i ON i.id=r."activeIterationId"
            WHERE a."executionId"=? AND a."invocationId"=? AND o.invocation=?::jsonb
              AND a.status IN ('CREATED','DISPATCHED','RUNNING') AND w.id=? AND w.state='IN_USE'
            """, execution, invocationId, invocation, lease);
        if (run == null) throw new Refused("Codex dispatch does not match an active workspace attempt");
        if (!run.hasNonNull("codexSessions")) return null;
        JsonNode consent = run.get("codexSessions"), ref = invocation.path("connection");
        String role = Json.text(run,"role"), connection = Json.text(ref,"connectionId");
        JsonNode target = consent.path("targets").path(connection);
        Instant expires = Instant.parse(Json.text(consent,"expiresAt"));
        if (!Instant.now().isBefore(expires) || consent.path("expired").asBoolean())
            throw new Refused("Codex session consent has expired");
        if (role == null || !"local-operator".equals(Json.text(consent,"owner"))
                || !lease.equals(Json.text(consent,"workspaceExecutionId"))
                || !ref.path("revisionNumber").equals(target.path("revisionNumber"))
                || !ref.path("configHash").equals(target.path("configHash"))
                || !lock.exists("""
                    SELECT 1 FROM runtime_connections WHERE "connectionId"=?
                      AND "currentRevisionNumber"=? AND "statusState"<>'REVOKED'
                    """, connection, ref.get("revisionNumber")))
            throw new Refused("Codex session scope has changed");
        boolean write = "worker".equals(role) && consent.hasNonNull("writeConnectionId");
        if (write && (!connection.equals(consent.get("writeConnectionId").textValue())
                || !"git-worktree".equals(run.path("mode").textValue())
                || !CodexAccount.permitsWorkerWrite(env,run.path("sourcePath").textValue())
                || !linkedWorktree(Path.of(run.path("sourcePath").asText()),Path.of(run.path("executionPath").asText()))))
            throw new Refused("Codex worker write permission or worktree identity changed");
        String key = Json.hash(Json.array("local-operator", lease, role, ref, invocation.get("requestedModelId")));
        if (!lock.exists("SELECT 1 WHERE pg_try_advisory_xact_lock(hashtextextended(?::text,1))", key))
            throw new Refused("Another invocation is using this Codex session");
        // Re-read under the writer lock. Never use a snapshot taken before a prior writer committed.
        ObjectNode row = lock.one("""
            SELECT "codexSessions"->'entries'->(?::text) AS entry FROM coordination_runs
            WHERE "executionId"=? AND "codexSessions"->'entries' IS NOT NULL
            """, key, execution);
        if (row == null) throw new Refused("Codex session consent is unavailable");
        ObjectNode entry = row.hasNonNull("entry") ? Json.requireObject(row.get("entry"),"session")
                : Json.object("role",role,"state","NEW");
        if (row.hasNonNull("entry") && entry.path("workerWrite").asBoolean()!=write)
            throw new Refused("Codex thread permission changed");
        if (write) entry.put("workerWrite",true);
        return new CodexSession(db, execution, invocationId, key, expires, entry);
    }

    static boolean cancelled(Db db, JsonNode invocation) {
        return db.transaction(tx -> {
            tx.execute("SET LOCAL statement_timeout = '1500ms'");
            return !tx.exists("""
                SELECT 1 FROM step_attempts WHERE "executionId"=? AND "invocationId"=?
                  AND status IN ('CREATED','DISPATCHED','RUNNING')
                """, invocation.get("executionId"), invocation.get("invocationId"));
        });
    }

    boolean writable() { return entry.path("workerWrite").asBoolean(); }
    long expiresAtMs() { return expiry.toEpochMilli(); }
    String threadId() { return Json.text(entry,"threadId"); }
    String turnId() { return Json.text(entry,"turnId"); }
    String model() { return Json.text(entry,"model"); }
    String state() { return Json.text(entry,"state"); }
    boolean sameInvocation() { return invocationId.equals(Json.text(entry,"invocationId")); }
    boolean resuming() { return threadId() != null; }

    void identify(JsonNode account) {
        String identity = CodexAccount.identity(account);
        if (identity == null)
            throw new Refused("Persistent Codex sessions require an identifiable ChatGPT login");
        if (resuming() && !identity.equals(Json.text(entry,"identity")))
            throw new Refused("Codex account or local user changed. Review the session before starting a new run");
        entry.put("identity", identity);
    }

    void submitting(String thread, String model) {
        boolean resumed = resuming();
        if (!Instant.now().isBefore(expiry)) throw new Refused("Codex session consent has expired");
        entry.put("threadId",thread).put("model",model).put("invocationId",invocationId);
        entry.remove("turnId");
        db.transaction(tx -> {
            if (tx.execute("""
                  UPDATE step_attempts SET efficiency=jsonb_set(efficiency,'{session,mode}',to_jsonb(?::text))
                  WHERE "executionId"=? AND "invocationId"=? AND status IN ('CREATED','DISPATCHED','RUNNING')
                  """, resumed ? "resumed" : "fresh", executionId, invocationId) != 1)
                throw new Refused("Codex attempt is no longer active");
            save(tx, "SUBMITTING");
            return null;
        });
    }

    void accepted(String turn) {
        entry.put("turnId",turn);
        save(db,"RUNNING");
    }

    void review() {
        if (!"NEW".equals(state()) && !"REVIEW_REQUIRED".equals(state())) save(db,"REVIEW_REQUIRED");
    }

    JsonNode terminal(String state, JsonNode totals) {
        if ("READY".equals(state()) && sameInvocation()) return entry.get("usage");
        JsonNode usage = delta(entry.get("totals"), totals, entry.has("totals"));
        if (usage == null) entry.remove("usage");
        else entry.set("usage", usage);
        entry.set("totals", totals == null ? Json.value(null) : totals);
        save(db, state);
        return usage;
    }

    // Missing evidence on a previous turn is different from the known zero baseline of a new thread.
    static JsonNode delta(JsonNode previous, JsonNode totals, boolean hasPriorTurn) {
        if (totals == null || !totals.isObject()) return null;
        if (!hasPriorTurn) return totals;
        if (previous == null || !previous.isObject()) return null;
        ObjectNode delta = Json.object();
        for (String field : Json.keys(totals)) {
            if (!previous.hasNonNull(field)) continue;
            long diff = totals.path(field).longValue() - previous.path(field).longValue();
            if (diff < 0) return null;
            delta.put(field, diff);
        }
        return delta.isEmpty() ? null : delta;
    }

    private void save(Db target, String state) {
        entry.put("state",state);
        int count = target.execute("""
            UPDATE coordination_runs
            SET "codexSessions"=jsonb_set("codexSessions",ARRAY['entries',?::text],?::jsonb)
            WHERE "executionId"=? AND "codexSessions"->'entries' IS NOT NULL
              AND ("codexSessions"->>'expiresAt')::timestamptz > now()
            """, key, entry, executionId);
        if (count != 1) throw new Refused("Codex session expired or could not be checkpointed");
    }
}
