package io.tenvyr.control.runtime;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.control.authority.*;
import io.tenvyr.control.engine.*;
import io.tenvyr.platform.*;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.util.*;

/** The worker presents a dispatch grant. Only persisted state selects a role and a checkout. */
public final class HarnessTools {
    private static final String AGENT = "tenvyr-harness";
    private static final Set<String> FIELDS = Set.of("schemaVersion","executionId","invocationId","callId","tool","arguments");
    private final Db db;
    private final AgentTransportConfig transport;
    private final PolicyService policy;
    private final WorkspaceExecutionService leases;
    private final WorkspaceToolSchema schema;
    private final Path allowedRoot;
    private final String launcher;

    public HarnessTools(Db db, AgentTransportConfig transport, PolicyService policy,
                        WorkspaceExecutionService leases, Map<String,String> env) {
        this.db = db;
        this.transport = transport;
        this.policy = policy;
        this.leases = leases;
        String key = env.get("TENVYR_HARNESS_GRANT_SECRET");
        var profile = transport.httpForAgent(AGENT);
        if (key == null || key.isBlank() || key.length() < 32 || profile == null || profile.bearer() == null
                || key.equals(profile.bearer()) || key.equals(profile.secret())
                || !profile.submitUrl().matches("http://127[.]0[.]0[.]1:[0-9]+/v1/runs"))
            throw new IllegalArgumentException("Workspace harness requires a separate grant key and authenticated loopback worker");
        schema = new WorkspaceToolSchema(env.getOrDefault("TENVYR_HARNESS_WORKSPACE_TOOLS", ""));
        String root = env.getOrDefault("TENVYR_HARNESS_WORKSPACE_ROOT", "");
        if (!Path.of(root).isAbsolute() || Path.of(root).getParent() == null || !WorkspaceService.resolveWorkspacePath(root).equals(root))
            throw new IllegalArgumentException("Set TENVYR_HARNESS_WORKSPACE_ROOT to a canonical project directory");
        allowedRoot = Path.of(root);
        Path binary = Path.of(env.getOrDefault("EXECUTOR_HOST_LAUNCHER","backend/executor-host/native/tenvyr-process-launcher"))
            .toAbsolutePath().normalize();
        if (!Files.isRegularFile(binary) || !Files.isExecutable(binary))
            throw new IllegalArgumentException("Build the executor launcher before enabling workspace tools");
        launcher = binary.toString();
    }

    public Http.Response handle(Http.Request request) throws IOException {
        String auth = request.header("Authorization");
        if (!request.exchange().getRemoteAddress().getAddress().isLoopbackAddress()
                || auth == null || !auth.matches("Bearer v1=[a-f0-9]{64}")
                || request.exchange().getRequestHeaders().get("Authorization").size() != 1) return refused(401);
        byte[] raw = request.rawBody();
        if (raw.length > 24576) return refused(413);
        JsonNode call;
        try {
            call = Json.MAPPER.reader().with(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY).readTree(raw);
        } catch (IOException invalid) { return refused(400); }
        if (call == null || !call.isObject() || call.size() != FIELDS.size() || !FIELDS.containsAll(Json.keys(call))
                || !call.path("schemaVersion").isIntegralNumber() || !call.path("schemaVersion").asText().equals("1")
                || !matches(call,"callId","[A-Za-z0-9_.:-]{1,128}") || !matches(call,"tool","[a-z_]{1,64}")
                || !matches(call,"executionId","[a-f0-9-]{36}") || !matches(call,"invocationId","[a-f0-9-]{36}:[1-9][0-9]{0,8}")
                || !call.path("arguments").isObject()) return refused(400);
        String grant = auth.substring(7);
        try {
            // Commit the claim before launching anything. A duplicate cannot own this second step.
            ObjectNode claim = db.transaction(tx -> claim(tx, call, grant));
            if (claim == null) return refused(403);
            if (!claim.path("owner").asBoolean()) return replay(claim);
            return db.transaction(tx -> run(tx, call, grant, claim));
        } catch (Db.Failure | AuthorityError error) { return refused(503); }
    }

    private static boolean matches(JsonNode call,String key,String pattern) {
        return call.path(key).isTextual() && call.get(key).textValue().matches(pattern);
    }

    private static Http.Response refused(int status) {
        return Http.error(status,"HARNESS_TOOL_DENIED","Workspace tool request unavailable");
    }

    private static Http.Response replay(ObjectNode row) {
        return switch (row.path("status").asText()) {
            case "COMPLETED" -> Http.json(200,row.get("result"));
            case "CLAIMED" -> Http.json(202,Json.object("status","pending"));
            case "DENIED" -> refused(403);
            case "FAILED" -> refused(422);
            default -> refused(409);
        };
    }

