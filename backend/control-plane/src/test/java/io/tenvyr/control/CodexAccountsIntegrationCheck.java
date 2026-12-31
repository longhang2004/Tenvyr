package io.tenvyr.control;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.*;
import io.tenvyr.executorhost.HostConfig;
import java.net.*;
import java.net.http.*;
import java.nio.file.*;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.TimeUnit;

/** Real immutable connection/lease authority -> HTTP host -> Go -> native CLI -> signed callbacks/coordinator. */
public final class CodexAccountsIntegrationCheck {
    private static int checks,port;
    private static void check(boolean ok,String label){checks++;if(!ok)throw new AssertionError(label);}
    private static JsonNode api(String path,JsonNode body)throws Exception {
        var request=HttpRequest.newBuilder(URI.create("http://127.0.0.1:"+port+path)).timeout(Duration.ofSeconds(10));
        if(body!=null)request.header("Content-Type","application/json").POST(HttpRequest.BodyPublishers.ofString(Json.stringify(body)));
        var response=HttpClient.newHttpClient().send(request.build(),HttpResponse.BodyHandlers.ofString());check(response.statusCode()<300,"API "+path+" status "+response.statusCode());check(!response.body().contains("@example.invalid"),"private email omitted");
        return Json.parse(response.body());
    }
    public static void main(String[] args)throws Exception {
        Path repo=Path.of(args.length>0?args[0]:".").toAbsolutePath(),root=Files.createTempDirectory("tenvyr-native-authority-").toRealPath(),workspace=Files.createDirectory(root.resolve("source"));
        Path source=Files.createDirectory(root.resolve("mixed"));
        String previousTemp=System.setProperty("java.io.tmpdir",root.toString());
        try(IntegrationDatabase fixture=new IntegrationDatabase()){
            git(source,"init","-q","-b","main");
            Files.writeString(source.resolve("note.txt"),"before");
            git(source,"add","note.txt");
            git(source,"-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","seed");
            int assignedHostPort;
            try(ServerSocket socket=new ServerSocket(0,1,InetAddress.getByName("127.0.0.1"));ServerSocket hostSocket=new ServerSocket(0,1,InetAddress.getByName("127.0.0.1"))){port=socket.getLocalPort();assignedHostPort=hostSocket.getLocalPort();}
            Path stub = Files.writeString(root.resolve("codex"), STUB);
            check(stub.toFile().setExecutable(true),"fixture executable");
            Map<String,String> hostEnv=new HashMap<>(Map.of("HOME",root.toString(),"PATH",root.toString(),"EXECUTOR_HOST_ALLOWED_ROOT",root.toString(),"EXECUTOR_HOST_STATE_DIR",root.resolve("state").toString(),"EXECUTOR_HOST_BEARER_TOKEN","native-token","HTTP_AGENT_CALLBACK_SECRET","native-secret","EXECUTOR_HOST_CALLBACK_ALLOWED_ORIGINS","http://127.0.0.1:"+port,"EXECUTOR_HOST_CALLBACK_ALLOW_INSECURE","true","EXECUTOR_HOST_PORT",Integer.toString(assignedHostPort),"EXECUTOR_HOST_LAUNCHER",repo.resolve("backend/executor-host/native/tenvyr-process-launcher").toString()));
            hostEnv.put("TENVYR_CODEX_WRITE_REPO",source.toString());
            try(io.tenvyr.executorhost.Main host=new io.tenvyr.executorhost.Main(HostConfig.parse(hostEnv),io.tenvyr.executorhost.Main.database(fixture.db))){
                int hostPort=host.start().get(0).address().getPort();
                Map<String,String> env=new HashMap<>(Map.of("HOME",root.toString(),"PATH",root.toString(),"ORCHESTRATOR_PORT",Integer.toString(port),"HTTP_AGENT_ALLOW_INSECURE","true","HTTP_AGENT_CALLBACK_BASE_URL","http://127.0.0.1:"+port,"EXECUTOR_HOST_BEARER_TOKEN","native-token","HTTP_AGENT_CALLBACK_SECRET","native-secret","LOCAL_EXECUTOR_HOST_URL","http://127.0.0.1:"+hostPort+"/v1/runs","GATEWAY_URL","http://127.0.0.1:1"));
                env.put("TENVYR_CODEX_WRITE_REPO",source.toString());
                try(Main control=new Main(fixture.db,env)){
                    control.start();
                    for (String alias : List.of("personal","work")) {
                        JsonNode login = api("/workbench/codex/accounts/start",Json.object("alias",alias));
                        check(login.path("connectionId").asText().equals("conn:codex-"+alias)
                                && !login.path("flowId").asText().isBlank(),"named device flow");
                        awaitState(alias,"READY");
                    }
                    Files.createFile(root.resolve("limited"));
                    refresh("RATE_LIMITED");
                    run(fixture,root,workspace,false);
                    // The second planner discovers exhaustion at dispatch, after a successful last check.
                    Files.createFile(root.resolve("limited"));
                    run(fixture,root,source,true);
                    check(Files.readString(source.resolve("note.txt")).equals("before"),"original checkout untouched");
                    Files.createFile(root.resolve("unauthorized"));
                    start(Files.createDirectory(root.resolve("denied")),false,"accounts-denied");
                    awaitState("personal","LOGIN_REQUIRED");
                    check(Files.readAllLines(root.resolve("turns")).size()==1,"denied turn sent once");
                    refresh("READY");
                    Files.createFile(root.resolve("changed"));
                    refresh("ACCOUNT_CHANGED");
                    JsonNode cards = api("/workbench/connections",null).path("cards");
                    check(!cards.toString().contains("identity") && !cards.toString().contains("profileId")
                            && !cards.toString().contains("TEST-123"), "connection cards contain only public fields");
                    Files.delete(root.resolve("changed"));
                    refresh("READY");
                    api("/connections/conn:codex-personal/revoke",Json.object("idempotencyKey","revoke-personal"));
                    awaitState("personal","REVOKED");
                }
            }
        }finally{System.setProperty("java.io.tmpdir",previousTemp);try(var paths=Files.walk(root)){for(Path path:paths.sorted(Comparator.reverseOrder()).toList())Files.delete(path);}}
        System.out.println("CodexAccountsIntegrationCheck: "+checks+" checks passed");
    }

