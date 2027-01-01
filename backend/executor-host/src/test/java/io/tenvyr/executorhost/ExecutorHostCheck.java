package io.tenvyr.executorhost;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.Json;
import io.tenvyr.worker.Cancellation;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicLong;

/** Config, native output and real process-group regression suite. No sockets or model credentials. */
public final class ExecutorHostCheck {
    private static Path launcher,root;
    static void check(boolean value,String message){if(!value)throw new AssertionError(message);}
    static void rejects(Runnable run){try{run.run();throw new AssertionError("Expected rejection");}catch(IllegalArgumentException expected){}}
    static HostConfig.Profile profile(String mode,long wall,int out,int err,String kind,String...extra){List<String> args=new ArrayList<>(List.of("-cp",System.getProperty("java.class.path"),FakeProcess.class.getName(),mode));args.addAll(List.of(extra));return new HostConfig.Profile("fixture",Path.of(System.getProperty("java.home"),"bin","java").toString(),args,root,Map.of(),Map.of(),wall,out,err,4100,"TOKEN",null,null,kind,true,null,false);}
    static Supervisor.Outcome run(HostConfig.Profile p)throws Exception{return Supervisor.supervise(launcher,p,Map.of(),Json.object("opaque","input"),null,new Cancellation(),null,root,null,100);}
    static NativeOutput.Result nativeResult(String kind,String text){return NativeOutput.adapt(new Supervisor.Outcome("succeeded",0,text,"",null,null,null,null),profile("echo",2000,65536,65536,kind));}
    public static void main(String[] args)throws Exception {
        Path repo=Path.of(args.length>0?args[0]:".").toAbsolutePath();launcher=repo.resolve("backend/executor-host/native/tenvyr-process-launcher");root=Files.createTempDirectory("tenvyr-executor-check-").toRealPath();System.setProperty("java.class.path",String.join(java.io.File.pathSeparator,Arrays.stream(System.getProperty("java.class.path").split(java.io.File.pathSeparator)).map(p->Path.of(p).toAbsolutePath().normalize().toString()).toList()));
        try{
            nativeChecks();configChecks(repo);codexChecks();doctorChecks();worktreeChecks();
            Supervisor.Outcome echoed=run(profile("echo",2000,65536,65536,"generic-cli"));check(echoed.kind().equals("succeeded")&&Json.parse(echoed.stdout()).path("opaque").asText().equals("input")&&echoed.stderr().equals("stderr-ok"),"Opaque stdin and bounded capture");
            Supervisor.Outcome failed=run(profile("fail",2000,65536,65536,"generic-cli"));check(failed.kind().equals("failed")&&failed.exitCode()==3,"Nonzero native exit");
            HostConfig.Profile argv=profile("argv",2000,65536,65536,"generic-cli","literal;$(touch sentinel)");check(run(argv).stdout().trim().equals("literal;$(touch sentinel)")&&!Files.exists(root.resolve("sentinel")),"No shell interpretation");
            Supervisor.Outcome environment=Supervisor.supervise(launcher,profile("env",2000,65536,65536,"generic-cli"),Map.of("ALLOWED","yes","SECRET","private"),Json.object(),null,new Cancellation(),null,root,null,100);check(environment.stdout().equals("yes|private|absent"),"Explicit environment only");
            check(run(profile("cwd",2000,65536,65536,"generic-cli")).stdout().equals(root.toString()),"Authoritative cwd");
            for(String stream:List.of("stdout","stderr")){Supervisor.Outcome limit=run(profile(stream,2000,1024,1024,"generic-cli"));check(limit.kind().equals("output_limit")&&limit.stream().equals(stream),"Byte bound "+stream);}
            Supervisor.Outcome deadline=Supervisor.supervise(launcher,profile("sleep",2000,65536,65536,"generic-cli"),Map.of(),Json.object(),null,new Cancellation(),Instant.now().minusSeconds(1).toString(),root,null,100);check(deadline.kind().equals("killed")&&deadline.trigger().equals("invocation_deadline"),"Past invocation deadline");
            Cancellation cancellation=new Cancellation();ExecutorService pool=Executors.newSingleThreadExecutor();try{Future<Supervisor.Outcome> running=pool.submit(()->Supervisor.supervise(launcher,profile("sleep",2000,65536,65536,"generic-cli"),Map.of(),Json.object(),null,cancellation,null,root,null,100));Thread.sleep(100);cancellation.cancel();check(running.get(3,TimeUnit.SECONDS).trigger().equals("shutdown"),"Shutdown kills session");}finally{pool.shutdownNow();}
            var cancelled=Supervisor.supervise(launcher,profile("sleep",2000,65536,65536,"generic-cli"),
                    Map.of(),Json.object(),null,new Cancellation(),null,root,null,100,null,()->true,null);
            check("killed".equals(cancelled.kind())&&"operator_cancel".equals(cancelled.trigger()),"Operator cancellation drains generic CLI workers");
            realTreeKill("tree",true);realTreeKill("tree-exit",false);orphanChecks();
            System.out.println("Executor host config/native/process-group checks passed");
        }finally{try(var paths=Files.walk(root)){for(Path p:paths.sorted(Comparator.reverseOrder()).toList())Files.deleteIfExists(p);}}
    }
    static void codexChecks() throws Exception {
        var policy=Json.object("type","workspaceWrite","writableRoots",Json.array(),"networkAccess",false,
                "excludeSlashTmp",true,"excludeTmpdirEnvVar",true);
        check(CodexAppServer.acceptsSandbox(policy,true) && !CodexAppServer.acceptsSandbox(policy,false),
                "only a scoped worker accepts a writable sandbox");
        for (var unsafe : List.of(policy.deepCopy().put("networkAccess",true),policy.deepCopy().put("excludeSlashTmp",false),
                policy.deepCopy().put("excludeTmpdirEnvVar",false),policy.deepCopy().put("writableRoots",""),
                policy.deepCopy().set("writableRoots",Json.array("/extra"))))
            check(!CodexAppServer.acceptsSandbox(unsafe,true),"sandbox must confirm each write restriction");
        String handshake = """
                {"id":1,"result":{"userAgent":"tenvyr/0.163.0"}}
                {"method":"configWarning","params":{}}
                {"id":2,"result":{"thread":{"id":"th","ephemeral":true},"cwd":%s,"model":"gpt-5.4","sandbox":{"type":"readOnly","networkAccess":false},"approvalPolicy":"on-request","approvalsReviewer":"user"}}
                {"id":3,"result":{"turn":{"id":"tu","status":"inProgress"}}}
                """.formatted(Json.quote(root.toString()));
        String answer = """
                {"method":"item/completed","params":{"threadId":"th","turnId":"tu","item":{"type":"agentMessage","text":"ok","phase":"final_answer"}}}
                """;
        String done = """
                {"method":"turn/completed","params":{"threadId":"th","turn":{"id":"tu","status":"completed"}}}
                """;
        String usage = """
                {"method":"thread/tokenUsage/updated","params":{"threadId":"th","turnId":"tu","tokenUsage":{"total":{"inputTokens":10,"cachedInputTokens":3,"outputTokens":-1,"totalTokens":9007199254740992}}}}
                """;
        ByteArrayOutputStream sent = new ByteArrayOutputStream();
        Supervisor.Outcome result = codexExchange(handshake + usage.replace(":10", ":5") + answer + usage
                + answer.replace("\"tu\"", "\"other\"") + answer.replace("\"ok\"", "\"commentary\"").replace("final_answer","commentary")
                + done.replace("\"th\"", "\"other\"") + done, sent);
        check(result.kind().equals("succeeded") && result.stdout().equals("ok")
                && result.usage().equals(Json.object("inputTokens",10,"cachedInputTokens",3)), "matching Codex answer and latest valid counters");
        List<JsonNode> frames = sent.toString(StandardCharsets.UTF_8).lines().map(Json::parse).toList();
        check(frames.size()==4 && !frames.get(1).has("id") && frames.get(2).at("/params/model").asText().equals("gpt-5.4")
                && frames.get(2).at("/params/sandbox").asText().equals("read-only")
                && !sent.toString(StandardCharsets.UTF_8).contains("private-id")
                && Json.parse(frames.get(3).at("/params/input/0/text").asText()).path("context").has("note"),
                "model goes through thread/start and only input/context reach Codex");
        check(codexExchange(handshake + answer + done, sent).usage() == null, "unreported usage stays absent");
        for (JsonNode info : List.of(Json.value("unauthorized"), Json.object("httpConnectionFailed",Json.object("httpStatusCode",401)))) {
            var denied = Json.object("method","turn/completed","params",Json.object("threadId","th","turn",
                    Json.object("id","tu","status","failed","error",Json.object("codexErrorInfo",info,"message","private-detail"))));
            var failure = NativeOutput.adapt(codexExchange(handshake + denied + "\n", sent), profile("echo",2000,4096,4096,"codex"));
            check("EXECUTOR_HOST_CODEX_AUTH_REQUIRED".equals(failure.code()) && !failure.retryable()
                    && failure.message().contains("login") && !failure.toString().contains("private-detail"),
                    "Codex auth denial gives safe sign-in guidance without retrying the turn");
            ((ObjectNode)denied.get("params")).put("threadId","other");
            check(codexExchange(handshake + denied + "\n" + answer + done, sent)
                    .kind().equals("succeeded"), "foreign denial ignored");
        }
        for (String bad : List.of(handshake + answer, handshake + done, handshake + answer + done.replace(":\"completed\"", ":\"failed\""),
                handshake + answer + done.replace("\"tu\"", "\"wrong\""), handshake.replace("readOnly", "workspaceWrite") + answer + done,
                handshake.replace("\"id\":2", "\"id\":5") + answer + done, handshake + "invalid\n",
                handshake + "{\"id\":9,\"method\":\"item/commandExecution/requestApproval\"}\n" + answer + done,
                "{\"id\":1,\"error\":{\"message\":\"secret\"}}\n")) {
            Supervisor.Outcome failure = codexExchange(bad, sent);
            check(failure.kind().equals("rpc_failed") && !failure.toString().contains("secret"), "fail closed on Codex protocol errors");
        }
        check(codexExchange("x".repeat(4097), sent).kind().equals("output_limit"), "bound unterminated Codex stdout");
        for (boolean ignore : List.of(false,true)) {
            Path ready = root.resolve("ready-" + ignore);
            Path request = root.resolve("interrupt-" + ignore);
            Path script = Files.writeString(root.resolve("server-" + ignore), """
                    #!/bin/sh
                    read -r init
                    echo '%s'
                    read -r initialized
                    read -r thread
                    echo '%s'
                    read -r turn
                    echo '%s'
                    : > '%s'
                    IFS= read -r interrupt || exit 1
                    printf '%%s' "$interrupt" > '%s'
                    %s
                    echo '{"id":4,"result":{}}'
                    echo '{"method":"turn/completed","params":{"threadId":"th","turn":{"id":"tu","status":"interrupted"}}}'
                    """.formatted(handshake.lines().findFirst().orElseThrow(), handshake.lines().skip(2).findFirst().orElseThrow(),
                            handshake.lines().skip(3).findFirst().orElseThrow(), ready, request, ignore ? "exec /bin/sleep 30" : ""));
            check(script.toFile().setExecutable(true), "interrupt fixture");
            HostConfig.Profile peer = new HostConfig.Profile("test", script.toString(), List.of("app-server","--listen","stdio://"),
                    root,Map.of(),Map.of(),5000,4096,4096,4100,"TOKEN",null,null,"codex",true,null,false);
            Supervisor.Outcome stopped = Supervisor.supervise(launcher,peer,Map.of(),Json.object("input","hello"),
                    "gpt-5.4",new Cancellation(),null,root,null,null,() -> Files.exists(ready));
            check("killed".equals(stopped.kind()) && "operator_cancel".equals(stopped.trigger())
                    && Objects.equals(stopped.finalSignal(), ignore ? "SIGTERM" : null), "operator interrupt and fallback " + stopped);
            JsonNode frame = Json.parse(Files.readString(request));
            check(frame.path("id").asInt()==4 && "turn/interrupt".equals(frame.path("method").asText())
                    && frame.path("params").equals(Json.object("threadId","th","turnId","tu")), "interrupt active turn only");
        }
        Path idle = Files.writeString(root.resolve("idle-server"), "#!/bin/sh\nexec /bin/sleep 30\n");
        check(idle.toFile().setExecutable(true), "idle Codex executable");
        HostConfig.Profile profile = new HostConfig.Profile("test", idle.toString(), List.of("app-server","--listen","stdio://"),
                root,Map.of(),Map.of(),5000,4096,4096,4100,"TOKEN",null,null,"codex",true,null,false);
        check(HostConfig.bindingError(profile, Json.object("requestedModelId","gpt-5.4"))==null
                && HostConfig.bindingError(profile, Json.object("requestedModelId","bad;id"))!=null, "validate Codex model without CLI prefix");
        for (boolean cancel : List.of(true,false)) {
            Cancellation signal = new Cancellation();
            Supervisor.Outcome stopped = Supervisor.supervise(launcher,profile,Map.of(),Json.object(),null,signal,
                    Instant.now().plusMillis(200).toString(),root,pid->{if(cancel) signal.cancel();},100);
            check(stopped.kind().equals("killed") && stopped.trigger().equals(cancel?"shutdown":"invocation_deadline"),
                    "cancel or time out blocked App Server");
        }
    }

