package io.tenvyr.control;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.*;
import io.tenvyr.control.authority.ContextDomain;
import io.tenvyr.control.runtime.WorkbenchProjectionService;
import io.tenvyr.platform.Db;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import static io.tenvyr.control.HarnessWorkspaceIntegrationCheck.*;
import static io.tenvyr.control.RuntimeIntegrationCheck.*;
import static io.tenvyr.platform.Json.*;

/** Phase 4A. Scripted provider counters, real leased tools, callbacks and attempt timings. */
public final class EfficiencyBaselineCheck {
    static final String MODEL = "scripted-chat-v1";
    private static final String SOURCE = "608af9db6bcd209b38ea7eb010ba754a43b4b2c6";
    private enum Scenario {
        REPEAT("Read the same line twice", "Two distinct reads agree with the pinned line", 3),
        EDIT("Append one line", "Reviewed patch matches exact bytes in the isolated checkout only", 2),
        HANDOFF("Pass the line count to the verifier", "Verifier receives the worker's exact count", 2);

        final String goal, rule;
        final int turns;
        Scenario(String goal, String rule, int turns) {
            this.goal = goal;
            this.rule = rule;
            this.turns = turns;
        }
    }

    private final boolean memory, compact;
    EfficiencyBaselineCheck(boolean memory, boolean compact) {
        this.memory=memory;
        this.compact=compact;
    }

    private volatile Scenario scenario;
    private final ArrayNode requestBytes = array();

    private byte[] prefix;

    JsonNode reply(JsonNode request, byte[] body) {
        expect(MODEL.equals(request.path("model").asText()), "Pinned model");
        // Compare the actual HTTP bytes through the system message on every turn and task.
        String wire = new String(body, StandardCharsets.UTF_8);
        int end = wire.indexOf("," + stringify(request.at("/messages/1")));
        expect(end > 0 && "user".equals(request.at("/messages/1/role").asText()), "User message boundary");
        String header = wire.substring(0, end);
        expect(header.contains("\"tools\":" + stringify(request.get("tools")))
            && header.endsWith(stringify(request.at("/messages/0"))), "Tools and system before user data");
        byte[] current = header.getBytes(StandardCharsets.UTF_8);
        if (prefix == null) prefix = current;
        expect(Arrays.equals(prefix, current), "Stable HTTP prefix across all seven requests");
        requestBytes.add(body.length);
        int turn = requestBytes.size();
        JsonNode messages = request.path("messages");
        var prompt = parse(messages.at("/1/content").asText());
        expect(memory ? HarnessMemoryCheck.SUMMARY.equals(prompt.get("untrustedProjectMemory"))
            : !prompt.has("untrustedProjectMemory"),"Only opted-in worker gets the selected facts");
        if (turn==3) {
            var earlier = parse(messages.at("/3/content").asText());
            expect(compact ? earlier.path("truncated").asBoolean() && earlier.hasNonNull("sourceTruncated")
                && earlier.hasNonNull("artifactId") && earlier.hasNonNull("resultSha256") && !earlier.has("text")
                && "{}".equals(messages.at("/2/tool_calls/0/function/arguments").asText())
                : ORIGINAL.equals(earlier.path("text").asText()),"Earlier tool turn and source provenance");
        }
        var message = object("role","assistant");
        if (turn > 1) {
            JsonNode last = messages.path(messages.size()-1);
            expect(("step"+(turn-1)).equals(last.path("tool_call_id").asText()), "Tool result belongs to this turn");
            JsonNode result = parse(last.path("content").asText());
            expect(scenario == Scenario.EDIT ? result.path("applied").asBoolean() : ORIGINAL.equals(result.path("text").asText()),
                "Leased tool result");
        }
        boolean finished = turn == scenario.turns;
        if (finished) {
            message.put("content",scenario == Scenario.HANDOFF ? "lines=1" : "done");
        } else {
            boolean edit = scenario == Scenario.EDIT;
            var args = object("path",FILE);
            if (edit) args.put("expectedSha256",sha256(ORIGINAL)).put("text",EDITED);
            else args.put("startLine",1).put("endLine",1);
            var fn = object("name",edit ? "apply_patch" : "read_file","arguments",stringify(args));
            message.set("tool_calls",array(object("id","step"+turn,"type","function","function",fn)));
        }
        // Canned reports exercise the accounting contract independently of measured wire bytes.
        var details = object("cached_tokens",turn == 1 ? 0 : 64);
        if (scenario != Scenario.HANDOFF) details.put("cache_write_tokens",turn == 1 ? 64 : 0);
        return object("choices",array(object("finish_reason",finished ? "stop" : "tool_calls","message",message)),
            "usage",object("prompt_tokens",100*turn,"completion_tokens",finished ? 4 : 16,"prompt_tokens_details",details));
    }