    private static void git(Path cwd,String... args) throws Exception {
        List<String> command = new ArrayList<>(List.of("git","-C",cwd.toString()));
        command.addAll(List.of(args));
        check(new ProcessBuilder(command).inheritIO().start().waitFor()==0,"Git fixture setup");
    }

    private static void awaitState(String alias,String state) throws Exception {
        for (int i=0;i<80;i++) {
            for (JsonNode card : api("/workbench/connections",null).path("cards"))
                if (alias.equals(card.at("/codexAccount/alias").asText()) &&
                        state.equals(card.at("/codexAccount/state").asText())) return;
            Thread.sleep(50);
        }
        throw new AssertionError(alias+" did not reach "+state);
    }

    private static void refresh(String expected) throws Exception {
        api("/workbench/codex/accounts/refresh",Json.object("connectionId","conn:codex-personal"));
        awaitState("personal",expected);
    }

    private static JsonNode start(Path workspace,boolean mixed,String key) throws Exception {
        var personal = Json.object("kind","connection","name","conn:codex-personal");
        var work = Json.object("kind","connection","name","conn:codex-work");
        var config = Json.object("schemaVersion",1,"roleIsolation",true,"planner",mixed?work:personal,
                "verifier",personal,"allowedWorkers",Json.array(personal),"allowedExecutors",Json.array("local-host"),
                "maxIterations",1,"maxWorkersPerIteration",1,"maxTotalWorkers",1,"loopDeadlineMs",60000);
        return api("/workbench/commands/start-team-run",Json.object("idempotencyKey",key,
                "goal","coordinate a fixture task","workspace",Json.object("path",workspace.toString()),"config",config,
                "executionIsolation",mixed ? "git-worktree" : "shared",
                "codexSession",mixed ? Json.object("consent",true,"retentionHours",1,"workerWrite",true)
                                    : Json.object("consent",true,"retentionHours",1))).path("result");
    }