    static Supervisor.Outcome codexExchange(String frames, ByteArrayOutputStream sent) {
        sent.reset();
        return new CodexAppServer(new ByteArrayInputStream(frames.getBytes(StandardCharsets.UTF_8)), sent, 4096)
                .run(Json.object("input","hello","context",Json.object("note","test"),"invocationId","private-id"), "gpt-5.4", root);
    }

    static void worktreeChecks() throws IOException {
        Path source = Files.createDirectory(root.resolve("repo"));
        Path admin = Files.createDirectories(source.resolve(".git/worktrees/task"));
        Path tree = Files.createDirectory(root.resolve("task"));
        var env = Map.of("TENVYR_CODEX_WRITE_REPO",source.toString());
        check(!io.tenvyr.platform.CodexAccount.permitsWorkerWrite(Map.of(),source.toString())
                && !io.tenvyr.platform.CodexAccount.permitsWorkerWrite(env,tree.toString()),"exact operator allowlist");
        Files.writeString(tree.resolve(".git"),"gitdir: "+admin+"\n");
        Files.writeString(admin.resolve("gitdir"),tree.resolve(".git")+"\n");
        Files.writeString(admin.resolve("commondir"),"../..\n");
        check(CodexSession.linkedWorktree(source,tree),"matching Git registration");
        Files.writeString(admin.resolve("gitdir"),source.resolve(".git")+"\n");
        check(!CodexSession.linkedWorktree(source,tree),"refuse stale registration");
        Files.writeString(tree.resolve(".git"),"gitdir: "+source.resolve(".git")+"\n");
        check(!CodexSession.linkedWorktree(source,tree),"refuse main repository metadata");
    }