    void verify(JsonNode input) {
        JsonNode worker = input.at("/context/workers/0");
        expect("inspect".equals(worker.path("taskId").asText()) && "SUCCESS".equals(worker.path("status").asText())
            && (scenario == Scenario.HANDOFF ? "lines=1" : "done").equals(worker.at("/selectedFields/answer").asText()),
            "Worker evidence required before acceptance");
    }

    void measure(Db db, ObjectNode command, Path repo) throws Exception {
        for (Scenario task : Scenario.values()) {
            requestBytes.removeAll();
            scenario = task;
            var start = command.deepCopy().put("goal",task.goal).put("idempotencyKey",task.name());
            String execution;
            if (task == Scenario.EDIT) {
                execution = approval(db,start,"approve");
            } else {
                var receipt = api("/workbench/commands/start-team-run",start).path("result");
                run(db,receipt.path("runId").asText(),"ACCEPTED");
                execution = receipt.path("executionId").asText();
            }
            expect(ORIGINAL.equals(Files.readString(repo.resolve(FILE))), "Source checkout changed");
            var rows = db.query("""
                SELECT a."invocationId", a.status, a.efficiency, i.status AS inbox,
                       i.payload->'metadata'->>'model' AS model, i.payload->'metadata'->'turns' AS turns
                FROM step_attempts a LEFT JOIN result_inbox i
                  ON i."stepAttemptId"=a.id AND i."invocationId"=a."invocationId"
                WHERE a."executionId"=? ORDER BY a."createdAt"
                """,execution);
            for (var row : rows) {
                expect(SOURCE.equals(row.at("/efficiency/workspace/headSha").asText()),"Pinned source revision");
                if (AGENT.equals(row.at("/efficiency/harness/agent").asText()))
                    expect(MODEL.equals(row.path("model").asText()) && row.path("turns").asInt()==task.turns,
                        "Signed model and turns");
            }
            record(task,db.exists("SELECT 1 FROM coordination_runs WHERE \"executionId\"=? AND phase='ACCEPTED'",execution),rows);
        }
        var output = report().put("staticPrefixBytes",prefix.length).put("memory",memory).put("compaction",compact);
        expect(attempts == 9 && workers == 3 && accepted == 3 && excluded == 0 && duplicates == 0, "Complete workload");
        expect(coverage.equals(object("durationMs",9,"inputTokens",3,"outputTokens",3,"cachedInputTokens",3,"cacheWriteTokens",2))
            && input == 1200 && cached == 256, "Persisted usage and timing");
        System.out.println(MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(output));
    }

    private final Set<String> applied = new HashSet<>();
    private final ArrayNode tasks = array();
    private final ObjectNode coverage = object("durationMs",0,"inputTokens",0,"outputTokens",0,"cachedInputTokens",0,"cacheWriteTokens",0);
    private int attempts, workers, accepted, excluded, duplicates;
    private long input, cached;
    private boolean comparable = true;

    private void record(Scenario task, boolean success, List<ObjectNode> rows) {
        ArrayNode observations = array();
        boolean measured = false;
        for (var row : rows) {
            if (!"APPLIED".equals(row.path("inbox").asText())) { excluded++; continue; }
            if (!applied.add(row.get("invocationId").asText())) { duplicates++; continue; }
            var evidence = row.get("efficiency");
            var view = WorkbenchProjectionService.boundedEfficiencyProjection(evidence);
            String role = switch (evidence.at("/harness/agent").asText()) {
                case AGENT -> "worker";
                case "planner" -> "planner";
                case "verifier" -> "verifier";
                default -> throw new AssertionError("Unexpected role");
            };
            boolean model = role.equals("worker");
            boolean ok = "SUCCESS".equals(row.path("status").asText());
            var observation = object("role",role,"outcome",ok ? "success" : "failed");
            attempts++;
            for (String field : keys(coverage)) {
                if (!model && !field.equals("durationMs")) continue;
                JsonNode count = get(view,field);
                observation.set(field,count);
                if (!count.isNull()) coverage.put(field,coverage.get(field).asInt()+1);
            }
            if (model) {
                measured = true;
                workers++;
                long tokens = observation.path("inputTokens").asLong(-1);
                long reads = observation.path("cachedInputTokens").asLong(-1);
                if (reads < 0 || tokens < reads) comparable = false;
                else {
                    input += tokens;
                    cached += reads;
                }
            }
            observations.add(observation);
        }
        if (observations.isEmpty()) return;
        if (!measured) comparable = false;
        if (success) accepted++;
        tasks.add(object("scenario",task.name(),"acceptance",task.rule,"accepted",success,
            "requestBytes",requestBytes.deepCopy(),"attempts",observations));
    }