    private static void run(IntegrationDatabase fixture,Path root,Path workspace,boolean mixed) throws Exception {
        JsonNode receipt = start(workspace,mixed,"accounts-"+mixed);
        String execution = receipt.path("executionId").asText();
        check(!execution.isBlank(),"run admitted");
        Path turns = root.resolve("turns");
        {
            JsonNode paused = Json.array();
            for (int i=0;i<100 && paused.isEmpty();i++) {
                Thread.sleep(100);
                paused = api("/workbench/executions/"+execution,null).path("quotaPaused");
            }
            String account = mixed ? "work" : "personal";
            check(paused.equals(Json.array("conn:codex-"+account)), "quota pause for "+account+" "+
                    fixture.db.query("SELECT status,error FROM step_attempts WHERE \"executionId\"=?",execution));
            Thread.sleep(1000);
            check(!Files.exists(turns) && fixture.db.one("SELECT count(*) n FROM dispatch_outbox WHERE invocation->>'executionId'=?",execution)
                    .path("n").asInt()==(mixed ? 1 : 0), "no turn or repeated dispatch while rate limited");
            Files.delete(root.resolve("limited"));
            api("/workbench/codex/accounts/refresh",Json.object("connectionId","conn:codex-"+account));
            awaitState(account,"READY");
        }
        long deadline = System.nanoTime()+TimeUnit.SECONDS.toNanos(30);
        ObjectNode run;
        do {
            run = fixture.db.one("SELECT * FROM coordination_runs WHERE id=?",receipt.get("runId"));
            if (Set.of("ACCEPTED","FAILED","LIMIT_REACHED").contains(run.path("phase").asText())) break;
            Thread.sleep(100);
        } while (System.nanoTime()<deadline);
        check("ACCEPTED".equals(run.path("phase").asText()),"team phase "+run.path("phase")+" "+
                fixture.db.query("SELECT status,error FROM step_attempts WHERE \"executionId\"=?",execution));
        Set<String> roles = new HashSet<>(), threads = new HashSet<>();
        for (JsonNode entry : run.at("/codexSessions/entries")) {
            roles.add(entry.path("role").asText());
            threads.add(entry.path("threadId").asText());
        }
        check(roles.equals(Set.of("planner","worker","verifier")) && threads.size()==3 && !threads.contains(""),
                "separate persistent role threads");
        for (JsonNode attempt : api("/workbench/executions/"+execution,null).path("attempts")) {
            String alias = mixed && attempt.path("stepId").asText().startsWith("planner-") ? "work" : "personal";
            check(alias.equals(attempt.path("codexAccountAlias").asText()), "attempt shows selected account");
        }
        if (mixed) {
            var diff=api("/workbench/executions/"+execution+"/diff",null);
            check(diff.path("known").asBoolean() && diff.path("files").size()==1
                    && "note.txt".equals(diff.at("/files/0/path").asText()),"worker diff visible for review");
            check(Files.readString(root.resolve("verified")).equals("after"),"read-only verifier checked worker output");
        }
        var homes = Files.readAllLines(turns);
        check(homes.size()==3 && homes.get(1).equals(homes.get(2)) && homes.get(0).equals(homes.get(1))!=mixed,
                "account homes follow role selection");
        Files.delete(turns);
    }

