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
import java.time.*;

/** The worker presents a dispatch grant. Only persisted state selects a role and a checkout. */
public final class HarnessTools {
    private static final String AGENT = "tenvyr-harness";
    private static final Set<String> FIELDS = Set.of("schemaVersion","executionId","invocationId","callId","tool","arguments");
    private final Db db;
    private final HarnessTurns turns;
    private final HarnessMemory memory;
    private final HarnessMcp mcp;
    private final AgentTransportConfig transport;
    private final AuthorityServices authority;
    private final PolicyService policy;
    private final WorkspaceExecutionService leases;
    private final WorkspaceToolSchema schema;
    private final Path allowedRoot;
    private final String launcher;

    public HarnessTools(Db db, AgentTransportConfig transport, AuthorityServices authority,
                        WorkspaceExecutionService leases, Map<String,String> env) {
        this.db = db;
        this.authority = authority;
        turns = new HarnessTurns(authority.budget,env);
        this.transport = transport;
        this.policy = authority.policy;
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
        mcp=Arrays.asList(env.getOrDefault("TENVYR_HARNESS_WORKSPACE_TOOLS","").split(",")).contains("mcp_lookup")
            ? new HarnessMcp(launcher,env) : null;
        memory = env.containsKey("TENVYR_HARNESS_MEMORY_ACCOUNT")
            ? new HarnessMemory(allowedRoot,env,profile.bearer(),profile.secret(),tx -> Json.hash(Json.array(
                transport.descriptor(AGENT), policyHash(tx,"")))) : null;
    }

    public void register(Http http) {
        http.route("POST","/internal/harness/tools",this::handle);
        if (memory != null) http.route("POST","/internal/harness/memory",r -> memory.handle(db,r));
    }