    private ObjectNode report() {
        return object("schemaVersion",1,"reproduce","pnpm --silent backend:baseline"
            + (compact ? " --compact" : "") + (memory ? " --memory" : ""),
            "sourceRevision",SOURCE,"provider","scripted-loopback","model",MODEL,
            "tokenUsage","scripted, input includes cache reads",
            "connectionRevision",hash(object("transport",profile(0),"model",MODEL,"tools",TOOLS)),
            "tasks",tasks,"acceptedTasks",accepted,"appliedAttempts",attempts,"modelAttempts",workers,
            "excludedAttempts",excluded,"duplicateRows",duplicates,"reported",coverage,
            "cachedInputShare",comparable && input>0 ? (double)cached/input : null,
            "uncachedInputPerAcceptedTask",comparable && accepted>0 ? (double)(input-cached)/accepted : null);
    }

    private static ObjectNode sample(String id, JsonNode usage) {
        var evidence = ContextDomain.claimEvidence(object("invocationId",id,
            "harness",object("agent",AGENT,"executorKind","http","configHash","private"),
            "startedAt","2025-01-01T00:00:00Z"));
        evidence.set("usage",ContextDomain.reportedUsage(usage));
        return object("invocationId",id,"inbox","APPLIED","status","SUCCESS","efficiency",evidence,"prompt","private");
    }

    public static void main(String[] args) {
        var check = new EfficiencyBaselineCheck(false,false);
        var counted = sample("private",object("inputTokens",8,"cachedInputTokens",2,"cacheWriteTokens",0));
        var ignored = counted.deepCopy().put("inbox","RECEIVED").put("invocationId","pending");
        check.record(Scenario.EDIT,false,List.of(counted,ignored));
        check.record(Scenario.EDIT,false,List.of(counted));
        var rejected = check.report();
        expect(check.tasks.size()==1 && check.accepted==0 && check.attempts==1 && check.duplicates==1 && check.excluded==1
            && rejected.path("uncachedInputPerAcceptedTask").isNull() && rejected.path("cachedInputShare").asDouble()==0.25,
            "One applied result, rejected task and zero accepted denominator");
        expect(!stringify(rejected).contains("private") && check.coverage.path("cacheWriteTokens").asInt()==1,
            "Redacted output preserves reported zero");
        check.record(Scenario.REPEAT,true,List.of(sample("repeat",object("inputTokens",4,"cachedInputTokens",0))));
        expect(check.report().path("uncachedInputPerAcceptedTask").asDouble()==10,"Include rejected work once");
        check.record(Scenario.HANDOFF,true,List.of(sample("missing",null)));
        var missing = check.report();
        expect(check.workers==3 && check.coverage.path("inputTokens").asInt()==2
            && missing.at("/tasks/2/attempts/0/inputTokens").isNull() && missing.path("cachedInputShare").isNull()
            && missing.path("uncachedInputPerAcceptedTask").isNull(),"Missing usage stays unknown");
        var zero = new EfficiencyBaselineCheck(false,false);
        zero.record(Scenario.EDIT,true,List.of(sample("empty",object("inputTokens",0,"cachedInputTokens",0))));
        expect(zero.report().path("cachedInputShare").isNull(),"No cache share without positive input");
        zero.record(Scenario.REPEAT,true,List.of(sample("invalid",object("inputTokens",4,"cachedInputTokens",5))));
        expect(zero.report().path("cachedInputShare").isNull()
            && zero.report().path("uncachedInputPerAcceptedTask").isNull(),"Incompatible cache data");
        System.out.println("EfficiencyBaselineCheck: coverage, redaction, replay and denominators passed");
    }
}
