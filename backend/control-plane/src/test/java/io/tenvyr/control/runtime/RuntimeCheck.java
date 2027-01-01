package io.tenvyr.control.runtime;

import io.tenvyr.platform.Json;
import java.nio.file.*;
import java.util.*;

public final class RuntimeCheck {
    private static int checks;
    private static void check(boolean ok,String label){checks++;if(!ok)throw new AssertionError(label);}
    private static void rejected(String code,Runnable action) {
        try { action.run(); throw new AssertionError("Expected "+code); }
        catch(RuntimeFailure failure) { check(code.equals(failure.code()),failure.code()); }
    }
    private static void roleChecks() {
        var shared=Json.object("kind","connection","name","conn:one","agent","conn__one");
        var raw=TeamTemplates.configFromTeamTemplate("code-review",null);
        raw.set("planner",shared);
        raw.set("verifier",shared);
        raw.set("allowedWorkers",Json.array(shared));
        raw.set("allowedTargets",Json.array(Json.object("connectionId","conn:one","modelId","small")));
        var task=Json.object("taskId","work","agent","conn__one","connectionId","conn:one",
                "required",true,"reason","implement");
        var batch=Coordination.parseBatch(Json.object("schemaVersion",1,"iterationNumber",1,
                "baseRevision",2,"tasks",Json.array(task),"reason","start"));
        rejected("AGENT_NOT_ALLOWED",()->Coordination.validateBatch(Coordination.parseConfig(raw),batch,0));
        var config=Coordination.parseConfig(raw.put("roleIsolation",true));
        check(config.equals(Coordination.parseConfig(config)),"role binding is stable");
        Coordination.validateBatch(config,batch,0);
        var patch=Coordination.compilePatch(config,batch,null,"goal",null);
        check(patch.at("/operations/0/step/metadata/tenvyrModelId").asText().equals("small")
                &&patch.at("/operations/1/step/agent").equals(config.at("/verifier/agent")),"frozen worker and verifier");
        var worker=(com.fasterxml.jackson.databind.node.ObjectNode)batch.at("/tasks/0");
        for(String role:List.of("planner","verifier")){
            String alias=config.path(role).path("agent").asText();
            check(alias.startsWith("conn__"+role+"__"),"local role dispatch");
            worker.put("agent",alias);
            rejected("AGENT_NOT_ALLOWED",()->Coordination.validateBatch(config,batch,0));
            var spoof=raw.deepCopy();
            spoof.set("allowedWorkers",Json.array(shared.deepCopy().put("agent",alias)));
            rejected("CONFIG_INVALID",()->Coordination.parseConfig(spoof));
        }
        worker.put("agent","conn__one").put("connectionId","conn:other");
        rejected("CONNECTION_NOT_ALLOWED",()->Coordination.validateBatch(config,batch,0));
        worker.put("connectionId","conn:one").put("modelId","large");
        rejected("MODEL_NOT_ALLOWED",()->Coordination.validateBatch(config,batch,0));
        worker.put("modelId","small").put("taskId","planner-2");
        rejected("TASK_INVALID",()->Coordination.validateBatch(config,batch,0));
        worker.put("taskId","work");
        rejected("LIMIT_EXCEEDED",()->Coordination.validateBatch(config,batch,6));
        raw.set("verifier",Json.object("kind","connection","name","conn:other"));
        var mixed=Coordination.parseConfig(raw);
        Coordination.validateBatch(mixed,batch,0);
        check(Coordination.compilePatch(mixed,batch,null,"goal",null)
                .at("/operations/1/step/metadata/tenvyrConnectionId").asText().equals("conn:other"),"mixed team");
    }
    private static void plannerChecks(){
        var raw=TeamTemplates.configFromTeamTemplate("software-engineering",null);
        raw.set("planner",Json.object("kind","connection","name","conn:plan"));
        raw.set("verifier",Json.object("kind","connection","name","conn:verify"));
        raw.set("allowedWorkers",Json.array(Json.object("kind","connection","name","conn:worker")));
        raw.set("allowedTargets",Json.array(Json.object("connectionId","conn:worker","modelId","small"),
                Json.object("connectionId","conn:worker","modelId","large")));
        var config=Coordination.parseConfig(raw.put("budgetAccountId","test"));
        var run=Json.object("config",config,"currentIterationNumber",2,"cumulativeWorkers",7,
                "loopDeadlineAt",java.time.Instant.now().plusSeconds(60).toString());
        var prior=Coordination.parseDecision(Json.object("schemaVersion",1,"iterationId","previous","iterationNumber",1,
                "action","CONTINUE","reason","r".repeat(1024),"evidenceRefs",Json.array("hidden"),
                "recommendation",Json.object("reason","verify the result","focus",Json.array("{{steps.work-1.result}}"))));
        var input=RuntimeCoordinationService.plannerInput(run,"goal",4,prior,Json.object("tokens",123));
        check(input.at("/limits/remainingIterations").asInt()==2&&input.at("/limits/remainingWorkers").asInt()==5
                &&input.at("/limits/maxTasksThisBatch").asInt()==4&&input.at("/limits/remainingDeadlineMs").asLong()>0
                &&input.at("/limits/remainingBudget/remaining/tokens").asLong()==123,"remaining planner limits include this batch");
        check(input.at("/priorDecision/reason").asText().length()==512&&!input.at("/priorDecision").has("evidenceRefs")
                &&input.at("/priorDecision/recommendation/focus/0").asText().equals("{{steps.work-1.result}}"),"bounded corrective feedback");
        check(io.tenvyr.control.engine.Templates.resolve(input,Json.object()).equals(input),
                "untrusted feedback remains literal during dispatch");
        check(input.at("/allowedWorkers/0/agent").asText().equals("conn__worker")&&input.path("allowedTargets").size()==2
                &&input.at("/taskExample/modelId").asText().equals("small")
                &&input.at("/outputContract/dependencies").asText().contains("cycles"),"legacy planner sees routing and exact models");
        var proposal=Json.object("schemaVersion",1,"iterationNumber",2,"baseRevision",4,
                "tasks",Json.array(input.get("taskExample")),"reason","test");
        Coordination.validateBatch(config,Coordination.parseBatch(proposal),7);
        var malicious=Json.requireObject(input.get("taskExample"),"taskExample").deepCopy().put("taskId","verify-3");
        proposal.set("tasks",Json.array(malicious));
        rejected("TASK_INVALID",()->Coordination.validateBatch(config,Coordination.parseBatch(proposal),7));
        var cycle=malicious.deepCopy().put("taskId","second");
        cycle.set("dependsOn",Json.array("first"));
        malicious.put("taskId","first").set("dependsOn",Json.array("second"));
        proposal.set("tasks",Json.array(malicious,cycle));
        rejected("BATCH_INVALID",()->Coordination.parseBatch(proposal));
        raw.set("allowedTargets",Json.array(Json.object("connectionId","conn:worker")));
        run.set("config",Coordination.parseConfig(raw.put("roleIsolation",true)));
        input=RuntimeCoordinationService.plannerInput(run,"goal",4,null,null);
        check(input.has("taskExample")&&!input.at("/taskExample").has("modelId")&&!input.has("priorDecision"),
                "runtime default produces an example without a null model");
    }
    private static void sessionChecks() {
        var request = Json.object("workspace",Json.object("workspaceId","w"));
        check(WorkbenchCommandService.codexConsent(request,true)==null,"session retention defaults off");
        var consent = Json.object("consent",true,"retentionHours",24);
        request.set("codexSession",consent);
        check(WorkbenchCommandService.codexConsent(request,true).equals(consent),"explicit consent");
        try { WorkbenchCommandService.codexConsent(request,false); throw new AssertionError("continued consent"); }
        catch (RuntimeFailure expected) {}
        for (var invalid : List.of(consent.deepCopy().put("consent",false),consent.deepCopy().put("owner","other"),
                consent.deepCopy().put("retentionHours",0),consent.deepCopy().put("retentionHours",25),
                consent.deepCopy().put("retentionHours",1.5),consent.deepCopy().put("retentionHours","1"))) {
            request.set("codexSession",invalid);
            try { WorkbenchCommandService.codexConsent(request,true); throw new AssertionError("invalid consent accepted"); }
            catch (RuntimeFailure expected) {}
        }
        var write = consent.deepCopy().put("workerWrite",true);
        request.set("codexSession",write);
        try { WorkbenchCommandService.codexConsent(request,true); throw new AssertionError("write in shared checkout"); }
        catch (RuntimeFailure expected) {}
        request.put("executionIsolation","git-worktree");
        check(WorkbenchCommandService.codexConsent(request,true).equals(write),"explicit worktree consent");
        for (var bad : List.of(write.deepCopy().put("workerWrite","true"),write.deepCopy().put("owner","other"))) {
            request.set("codexSession",bad);
            try { WorkbenchCommandService.codexConsent(request,true); throw new AssertionError("invalid worker permission"); }
            catch (RuntimeFailure expected) {}
        }
        var now = java.time.Instant.EPOCH;
        var expiry = now.plusSeconds(3600);
        var entry = Json.object("role","worker","state","RUNNING","invocationId","private","threadId","private");
        var run = Json.object("phase","WORKING","codexSessions",Json.object("expiresAt",expiry.toString(),
                "entries",Json.object("private",entry)));
        var live = Set.of("private");
        check(WorkbenchProjectionService.sessionViews(run,live,now).equals(Json.array(Json.object(
                "role","worker","state","RUNNING","expiresAt",expiry.toString(),"reviewRequired",false))),
                "only public session metadata");
        check(WorkbenchProjectionService.sessionViews(run,Set.of(),now).at("/0/reviewRequired").asBoolean(),"terminal attempt review");
        run.put("phase","CANCELLED");
        check(WorkbenchProjectionService.sessionViews(run,live,now).at("/0/reviewRequired").asBoolean(),"terminal run review");
        check(WorkbenchProjectionService.sessionViews(run,live,expiry)==null,"expiry hides entries before sweep");
    }
    public static void main(String[] args)throws Exception {
        roleChecks();
        plannerChecks();
        sessionChecks();
        var input = Json.object("runtimeKind", "codex", "executable", "/usr/bin/codex",
                "executorId", "local-host", "name", "codex");
        var legacy = RuntimeProfiles.buildRuntimeConnectionProfile(input);
        check(legacy.at("/cli/args").equals(Json.array("exec", "--json", "--ephemeral", "-"))
                && legacy.at("/cli/modelArgvPrefix").equals(Json.array("--model")), "Codex defaults to exec");
        input.put("codexTransport", "app-server");
        var server = RuntimeProfiles.buildRuntimeConnectionProfile(input);
        check(server.at("/cli/args").equals(Json.array("app-server", "--listen", "stdio://"))
                && !server.path("cli").has("modelArgvPrefix") && "codex".equals(Json.text(server, "runtimeKind")),
                "App Server uses fixed stdio arguments");
        for (String key : List.of("HTTPS_PROXY","NO_PROXY","SSL_CERT_FILE"))
            check(key.equals(server.at("/cli/envAllowlist/" + key).textValue())
                    && !legacy.at("/cli/envAllowlist").has(key), "network references confined to App Server");
        check("0.163.0".equals(Json.text(server, "version")) && server.at("/cli/probe/expectsVersion").asBoolean()
                && server.at("/cli/probe/args").equals(Json.array("--version"))
                && server.at("/cli/authProbe/args").equals(Json.array("login", "status")), "App Server checks version and login");
        try (var providers = new ProviderDiscoveryService(id -> RuntimeConnectionService.freeze(id, 1, server),
                Map.of(), (cli, env) -> { throw new AssertionError("unexpected management session"); })) {
            try {
                providers.testRuntimeTarget("conn:codex-app-server", "gpt-5.4");
                throw new AssertionError("CLI target test accepted App Server profile");
            } catch (RuntimeFailure expected) {
                check("RUNTIME_NOT_SUPPORTED".equals(expected.code()), "App Server never runs a CLI target test");
            }
        }
        for (var invalid : List.of(input.deepCopy().put("runtimeKind", "claude"),
                input.deepCopy().put("codexTransport", "unknown"), input.deepCopy().putNull("codexTransport"))) {
            try {
                RuntimeProfiles.buildRuntimeConnectionProfile(invalid);
                throw new AssertionError("Invalid Codex transport accepted");
            } catch (RuntimeFailure expected) {
                check("PAYLOAD_INVALID".equals(expected.code()), "invalid transport rejected");
            }
        }
        for(String kind:RuntimeProfiles.KINDS){var template=RuntimeProfiles.template(kind);check(template!=null&&template.isObject(),"runtime template "+kind);}
        try{RuntimeConnectionService.parseConnectionProfile(Json.object("name","bad","runtimeKind","generic-cli","executorId","x","credentialRefs",Json.array(),"declaredCapabilities",Json.object(),"unknown",true));throw new AssertionError("Unknown profile field accepted");}catch(RuntimeFailure expected){check(expected.code().equals("CONNECTION_PROFILE_INVALID"),"profile rejects unknown fields");}
        Path root=Files.createTempDirectory("tenvyr-runtime-check-");
        try {
            String literal="literal;$(touch injected)";
            var result=ProcessBoundary.run("/usr/bin/printf",List.of("%s",literal),root,Map.of("ONLY","yes"),3000,1024);
            check(result.stdout().equals(literal)&&!Files.exists(root.resolve("injected")),"runtime argv never enters a shell");
            var environment=ProcessBoundary.run("/usr/bin/env",List.of(),root,Map.of("ONLY","yes"),3000,1024);
            check(environment.stdout().equals("ONLY=yes\n"),"runtime process receives only the explicit environment");
            var claudeLike=RuntimeConnectionService.runProbe(Json.object("command","/usr/bin/printf","envAllowlist",Json.object()),Json.object("args",Json.array("2.1.302 (Claude Code)\n"),"expectsVersion",true,"wallTimeMs",3000,"maxOutputBytes",1024),Map.of());
            check(Json.bool(claudeLike,"ok",false)&&"2.1.302".equals(Json.text(claudeLike,"version")),"version probe extracts the version token from real CLI output");
            for (String line : List.of("codex-cli 0.163.0", "fixture-1")) {
                var probe = RuntimeConnectionService.runProbe(Json.object("command","/usr/bin/printf"),
                        Json.object("args", Json.array(line), "expectsVersion", true), Map.of());
                check(line.substring(line.lastIndexOf(' ') + 1).equals(Json.text(probe,"version")),
                        "accept a Codex version banner and a standalone generic runtime version");
            }
            var junk=RuntimeConnectionService.runProbe(Json.object("command","/usr/bin/printf","envAllowlist",Json.object()),Json.object("args",Json.array("not a version\n"),"expectsVersion",true,"wallTimeMs",3000,"maxOutputBytes",1024),Map.of());
            check(!Json.bool(junk,"ok",true)&&"malformed-output".equals(Json.text(junk,"reasonCode")),"version probe rejects non-version output");
        } finally {Files.delete(root);}
        System.out.println("RuntimeCheck: "+checks+" checks passed");
    }
}