    private String policyHash(Db tx,String budget) {
        JsonNode snapshot = policy.isConfigured() ? policy.loadSnapshot(tx.connection()) : null;
        return Json.hash(Json.array(snapshot == null ? null : snapshot.get("hash"),schema.tools(),
            allowedRoot.toString(),turns.limits,turns.micros,budget,mcp==null?null:mcp.identity));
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
            if (Set.of("turn_start","turn_finish","turn_check").contains(Json.text(call,"tool"))) {
                ObjectNode reply=db.transaction(tx->{
                    ObjectNode row=active(tx,call,grant,true);
                    if (row==null) return null;
                    ObjectNode result = turns.handle(tx,call,row);
                    if (memory!=null && result!=null && "turn_start".equals(Json.text(call,"tool"))) {
                        JsonNode summary = memory.recall(tx,row,call.get("arguments"),leases);
                        if (summary!=null) {
                            if (active(tx,call,grant,false)==null) throw new RuntimeFailure("LEASE_NOT_AVAILABLE","Lease expired");
                            result.set("untrustedProjectMemory",summary);
                        }
                    }
                    return result;
                });
                return reply==null?refused(403):Http.json(200,reply);
            }
            // Commit the claim before launching anything. A duplicate cannot own this second step.
            ObjectNode claim = db.transaction(tx -> claim(tx, call, grant));
            if (claim == null) return refused(403);
            if (!claim.path("owner").asBoolean()) return replay(claim);
            return db.transaction(tx -> run(tx, call, grant, claim));
        } catch (RuntimeFailure denied) { return refused(403); }
        catch (Db.Failure | AuthorityError error) { return refused(503); }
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
            case "WAITING", "CLAIMED" -> Http.json(202,Json.object("status","pending"));
            case "DENIED" -> refused(403);
            case "FAILED" -> refused(422);
            default -> refused(409);
        };
    }

    private ObjectNode active(Db tx, JsonNode call, String grant, boolean claiming) {
        tx.execute("SET LOCAL lock_timeout = '2s'");
        ObjectNode row = tx.one("""
            SELECT a.id AS attempt,a."executorSnapshot" AS executor,o.invocation,r.workspace,r.config,r.id AS run,to_jsonb(w) AS lease,
                least(r."loopDeadlineAt",a."deadlineAt",e."authorityDeadlineAt",clock_timestamp()+interval '90 seconds') AS due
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
            """ + (claiming ? " FOR UPDATE OF a" : "mcp_lookup".equals(Json.text(call,"tool")) ? "" : " FOR SHARE OF e,a,w"),call.get("invocationId"),call.get("executionId"));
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
        String policyHash = policyHash(tx,row.at("/config/budgetAccountId").asText(""));
        String hash = Json.hash(Json.array(call,"worker","local-operator",row.get("executor"),WorkspaceExecutionService.identity(lease),
            policyHash,Json.hash(inv.get("input"))));
        ObjectNode existing = tx.one("""
            SELECT * FROM harness_tool_calls WHERE "stepAttemptId"=? AND "callId"=?
            """,row.get("attempt"),call.get("callId"));
        String id = existing==null ? UUID.randomUUID().toString() : Json.text(existing,"id");
        var proposal = PolicyDomain.executorAction(id,inv,Json.text(row.get("executor"),"executorId"),hash,tool);
        if (existing != null) {
            if (!hash.equals(Json.text(existing,"actionHash"))) return Json.object("status","CONFLICT");
            if (!enabled) return null;
            if ("delegate".equals(tool) && "CLAIMED".equals(Json.text(existing,"status")))
                return childResult(tx,existing);
            if ("COMPLETED".equals(Json.text(existing,"status"))) leases.verifyLease(row.get("workspace"),lease);
            if (!"WAITING".equals(Json.text(existing,"status"))) return existing;
            ObjectNode approval = tx.one("""
                SELECT status,"proposalHash","expiresAt">clock_timestamp() AS live FROM approval_requests
                WHERE "proposalId"=? AND "actionType"='executor_action' FOR UPDATE
                """,id);
            if (approval==null || !approval.path("live").asBoolean()
                    || !approval.path("proposalHash").equals(proposal.get("hash"))) return null;
            if ("PENDING".equals(Json.text(approval,"status"))) return existing;
            if (!"APPROVED".equals(Json.text(approval,"status"))) return null;
            String lookupRef="harness:"+Json.text(row,"attempt")+":lookup:"+id;
            if (("delegate".equals(tool) && !RuntimeCoordinationService.reserveSummaryWorker(tx,row))
                    || ("mcp_lookup".equals(tool) && !turns.reserveLookup(tx,row,lookupRef))) {
                return tx.one("""
                    UPDATE harness_tool_calls SET status='DENIED',result=NULL,"updatedAt"=clock_timestamp()
                    WHERE id=? AND status='WAITING' RETURNING status
                    """,id);
            }
            if ("delegate".equals(tool)) return delegate(tx,call,row,id);
            return tx.one("""
                UPDATE harness_tool_calls SET status='CLAIMED',result=NULL,"updatedAt"=clock_timestamp()
                WHERE id=? AND status='WAITING' RETURNING id,status,true AS owner,?::text AS "lookupRef"
                """,id,"mcp_lookup".equals(tool) ? lookupRef : null);
        }
        if (tx.exists("SELECT 1 FROM harness_tool_calls WHERE \"stepAttemptId\"=? OFFSET 6",row.get("attempt"))) return null;
        String effect = enabled ? "ALLOW" : "DENY";
        if (enabled && policy.isConfigured()) effect = policy.evaluate(proposal,tx.connection()).path("effect").asText();
        boolean patch = "apply_patch".equals(tool);
        boolean protectedTool = "mcp_lookup".equals(tool) || patch || "check_patch".equals(tool) || "delegate".equals(tool);
        if (protectedTool && !"DENY".equals(effect)) effect = "REQUIRE_APPROVAL";
        ObjectNode preview = null;
        if ("REQUIRE_APPROVAL".equals(effect)) {
            preview = Json.object("argumentHash",Json.hash(call.get("arguments")));
            if (call.path("arguments").has("path")) preview.set("path",call.at("/arguments/path"));
            if ("mcp_lookup".equals(tool)) preview.put("serverIdentity",mcp.identity).set("query",call.at("/arguments/query"));
            if ("check_patch".equals(tool)) preview.put("profile","trailing-whitespace");
            if ("delegate".equals(tool)) preview.set("summary",call.at("/arguments/summary"));
            if (patch) {
                try {
                    if (!"git-worktree".equals(Json.text(lease,"mode"))
                            || ExecutionService.writerBusy(tx,Json.text(inv,"executionId"),Json.text(row,"attempt")))
                        throw new IllegalArgumentException();
                    leases.verifyLease(row.get("workspace"),lease);
                    preview=WorkspaceRead.execute(launcher,lease,row.get("workspace"),((ObjectNode)call).deepCopy().put("tool","preview_patch"),()->false);
                    if (!preview.path("changedSinceBase").isBoolean() || preview.path("changedSinceBase").asBoolean()
                            || preview.path("beforeSha256").equals(preview.get("afterSha256"))) throw new IllegalArgumentException();
                } catch (RuntimeFailure | IllegalArgumentException refused) {
                    effect="DENY";
                    preview=null;
                }
            }
        }
        boolean waiting = "REQUIRE_APPROVAL".equals(effect);
        if (waiting) {
            Instant now=Instant.now();
            long ms=Duration.between(now,Instant.parse(Json.text(row,"due"))).toMillis();
            if(ms<=0)return null;
            ApprovalService.request(tx,proposal,now,ms);
        }
        return tx.one("""
            INSERT INTO harness_tool_calls(id,"stepAttemptId","callId",tool,"schemaVersion","actionHash",role,
              "workspaceExecutionId","policyHash",decision,status,result) VALUES(?,?,?,?,1,?,'worker',?,?,?,?,?)
            RETURNING id,status,(status='CLAIMED') AS owner
            """,id,row.get("attempt"),call.get("callId"),tool,hash,lease.get("id"),policyHash,effect,
                waiting ? "WAITING" : "ALLOW".equals(effect) ? "CLAIMED" : "DENIED",preview);
    }

    private ObjectNode delegate(Db tx, JsonNode call, ObjectNode row, String id) {
        var reserve=turns.handle(tx,((ObjectNode)call).deepCopy().put("callId","child:"+id),row);
        if (reserve==null) throw new AuthorityError("LIMIT_REACHED","No remaining allowance");
        String attempt=Json.text(row,"attempt");
        Instant expiry=Instant.now().plusMillis(Math.min(30000,reserve.path("timeoutMs").asLong()));
        if (expiry.isAfter(Instant.parse(Json.text(row,"due")))) expiry=Instant.parse(Json.text(row,"due"));
        authority.delegation.requestWithManager(tx.connection(),Json.object("parentExecutionId",call.get("executionId"),
            "parentAttemptId",attempt,"requestedAgent",AGENT,"requestId",id,"expiresAt",expiry.toString()));
        ObjectNode step=Json.object("id","summary","agent",AGENT,"onFailure","stop","timeout",30000,
            "input",Json.object("summaryOnly",true,"goal",call.at("/arguments/summary")));
        var pipeline=tx.insert("pipelines",Json.object("name","harness-summary","version","1.0","steps",Json.array(step)));
        var decision=authority.delegation.approve(tx,attempt,id,pipeline,expiry);
        boolean approved="APPROVED".equals(Json.text(decision,"decision"));
        if (!approved) authority.budget.releaseForAction(tx.connection(),"harness:"+attempt+":child:"+id,"delegation denied");
        return tx.one("""
            UPDATE harness_tool_calls SET status=?,result=NULL,"updatedAt"=clock_timestamp()
            WHERE id=? AND status='WAITING' RETURNING status
            """,approved?"CLAIMED":"DENIED",id);
    }

    private ObjectNode childResult(Db tx,ObjectNode call) {
        var child=tx.one("""
            SELECT e.status,s.output->>'answer' AS summary,i.payload->'usage'->'totalTokens' AS tokens
            FROM delegation_requests d JOIN executions e ON e.id=d."childExecutionId"
            JOIN step_executions s ON s."executionId"=e.id AND s."stepId"='summary'
            LEFT JOIN step_attempts a ON a."logicalStepId"=s.id
            LEFT JOIN result_inbox i ON i."stepAttemptId"=a.id AND i.status='APPLIED'
            WHERE d."parentAttemptId"=? AND d."requestId"=? AND d.status='APPROVED'
            """,call.get("stepAttemptId"),call.get("id"));
        if (child==null || !Set.of("COMPLETED","FAILED","CANCELLED").contains(Json.text(child,"status"))) return call;
        String ref="harness:"+Json.text(call,"stepAttemptId")+":child:"+Json.text(call,"id");
        boolean settled=HarnessTurns.settle(tx,authority.budget,ref,child.hasNonNull("tokens")?child.path("tokens").asLong():null);
        ObjectNode result=settled && "COMPLETED".equals(Json.text(child,"status")) && child.hasNonNull("summary")
            ?Json.object("artifactId",call.get("id"),"untrustedSummary",HandoffService.truncate(Json.text(child,"summary"),1024)):null;
        return tx.one("""
            UPDATE harness_tool_calls SET status=?,result=?,"updatedAt"=clock_timestamp()
            WHERE id=? AND status='CLAIMED' RETURNING status,result
            """,result==null?"FAILED":"COMPLETED",result,call.get("id"));
    }

    private boolean authorized(Db tx, JsonNode call, String grant, ObjectNode claim) {
        return active(tx,call,grant,false)!=null && tx.exists("""
            SELECT 1 FROM harness_tool_calls h LEFT JOIN approval_requests p ON p."proposalId"=h.id::text
            WHERE h.id=? AND h.status='CLAIMED' AND (h.decision='ALLOW' OR
              (p.status='APPROVED' AND p."expiresAt">clock_timestamp()))
            """,claim.get("id"));
    }

    private ObjectNode artifact(Db tx,ObjectNode active,JsonNode call) {
        // Only replay read evidence already produced for this worker under the same lease and policy.
        ObjectNode source = tx.one("""
            SELECT tool,result FROM harness_tool_calls WHERE id=? AND "stepAttemptId"=? AND "workspaceExecutionId"=?
              AND role='worker' AND status='COMPLETED' AND tool IN ('read_file','search','diff') AND "policyHash"=?
            """,call.at("/arguments/artifactId"),active.get("attempt"),active.at("/lease/id"),
            policyHash(tx,active.at("/config/budgetAccountId").asText("")));
        if (source==null || !source.path("result").isObject()) throw new RuntimeFailure("ARTIFACT_DENIED","No matching evidence");
        ObjectNode data = (ObjectNode)source.get("result");
        data.set("sourceArtifactId",call.at("/arguments/artifactId"));
        data.set("sourceTool",source.get("tool"));
        return data;
    }

    private Http.Response run(Db tx, JsonNode call, String grant, ObjectNode claim) {
        ObjectNode row = active(tx,call,grant,false);
        JsonNode result = null;
        String lookupRef=Json.text(claim,"lookupRef");
        if (row != null && !ExecutionService.writerBusy(tx,call.path("executionId").asText(),Json.text(row,"attempt"))) {
            try {
                leases.verifyLease(row.get("workspace"),row.get("lease"));
                java.util.function.BooleanSupplier live=()->authorized(tx,call,grant,claim)
                    && (lookupRef==null || HarnessTurns.timeRemaining(tx,lookupRef));
                if (live.getAsBoolean()) {
                    ObjectNode data = switch (Json.text(call,"tool")) {
                        case "mcp_lookup" -> mcp.lookup(call.get("arguments"),live);
                        case "read_artifact" -> artifact(tx,row,call);
                        default -> WorkspaceRead.execute(launcher,row.get("lease"),row.get("workspace"),call,live);
                    };
                    if (active(tx,call,grant,false) != null) result = data.put("artifactId",Json.text(claim,"id"));
                }
            } catch (RuntimeFailure | IllegalArgumentException refused) {
                // Never copy raw arguments, filenames or child diagnostics into errors.
            }
        }
        if (lookupRef!=null && !HarnessTurns.settle(tx,authority.budget,lookupRef,null)) result=null;
        ObjectNode saved = tx.one("""
            UPDATE harness_tool_calls SET status=?,result=?,"updatedAt"=clock_timestamp()
            WHERE id=? AND status='CLAIMED' RETURNING status,result
            """,result == null ? (Set.of("apply_patch","mcp_lookup").contains(Json.text(call,"tool")) ? "UNCERTAIN" : "FAILED") : "COMPLETED",result,claim.get("id"));
        return saved == null ? refused(409) : replay(saved);
    }
}