    private static final String STUB = """
        #!/usr/bin/python3 -u
        import json, os, sys, uuid
        from pathlib import Path
        if sys.argv[1:] == ['--version']:
            print('codex-cli 0.163.0')
            sys.exit()
        if sys.argv[1:] == ['login','status']:
            print('Logged in using ChatGPT')
            sys.exit()
        home = Path(os.environ['CODEX_HOME'])
        root = Path(__file__).parent
        assert sys.argv[1] == 'app-server' and home == Path.home() and home.parent == root/'.tenvyr-codex'
        def emit(**fields): print(json.dumps(fields))
        for line in sys.stdin:
            req = json.loads(line)
            method, p = req['method'], req.get('params',{})
            if method == 'initialized': continue
            if method == 'initialize': result = {}
            elif method == 'account/login/start':
                assert p['type'] == 'chatgptDeviceCode'
                result = dict(type=p['type'],loginId='internal',userCode='TEST-123',verificationUrl='https://auth.openai.com/codex/device')
            elif method == 'account/read':
                name = 'changed' if (root/'changed').exists() else home.name
                result = dict(account=dict(type='chatgpt',email=name+'@example.invalid',planType='plus'))
            elif method == 'account/rateLimits/read':
                result = dict(rateLimits=dict(primary=dict(usedPercent=100 if (root/'limited').exists() else 5)))
            elif method == 'thread/start':
                assert p['ephemeral'] is False
                writable = p['sandbox']=='workspace-write'
                policy = dict(type='readOnly',networkAccess=False)
                if writable:
                    assert Path.cwd()!=root/'mixed' and (Path.cwd()/'.git').is_file()
                    assert p['config']['sandbox_workspace_write']==dict(writable_roots=[],network_access=False,
                        exclude_slash_tmp=True,exclude_tmpdir_env_var=True)
                    policy = dict(type='workspaceWrite',networkAccess=False,writableRoots=[],
                        excludeSlashTmp=True,excludeTmpdirEnvVar=True)
                thread = str(uuid.uuid4())
                result = dict(thread=dict(id=thread,ephemeral=False),cwd=p['cwd'],model=p.get('model','fixture'),
                    approvalPolicy='on-request',approvalsReviewer='user',sandbox=policy)
            elif method == 'turn/start':
                assert p['threadId'] == thread
                with (root/'turns').open('a') as f: print(home.name,file=f)
                task = json.loads(p['input'][0]['text'])['input']
                if writable:
                    assert not task.get('role') in ('planner','verifier')
                    Path('note.txt').write_text('after')
                if task.get('role') == 'planner':
                    answer = dict(schemaVersion=1,iterationNumber=task['iterationNumber'],baseRevision=task['planRevision'],
                        reason='fixture plan',tasks=[dict(taskId='fixture-work',agent='conn__codex-personal',
                        connectionId='conn:codex-personal',input={},required=True,reason='fixture work')])
                elif task.get('role') == 'verifier':
                    if Path('note.txt').exists():
                        assert not writable and Path('note.txt').read_text()=='after'
                        (root/'verified').write_text('after')
                    ctx = task['context']
                    answer = dict(schemaVersion=1,iterationId=ctx['iterationId'],iterationNumber=ctx['iterationNumber'],
                        action='ACCEPT',reason='verified',evidenceRefs=[])
                else: answer = dict(done=True)
                turn = str(uuid.uuid4())
                result = dict(turn=dict(id=turn))
            else: raise AssertionError(method)
            emit(id=req['id'],result=result)
            if method == 'account/login/start':
                emit(method='account/login/completed',params=dict(loginId='internal',success=True))
            if method == 'turn/start':
                if (root/'unauthorized').exists():
                    emit(method='turn/completed',params=dict(threadId=thread,turn=dict(id=turn,status='failed',
                        error=dict(codexErrorInfo='unauthorized',message='private-detail'))))
                    continue
                emit(method='item/completed',params=dict(threadId=thread,turnId=turn,item=dict(type='agentMessage',text=json.dumps(answer))))
                emit(method='turn/completed',params=dict(threadId=thread,turn=dict(id=turn,status='completed')))
        """;
}