    private ObjectNode active(Db tx, JsonNode call, String grant, boolean claiming) {
        tx.execute("SET LOCAL lock_timeout = '2s'");
        ObjectNode row = tx.one("""
            SELECT a.id AS attempt,a."executorSnapshot" AS executor,o.invocation,r.workspace,to_jsonb(w) AS lease
            FROM step_attempts a JOIN dispatch_outbox o ON o."stepAttemptId"=a.id
            JOIN executions e ON e.id=a."executionId"
            JOIN step_executions s ON s.id=a."logicalStepId" AND s."executionId"=e.id
            JOIN coordination_runs r ON r."executionId"=e.id
            JOIN coordination_iterations i ON i.id=r."activeIterationId" AND i."coordinationRunId"=r.id
            JOIN workspace_executions w ON w."ownerRunId"=r.id
            WHERE a."invocationId"=? AND e.id::text=? AND e.status='RUNNING' AND s.status='RUNNING'
              AND a.status IN ('CREATED','DISPATCHED','RUNNING') AND o.status IN ('LEASED','DISPATCHED')
              AND (a."deadlineAt" IS NULL OR a."deadlineAt">clock_timestamp())
              AND (e."authorityDeadlineAt" IS NULL OR e."authorityDeadlineAt">clock_timestamp())
              AND r."loopDeadlineAt">clock_timestamp() AND r.phase='WORKING' AND w.state='IN_USE'
              AND i."workerManifest" @> jsonb_build_array(jsonb_build_object('logicalStepId',s.id::text))
              AND r.config->'allowedWorkers' @> '[{"kind":"agent","name":"tenvyr-harness"}]'::jsonb
              AND r.config->'allowedExecutors' @> '["agent:tenvyr-harness"]'::jsonb
              AND s.agent='tenvyr-harness' AND o.invocation->'input'=a."inputSnapshot"
            """ + (claiming ? " FOR UPDATE OF a" : " FOR SHARE OF w"),call.get("invocationId"),call.get("executionId"));
        if (row == null || !transport.descriptor(AGENT).equals(row.get("executor"))) return null;
        JsonNode inv = row.get("invocation"), lease = row.get("lease");
        // Git creates a whole-repository worktree even when the selected source is a subdirectory.
        if ("git-worktree".equals(Json.text(lease,"mode"))
                && !lease.path("sourcePath").equals(row.at("/workspace/repoRoot"))) return null;
        String expected = transport.harnessGrant(inv);
        if (expected == null || !MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8),grant.getBytes(StandardCharsets.UTF_8))
                || !inv.path("executionId").equals(call.get("executionId")) || !inv.path("invocationId").equals(call.get("invocationId"))
                || !inv.at("/metadata/tenvyr/executionWorkspace").equals(WorkspaceExecutionService.identity(lease))
                || !Path.of(lease.path("sourcePath").asText()).normalize().startsWith(allowedRoot)) return null;
        return row;
    }

    private ObjectNode claim(Db tx, JsonNode call, String grant) {
        ObjectNode row = active(tx,call,grant,true);
        if (row == null) return null;
        JsonNode inv = row.get("invocation"), lease = row.get("lease");
        String tool = call.get("tool").textValue();
        boolean enabled = schema.valid(tool,call.get("arguments"));
        JsonNode snapshot = policy.isConfigured() ? policy.loadSnapshot(tx.connection()) : null;
        String policyHash = Json.hash(Json.array(snapshot == null ? null : snapshot.get("hash"),schema.tools(),allowedRoot.toString()));
        String hash = Json.hash(Json.array(call,"worker",row.get("executor"),WorkspaceExecutionService.identity(lease),
            policyHash,Json.hash(inv.get("input"))));
        ObjectNode existing = tx.one("""
            SELECT * FROM harness_tool_calls WHERE "stepAttemptId"=? AND "callId"=?
            """,row.get("attempt"),call.get("callId"));
        if (existing != null) {
            if (!hash.equals(Json.text(existing,"actionHash"))) return Json.object("status","CONFLICT");
            return enabled ? existing : null;
        }
        if (tx.exists("SELECT 1 FROM harness_tool_calls WHERE \"stepAttemptId\"=? OFFSET 6",row.get("attempt"))) return null;
        String id = UUID.randomUUID().toString();
        String effect = enabled ? "ALLOW" : "DENY";
        if (enabled && snapshot != null) {
            var proposal = PolicyDomain.executorAction(id,inv,Json.text(row.get("executor"),"executorId"),hash);
            effect = policy.evaluate(proposal,tx.connection()).path("effect").asText();
        }
        boolean allowed = "ALLOW".equals(effect);
        return tx.one("""
            INSERT INTO harness_tool_calls(id,"stepAttemptId","callId",tool,"schemaVersion","actionHash",role,
              "workspaceExecutionId","policyHash",decision,status) VALUES(?,?,?,?,1,?,'worker',?,?,?,?)
            RETURNING id,status,(status='CLAIMED') AS owner
            """,id,row.get("attempt"),call.get("callId"),tool,hash,lease.get("id"),policyHash,effect,allowed ? "CLAIMED" : "DENIED");
    }

    private Http.Response run(Db tx, JsonNode call, String grant, ObjectNode claim) {
        ObjectNode row = active(tx,call,grant,false);
        JsonNode result = null;
        if (row != null && !ExecutionService.writerBusy(tx,call.path("executionId").asText(),Json.text(row,"attempt"))) {
            try {
                leases.verifyLease(row.get("workspace"),row.get("lease"));
                if (active(tx,call,grant,false) != null) {
                    ObjectNode data = WorkspaceRead.execute(launcher,row.get("lease"),row.get("workspace"),call);
                    if (active(tx,call,grant,false) != null) result = data.put("artifactId",Json.text(claim,"id"));
                }
            } catch (RuntimeFailure | IllegalArgumentException refused) {
                // Never copy raw arguments, filenames or child diagnostics into errors.
            }
        }
        ObjectNode saved = tx.one("""
            UPDATE harness_tool_calls SET status=?,result=?,"updatedAt"=clock_timestamp()
            WHERE id=? AND status='CLAIMED' RETURNING status,result
            """,result == null ? "FAILED" : "COMPLETED",result,claim.get("id"));
        return saved == null ? refused(409) : replay(saved);
    }
}