    static void doctorChecks() throws Exception {
        Path binary = Files.writeString(root.resolve("codex"), """
            #!/usr/bin/python3 -u
            import json, os, sys
            from pathlib import Path
            assert not {'OPENAI_API_KEY','HTTPS_PROXY','NO_PROXY','SSL_CERT_FILE'}.intersection(os.environ)
            home=Path(os.environ['HOME'])
            if sys.argv[1:] == ['--version']:
                print('codex-cli 0.163.0')
                sys.exit()
            if sys.argv[1:] == ['login','status']:
                print('private-email')
                sys.exit(int((home/'logged-out').exists()))
            assert sys.argv[1:] == ['app-server','--listen','stdio://']
            assert Path.cwd()!=home and not list(Path.cwd().iterdir())
            def send(**fields): print(json.dumps(fields))
            for line in sys.stdin:
                req=json.loads(line)
                method=req['method']
                if method=='initialized': continue
                if method=='initialize': send(id=req['id'],result={})
                elif method=='thread/start':
                    assert req['params']['ephemeral'] and req['params']['sandbox']=='read-only'
                    send(id=req['id'],result=dict(thread=dict(id='th',ephemeral=True),cwd=os.getcwd(),
                        sandbox=dict(type='readOnly',networkAccess=False),approvalPolicy='on-request',approvalsReviewer='user'))
                elif method=='turn/start':
                    with (home/'probes').open('a') as f: print('turn',file=f)
                    send(id=req['id'],result=dict(turn=dict(id='tu')))
                    if (home/'denied').exists():
                        send(method='turn/completed',params=dict(threadId='th',turn=dict(id='tu',status='failed',
                            error=dict(codexErrorInfo='unauthorized',message='private-detail'))))
                    else:
                        send(method='item/completed',params=dict(threadId='th',turnId='tu',item=dict(
                            type='agentMessage',phase='final_answer',text='TENVYR_OK')))
                        send(method='turn/completed',params=dict(threadId='th',turn=dict(id='tu',status='completed')))
                else: raise AssertionError()
            """);
        check(binary.toFile().setExecutable(true),"doctor fixture executable");
        Map<String,String> env=Map.of("HOME",root.toString(),"PATH",root.toString(),"OPENAI_API_KEY","private-key",
                "HTTPS_PROXY","https://user:password@proxy.test","NO_PROXY","host","SSL_CERT_FILE","relative.crt");
        var network = Map.of("HTTPS_PROXY","http://proxy.test:8080","NO_PROXY","localhost","SSL_CERT_FILE","/ca.pem");
        Map<String,String> filtered = new HashMap<>();
        io.tenvyr.platform.CodexAccount.copyNetworkEnv(network,filtered);
        check(network.equals(filtered),"preserve proxy origin and CA");
        Path probes=root.resolve("probes");
        var local=CodexDoctor.check(launcher,env,false);
        check("local_only".equals(local.path("status").asText()) && !Files.exists(probes)
                && !local.toString().contains("private"),"local checks spend no quota and redact identity");
        Files.createFile(root.resolve("logged-out"));
        check("login_required".equals(CodexDoctor.check(launcher,env,true).path("status").asText())
                && !Files.exists(probes),"signed out stays local");
        Files.delete(root.resolve("logged-out"));
        check("live_ok".equals(CodexDoctor.check(launcher,env,true).path("status").asText())
                && Files.readAllLines(probes).size()==1,"single isolated live check");
        Files.createFile(root.resolve("denied"));
        var denied=CodexDoctor.check(launcher,env,true);
        check("auth_required".equals(denied.path("status").asText()) && Files.readAllLines(probes).size()==2
                && !denied.toString().contains("private"),"live auth denial is distinct and redacted");
    }
    static void nativeChecks(){
        for(String kind:List.of("generic-cli","claude","codex","opencode")){NativeOutput.Result direct=nativeResult(kind,"{\"tasks\":[]}");check(direct.success()&&direct.output().path("tasks").isArray(),"Direct JSON "+kind);check(!nativeResult(kind,"not JSON").success(),"Malformed native output "+kind);check(!nativeResult(kind,"").success(),"Empty native output "+kind);}
        String codex="{\"type\":\"thread.started\"}\n{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"{\\\"first\\\":true}\"}}\n{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"{\\\"final\\\":true}\"}}";check(nativeResult("codex",codex).output().path("final").asBoolean(),"Last Codex assistant message");
        String open="{\"type\":\"step_start\"}\n{\"type\":\"text\",\"part\":{\"type\":\"text\",\"text\":\"plain answer\"}}";check(nativeResult("opencode",open).output().path("text").asText().equals("plain answer"),"OpenCode assistant text");
        check(!nativeResult("codex","{\"type\":\"turn.completed\"}").success(),"Missing assistant message rejected");check(!nativeResult("opencode","{\"type\":\"step_finish\"}").success(),"Missing OpenCode text rejected");check(!nativeResult("codex",codex+"\nmalformed").success(),"Malformed trailing JSONL rejected");
        check(nativeResult("claude","{\"result\":\"```json\\n{\\\"ok\\\":true}\\n```\"}").output().path("ok").asBoolean(),"Claude fenced JSON");check(nativeResult("claude","{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}").output().path("text").asText().equals("done"),"Claude content envelope");check(!nativeResult("generic-cli","9007199254740992").success(),"Unsafe native JSON integer rejected");
    }
    static void configChecks(Path repo)throws Exception {
        Map<String,String> env=new HashMap<>(Map.of("EXECUTOR_HOST_ALLOWED_ROOT",root.toString(),"EXECUTOR_HOST_STATE_DIR",root.resolve("state").toString(),"EXECUTOR_HOST_BEARER_TOKEN","token","EXECUTOR_HOST_CALLBACK_KEYS","{\"key\":\"secret\"}","EXECUTOR_HOST_LAUNCHER",launcher.toString()));HostConfig config=HostConfig.parse(env);check(config.agents().isEmpty(),"Dynamic mode");
        ObjectNode value=Json.object("command",Path.of(System.getProperty("java.home"),"bin","java").toString(),"args",Json.array("literal;$(echo x)"),"cwd",root.toString(),"env",Json.object("CHILD","SOURCE"),"secrets",Json.object("PRIVATE","SECRET"),"wallTimeMs",1000,"maxStdoutBytes",1024,"maxStderrBytes",1024,"port",4100,"bearerTokenEnv","EXECUTOR_HOST_BEARER_TOKEN");env.put("SOURCE","allowed");env.put("SECRET","value");env.put("EXECUTOR_HOST_AGENTS",Json.stringify(Json.object("fixture",value)));config=HostConfig.parse(env);check(config.resolvedEnvironment(config.agents().get(0)).equals(Map.of("CHILD","allowed","PRIVATE","value")),"Environment refs resolved only at host");
        HostConfig.Profile profile=config.agents().get(0);check(HostConfig.bindingError(profile,Json.object("invocationId","run","connection",Json.object("connectionId","foreign")))!=null,"Unbound connection rejected");check(HostConfig.bindingError(profile,Json.object("invocationId","run","requestedModelId","model"))!=null,"Unsupported model refused");
        ObjectNode member=Json.object("schemaVersion",1,"workspaceExecutionId","lease","path",root.toString(),"mode","shared","sourceWorkspaceId","workspace","baseHeadSha",null,"baseBranch",null),invocation=Json.object("metadata",Json.object("tenvyr",Json.object("executionWorkspace",member)));check(HostConfig.executionCwd(profile,invocation,root,List.of()).equals(root),"Reserved workspace cwd");member.put("path","relative");rejects(()->HostConfig.executionCwd(profile,invocation,root,List.of()));member.put("path",root.toString());member.put("unknown","escape");rejects(()->HostConfig.workspace(invocation));member.remove("unknown");
        Path outside=Files.createTempDirectory("tenvyr-executor-outside-");try{Path symlink=root.resolve("escape");Files.createSymbolicLink(symlink,outside);member.put("path",symlink.toString());rejects(()->HostConfig.executionCwd(profile,invocation,root,List.of()));check(HostConfig.executionCwd(profile,invocation,root,List.of(outside)).equals(outside.toRealPath()),"Only independently authorized root can permit shared cwd");Files.delete(symlink);}finally{Files.delete(outside);}
        ObjectNode snapshot=Json.object("runtimeKind","codex","cli",Json.object("command",value.get("command"),"args",Json.array(),"cwd",root.toString(),"modelArgvPrefix",Json.array("--model")),"declaredCapabilities",Json.object("structuredResult",Json.object("supported",true)));HostConfig.Profile frozen=config.revisionProfile("runtime",snapshot,"connection",Json.hash(snapshot));check(Supervisor.composeArgv(frozen,"vendor/model").equals(List.of("--model","vendor/model")),"Fixed model argv separation");
        ObjectNode modelInvocation=Json.object("connection",Json.object("connectionId","connection","configHash",Json.hash(snapshot)),"requestedModelId","bad;command");check(HostConfig.bindingError(frozen,modelInvocation)!=null,"Model injection rejected");modelInvocation.put("requestedModelId","vendor/model");check(HostConfig.bindingError(frozen,modelInvocation)==null,"Bound model accepted");
        for(JsonNode invalid:List.of(Json.value(0),Json.value(1.5),Json.value(86400001))){ObjectNode bad=value.deepCopy();bad.set("wallTimeMs",invalid);rejects(()->HostConfig.parseProfile("fixture",bad,env,root));}ObjectNode badCommand=value.deepCopy();badCommand.put("command","relative");rejects(()->HostConfig.parseProfile("fixture",badCommand,env,root));ObjectNode badBinding=value.deepCopy();badBinding.put("connectionId","unpaired");rejects(()->HostConfig.parseProfile("fixture",badBinding,env,root));
    }
    static void realTreeKill(String mode,boolean timeout)throws Exception {Path pidFile=root.resolve(mode+"-pid");AtomicLong leader=new AtomicLong();Supervisor.Outcome outcome=Supervisor.supervise(launcher,profile(mode,2000,65536,65536,"generic-cli",pidFile.toString()),Map.of(),Json.object(),null,new Cancellation(),null,root,leader::set,100);check(Files.exists(pidFile),"Grandchild started for "+mode);long child=Long.parseLong(Files.readString(pidFile));for(int i=0;i<200&&ProcessHandle.of(child).map(ProcessHandle::isAlive).orElse(false);i++)Thread.sleep(10);check(!ProcessHandle.of(child).map(ProcessHandle::isAlive).orElse(false),"Grandchild process group killed for "+mode);check(!ProcessHandle.of(leader.get()).map(ProcessHandle::isAlive).orElse(false),"Session leader reaped");check(timeout?outcome.kind().equals("killed")&&outcome.finalSignal().equals("SIGKILL"):outcome.kind().equals("succeeded"),"Escalation and normal-exit orphan outcomes for "+mode+": "+outcome);}
    static void orphanChecks()throws Exception {Path state=root.resolve("orphan-state");Process orphan=new ProcessBuilder(launcher.toString(),"exec",Path.of(System.getProperty("java.home"),"bin","java").toString(),"-cp",System.getProperty("java.class.path"),FakeProcess.class.getName(),"sleep").start();try{Thread.sleep(100);String start=orphan.toHandle().info().startInstant().orElseThrow().toString();RunState.write(state,"fixture",new RunState.State("old-run",orphan.pid(),start,Instant.now().plusSeconds(10).toString()));check(RunState.read(state,"fixture").pid()==orphan.pid(),"Atomic orphan state");check(RunState.terminate(state,"fixture",launcher,100).equals("old-run"),"Verified orphan terminated");check(orphan.waitFor(2,TimeUnit.SECONDS),"Orphan reaped");}finally{Supervisor.killGroup(launcher,orphan.pid(),"KILL");orphan.destroyForcibly();}
        Process innocent=new ProcessBuilder(launcher.toString(),"exec",Path.of(System.getProperty("java.home"),"bin","java").toString(),"-cp",System.getProperty("java.class.path"),FakeProcess.class.getName(),"sleep").start();try{Thread.sleep(100);RunState.write(state,"fixture",new RunState.State("stale",innocent.pid(),"2000-01-01T00:00:00Z",Instant.now().toString()));check(RunState.terminate(state,"fixture",launcher,0)==null&&innocent.isAlive(),"PID reuse guard refuses stale identity");}finally{Supervisor.killGroup(launcher,innocent.pid(),"KILL");innocent.waitFor();}}
}
