package io.tenvyr.control;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.*;
import io.tenvyr.worker.*;
import java.net.*;
import java.net.http.*;
import java.nio.file.*;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;

/** Real coordinator/approval restart, Git workspace and audited operator-command acceptance. */
public final class RuntimeIntegrationCheck {
    private static int checks;
    static int port;
    private static void check(boolean ok,String label){checks++;if(!ok)throw new AssertionError(label);}
    static JsonNode api(String path,JsonNode body)throws Exception {return api(path,body,0);}
    private static JsonNode api(String path,JsonNode body,int expectedStatus)throws Exception {
        var request=HttpRequest.newBuilder(URI.create("http://127.0.0.1:"+port+path)).timeout(Duration.ofSeconds(8));
        if(body!=null)request.header("Content-Type","application/json").POST(HttpRequest.BodyPublishers.ofString(Json.stringify(body)));
        var response=HttpClient.newHttpClient().send(request.build(),HttpResponse.BodyHandlers.ofString());
        check(expectedStatus==0?response.statusCode()<300:response.statusCode()==expectedStatus,"operator API "+path+": "+response.body());return Json.parse(response.body());
    }
    static void git(Path cwd,String... args)throws Exception {List<String> command=new ArrayList<>(List.of("git"));command.addAll(List.of(args));Process process=new ProcessBuilder(command).directory(cwd.toFile()).redirectErrorStream(true).start();String output=new String(process.getInputStream().readAllBytes());if(!process.waitFor(10,TimeUnit.SECONDS)||process.exitValue()!=0)throw new AssertionError("Git fixture failed: "+output);}
    private static ObjectNode config(){return Json.object("schemaVersion",1,"planner",Json.object("kind","agent","name","planner"),"verifier",Json.object("kind","agent","name","verifier"),"allowedWorkers",Json.array(Json.object("kind","agent","name","worker")),"allowedExecutors",Json.array("agent:planner","agent:worker","agent:verifier"),"maxIterations",3,"maxWorkersPerIteration",2,"maxTotalWorkers",4,"loopDeadlineMs",60000);}
    static ObjectNode run(Db db,String id,String expected)throws Exception {
        long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(15);ObjectNode row;
        do{row=db.one("SELECT * FROM coordination_runs WHERE id=?",id);if(row!=null&&(row.path("phase").asText().equals(expected)||Set.of("ACCEPTED","FAILED","CANCELLED","LIMIT_REACHED").contains(row.path("phase").asText())))break;Thread.sleep(50);}while(System.nanoTime()<deadline);
        check(row!=null&&row.path("phase").asText().equals(expected),"coordinator reaches "+expected+": "+row);return row;
    }
    public static void main(String[] args)throws Exception {
        try(IntegrationDatabase fixture=new IntegrationDatabase()){
            try(ServerSocket reserve=new ServerSocket(0,1,InetAddress.getByName("127.0.0.1"))){port=reserve.getLocalPort();}
            AtomicReference<String> decision=new AtomicReference<>("ACCEPT");
            WorkerConfig workerConfig=new WorkerConfig();workerConfig.agentName="*";workerConfig.bearerToken="token";workerConfig.callbackKeys=Map.of("key","secret");workerConfig.allowedOrigins=List.of("http://127.0.0.1:"+port);workerConfig.allowInsecureHttp=true;
            try(Worker worker=new Worker(workerConfig,(context,input)->{
                String agent=context.invocation.path("target").path("agent").asText();
                if(agent.equals("planner")){
                    int n=input.path("iterationNumber").asInt();
                    ObjectNode first=Json.object("taskId","work-"+n,"agent","worker","input",Json.object("task","check"),"required",true,"reason","verify execution");
                    var tasks=Json.array(first);
                    if(input.path("goal").asText().equals("check ordered work")){
                        if(n==2&&(!input.at("/priorDecision/action").asText().equals("CONTINUE")||input.at("/limits/remainingWorkers").asInt()!=2))
                            throw new AssertionError("Second iteration is missing feedback or capacity");
                        ObjectNode second=first.deepCopy().put("taskId","review-"+n);
                        second.set("dependsOn",Json.array(first.get("taskId")));
                        tasks.add(second);
                    }
                    return Json.object("schemaVersion",1,"iterationNumber",n,"baseRevision",input.get("planRevision"),"reason","bounded test plan","tasks",tasks);
                }
                if(agent.equals("verifier")){
                    int n=input.at("/context/iterationNumber").asInt();
                    String action=n>1&&"CONTINUE".equals(decision.get())?"ACCEPT":decision.get();
                    return Json.object("schemaVersion",1,"iterationId",input.path("context").get("iterationId"),"iterationNumber",n,
                            "action",action,"reason","checked durable worker evidence","evidenceRefs",Json.array());
                }
                if(input.path("executionWorkspace").path("mode").asText().equals("git-worktree")){
                    Path tree=Path.of(input.path("executionWorkspace").path("path").asText()).toRealPath();
                    if(!tree.getFileName().toString().startsWith("run-"))throw new AssertionError("Expected isolated fixture");
                    Path edit=tree.resolve("preserved-work.txt");
                    if(!Files.exists(edit))Files.writeString(edit,"must survive continuation\n");
                    if(input.path("goal").asText().equals("Also cover simultaneous requests.")){
                        if(!Files.readString(edit).equals("must survive continuation\n"))throw new AssertionError("Prior edit missing");
                        Files.writeString(edit,"second prompt observed prior edit\n",StandardOpenOption.APPEND);
                    }
                }
                return Json.object("answer","done");
            })){
                worker.start("127.0.0.1",0);
                Map<String,String> env=new HashMap<>(Map.of("ORCHESTRATOR_PORT",Integer.toString(port),"HTTP_AGENT_ALLOW_INSECURE","true","HTTP_AGENT_CALLBACK_BASE_URL","http://127.0.0.1:"+port,"TOKEN","token","SECRET","secret","GATEWAY_URL","http://127.0.0.1:1"));
                ObjectNode transports=Json.object();for(String agent:List.of("planner","worker","verifier"))transports.set(agent,Json.object("kind","http","submitUrl","http://127.0.0.1:"+worker.port()+"/v1/runs","outboundAuthentication",Json.object("type","bearer","tokenEnv","TOKEN"),"callbackAuthentication",Json.object("keyId","key","secretEnv","SECRET"),"requestTimeoutMs",3000,"maxResponseBytes",65536));env.put("AGENT_TRANSPORT_CONFIG",Json.stringify(transports));
                Main control=new Main(fixture.db,env);
                try{
                    control.start();
                    var command=Json.object("idempotencyKey","coordinator-one","name","team","goal","exercise the real coordinator","config",config());
                    JsonNode receipt=api("/workbench/commands/start-team-run",command);String id=receipt.path("result").path("runId").asText();
                    check(!id.isEmpty(),"coordinator command returns durable run identity: "+receipt);run(fixture.db,id,"ACCEPTED");
                    check(api("/workbench/commands/start-team-run",command).path("outcome").asText().equals("duplicate"),"operator command replay is idempotent");
                    check(fixture.db.one("SELECT count(*) n FROM step_attempts a JOIN coordination_runs r ON r.\"executionId\"=a.\"executionId\" WHERE r.id=?",id).path("n").asInt()==3,"planner/worker/verifier each execute once");
                    decision.set("CONTINUE");
                    JsonNode ordered=api("/workbench/commands/start-team-run",command.deepCopy().put("idempotencyKey","two-rounds").put("goal","check ordered work")).path("result");
                    ObjectNode completed=run(fixture.db,ordered.path("runId").asText(),"ACCEPTED");
                    check(completed.path("currentIterationNumber").asInt()==2&&completed.path("cumulativeWorkers").asInt()==4,"CONTINUE and ACCEPT respect remaining workers");
                    for(int n=1;n<=2;n++)check(fixture.db.exists("""
                        SELECT 1 FROM step_executions a JOIN step_executions b ON b."executionId"=a."executionId"
                        WHERE a."executionId"=? AND a."stepId"=? AND b."stepId"=? AND a."endTime"<=b."startTime"
                        """,ordered.get("executionId"),"work-"+n,"review-"+n),"dependent worker starts after its predecessor");
                    decision.set("WAIT_FOR_HUMAN");command.put("idempotencyKey","coordinator-wait");receipt=api("/workbench/commands/start-team-run",command);String waiting=receipt.path("result").path("runId").asText();run(fixture.db,waiting,"WAITING_FOR_HUMAN");
                    control.close();control=new Main(fixture.db,env);control.start();Thread.sleep(1100);
                    check(fixture.db.one("SELECT phase FROM coordination_runs WHERE id=?",waiting).path("phase").asText().equals("WAITING_FOR_HUMAN"),"restart cannot bypass a human wait");
                    api("/workbench/commands/waits/"+waiting,Json.object("idempotencyKey","stale","approve",true,"expectedIterationNumber",99,"expectedWaitReason","stale"),400);
                    api("/workbench/commands/waits/"+waiting,Json.object("idempotencyKey","deny-wait","approve",false));run(fixture.db,waiting,"FAILED");
                    check(api("/workbench/executions/"+receipt.at("/result/executionId").asText(),null).at("/execution/status").asText().equals("FAILED"),"denial terminates the execution too");
                    command.put("idempotencyKey","approved-wait");
                    String approveRun=api("/workbench/commands/start-team-run",command).at("/result/runId").asText();
                    ObjectNode approval=run(fixture.db,approveRun,"WAITING_FOR_HUMAN");
                    decision.set("ACCEPT");
                    api("/workbench/commands/waits/"+approveRun,Json.object("idempotencyKey","approve-wait","approve",true,
                            "expectedIterationNumber",approval.get("currentIterationNumber"),"expectedWaitReason",approval.get("waitReason")));
                    check(run(fixture.db,approveRun,"ACCEPTED").path("currentIterationNumber").asInt()==2,"approved wait advances one iteration");
                    decision.set("WAIT_FOR_HUMAN");
                    command.put("idempotencyKey","cancel-wait");
                    JsonNode cancellable=api("/workbench/commands/start-team-run",command).path("result");
                    run(fixture.db,cancellable.path("runId").asText(),"WAITING_FOR_HUMAN");
                    api("/workbench/commands/executions/"+cancellable.path("executionId").asText()+"/cancel",Json.object("idempotencyKey","cancel-run"));
                    run(fixture.db,cancellable.path("runId").asText(),"CANCELLED");
                    command.put("idempotencyKey","expire-wait");
                    JsonNode expiring=api("/workbench/commands/start-team-run",command).path("result");
                    run(fixture.db,expiring.path("runId").asText(),"WAITING_FOR_HUMAN");
                    fixture.db.execute("UPDATE coordination_runs SET \"loopDeadlineAt\"=now()-interval '1 second' WHERE id=?",expiring.get("runId"));
                    run(fixture.db,expiring.path("runId").asText(),"LIMIT_REACHED");
                    check(api("/workbench/executions/"+expiring.path("executionId").asText(),null).at("/execution/status").asText().equals("FAILED"),"deadline cannot auto-approve or complete a wait");
                    Path workspace=Files.createTempDirectory("tenvyr-runtime-workspace-").toRealPath();
                    try{
                        git(workspace,"init","--initial-branch=main");Files.writeString(workspace.resolve("README.md"),"fixture\n");git(workspace,"add","README.md");git(workspace,"-c","user.name=Tenvyr test","-c","user.email=test@example.invalid","commit","-m","fixture");
                        JsonNode created=api("/workbench/commands/create-workspace",Json.object("idempotencyKey","workspace-create","name","fixture","path",workspace.toString()));check(created.path("outcome").asText().equals("executed"),"workspace creation persists advisory-lock transaction");
                        decision.set("ACCEPT");command.put("idempotencyKey","isolated-team");command.put("executionIsolation","git-worktree");command.set("workspace",Json.object("workspaceId",created.path("result").get("workspaceId")));
                        JsonNode isolated=api("/workbench/commands/start-team-run",command);String isolatedRun=isolated.path("result").path("runId").asText(),sourceExecution=isolated.path("result").path("executionId").asText();run(fixture.db,isolatedRun,"ACCEPTED");
                        ObjectNode sourceLease=fixture.db.one("SELECT * FROM workspace_executions WHERE \"ownerRunId\"=?",isolatedRun);Path worktree=Path.of(sourceLease.path("executionPath").asText());
                        check(!worktree.equals(workspace)&&Files.exists(worktree.resolve("README.md"))&&sourceLease.path("state").asText().equals("PRESERVED"),"terminal run preserves a real isolated Git worktree");
                        check(Files.exists(worktree.resolve("preserved-work.txt")),"trusted worker wrote to its lease");
                        String diffPath="/workbench/executions/"+sourceExecution+"/diff";
                        Files.writeString(worktree.resolve("README.md"),"staged\n",StandardOpenOption.APPEND);
                        Files.write(worktree.resolve("binary.dat"),new byte[]{0,1,2});
                        git(worktree,"add","README.md","binary.dat");
                        Files.writeString(worktree.resolve("README.md"),"SECRET_FROM_FIXTURE\n",StandardOpenOption.APPEND);
                        git(worktree,"config","diff.external","false");
                        JsonNode diff=api(diffPath,null);
                        check(diff.path("known").asBoolean()&&!diff.toString().contains("SECRET_FROM_FIXTURE"),"diff excludes content");
                        Map<String,JsonNode> files=new HashMap<>();
                        diff.path("files").forEach(file->files.put(file.path("path").asText(),file));
                        check(files.get("binary.dat").path("binary").asBoolean()&&files.get("README.md").path("status").asText().equals("MM")
                                &&files.get("README.md").path("additions").asInt()==2&&files.get("preserved-work.txt").path("status").asText().equals("??"),"binary, staged, unstaged and untracked evidence");
                        for(int n=0;n<130;n++)Files.createFile(worktree.resolve("extra-"+n));
                        check(api(diffPath,null).path("filesTruncated").asBoolean(),"file list bounded");
                        for(int n=0;n<130;n++)Files.delete(worktree.resolve("extra-"+n));
                        git(worktree,"restore","--staged","--worktree","README.md","binary.dat");
                        fixture.db.transaction(tx->{
                            tx.execute("SELECT pg_advisory_xact_lock(hashtextextended(?::text,2))",worktree.toString());
                            api("/workbench/commands/executions/"+sourceExecution+"/continue",Json.object("idempotencyKey","busy-transfer","config",config()),400);
                            api("/workbench/commands/workspaces/"+sourceLease.path("id").asText()+"/release",Json.object("idempotencyKey","busy-release"),400);
                            return null;
                        });
                        JsonNode continued=api("/workbench/commands/executions/"+sourceExecution+"/continue",Json.object("idempotencyKey","continue-isolated","config",config()));String nextRun=continued.path("result").path("runId").asText();run(fixture.db,nextRun,"ACCEPTED");
                        ObjectNode destination=fixture.db.one("SELECT * FROM workspace_executions WHERE \"ownerRunId\"=?",nextRun);
                        check(!destination.get("id").equals(sourceLease.get("id"))&&destination.get("executionPath").equals(sourceLease.get("executionPath")),"handoff transfers the path under a new authoritative lease");
                        check(fixture.db.one("SELECT state FROM workspace_executions WHERE id=?",sourceLease.get("id")).path("state").asText().equals("TRANSFERRED")&&Files.readString(worktree.resolve("preserved-work.txt")).contains("must survive"),"handoff never drops preserved user work");
                        check(!api(diffPath,null).path("known").asBoolean(),"transferred source no longer exposes the child's edits");
                        check(api("/workbench/commands/start-team-run",command).path("outcome").asText().equals("duplicate"),"lost start receipt is available after transfer");
                        check(api("/workbench/commands/executions/"+sourceExecution+"/continue",Json.object("idempotencyKey","continue-race","config",config())).path("result").get("runId").equals(continued.path("result").get("runId")),"legacy deduplication");
                        api("/workbench/commands/executions/"+sourceExecution+"/continue",Json.object("idempotencyKey","changed-team","config",config().put("maxIterations",2)),400);
                        check(fixture.db.one("SELECT count(*) n FROM coordination_runs WHERE workspace->>'path'=?",workspace.toString()).path("n").asInt()==2,"second continuation cannot acquire the transferred lease");
                        String childExecution=fixture.db.one("SELECT \"executionId\" FROM coordination_runs WHERE id=?",nextRun).path("executionId").asText();
                        check(fixture.db.one("SELECT input->>'goal' AS g FROM executions WHERE id=?",childExecution).path("g").asText().equals("exercise the real coordinator"),"legacy continuation still reuses the source goal");
                        String followUp="  Also cover simultaneous requests.\r\n";
                        String followPath="/workbench/commands/executions/"+childExecution+"/continue";
                        ObjectNode request=Json.object("idempotencyKey","continue-follow-up","config",config(),"followUpGoal",followUp);
                        FutureTask<JsonNode> retry=new FutureTask<>(()->api(followPath,request));
                        new Thread(retry).start();
                        JsonNode followed=api(followPath,request);
                        JsonNode raced=retry.get(10,TimeUnit.SECONDS);
                        check(!raced.get("outcome").equals(followed.get("outcome"))&&raced.get("result").equals(followed.get("result")),"concurrent identical requests share one receipt");
                        api(followPath,request.deepCopy().put("followUpGoal","different"),400);
                        String followedRun=followed.path("result").path("runId").asText();run(fixture.db,followedRun,"ACCEPTED");
                        String followedExecution=followed.path("result").path("executionId").asText();
                        check(fixture.db.one("SELECT input->>'goal' AS g FROM executions WHERE id=?",followedExecution).path("g").asText().equals("Also cover simultaneous requests."),"follow-up goal is normalized once and becomes the child goal");
                        check(fixture.db.one("SELECT bundle->>'goal' AS g FROM handoffs WHERE \"destinationExecutionId\"=?",followedExecution).path("g").asText().equals("exercise the real coordinator"),"handoff keeps the original bounded context");
                        check(fixture.db.one("SELECT input->>'goal' AS g FROM executions WHERE id=?",childExecution).path("g").asText().equals("exercise the real coordinator"),"a follow-up never rewrites the source goal");
                        api("/workbench/commands/executions/"+childExecution+"/continue",Json.object("idempotencyKey","continue-changed-intent","config",config(),"followUpGoal","something else entirely"),400);
                        check(fixture.db.one("SELECT count(*) n FROM coordination_runs WHERE workspace->>'path'=?",workspace.toString()).path("n").asInt()==3,"changed intent cannot create a second child for one bundle");
                        JsonNode replay=api("/workbench/commands/executions/"+childExecution+"/continue",Json.object("idempotencyKey","continue-follow-up","config",config(),"followUpGoal",followUp));
                        check(replay.path("outcome").asText().equals("duplicate")&&replay.path("result").path("executionId").asText().equals(followedExecution),"identical follow-up retry reuses the child");
                        api("/workbench/commands/executions/"+childExecution+"/continue",Json.object("idempotencyKey","continue-blank","config",config(),"followUpGoal","   "),400);
                        api("/workbench/commands/executions/"+childExecution+"/continue",Json.object("idempotencyKey","continue-long","config",config(),"followUpGoal","x".repeat(4097)),400);
                        check(Files.readString(worktree.resolve("preserved-work.txt")).contains("second prompt observed prior edit"),"follow-up worker read and extended the uncommitted edit");
                        ObjectNode finalLease=fixture.db.one("SELECT * FROM workspace_executions WHERE \"ownerRunId\"=?",followedRun);
                        check(finalLease.get("executionPath").equals(sourceLease.get("executionPath"))&&fixture.db.one("SELECT state FROM workspace_executions WHERE id=?",destination.get("id")).path("state").asText().equals("TRANSFERRED"),"only the newest child owns the worktree");
                        check(!Files.exists(workspace.resolve("preserved-work.txt"))&&Files.readString(workspace.resolve("README.md")).equals("fixture\n"),"source checkout stayed clean and untouched");
                        String release="/workbench/commands/workspaces/"+finalLease.path("id").asText()+"/release";
                        api(release,Json.object("idempotencyKey","release-dirty"),400);
                        check(Files.exists(worktree.resolve("preserved-work.txt")),"dirty-worktree release refuses without data loss");
                        Files.delete(worktree.resolve("preserved-work.txt"));api(release,Json.object("idempotencyKey","release-clean"));
                        api("/workbench/commands/executions/"+followedExecution+"/continue",Json.object("idempotencyKey","removed","config",config()),400);
                        check(!Files.exists(worktree)&&fixture.db.one("SELECT state FROM workspace_executions WHERE id=?",finalLease.get("id")).path("state").asText().equals("REMOVED"),"explicit clean release removes Git worktree and persists receipt");
                    } finally {
                        for(ObjectNode lease:fixture.db.query("SELECT DISTINCT \"executionPath\" FROM workspace_executions WHERE \"sourcePath\"=?",workspace.toString())){Path owned=Path.of(lease.path("executionPath").asText());if(!owned.equals(workspace)&&Files.exists(owned))git(workspace,"worktree","remove","--force",owned.toString());}
                        try(var paths=Files.walk(workspace)){for(Path path:paths.sorted(Comparator.reverseOrder()).toList())Files.delete(path);}
                    }
                }finally{control.close();}
            }
        }
        System.out.println("RuntimeIntegrationCheck: "+checks+" real coordinator/operator/restart checks passed");
    }
}
