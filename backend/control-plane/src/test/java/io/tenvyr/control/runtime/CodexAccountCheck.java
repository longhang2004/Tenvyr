package io.tenvyr.control.runtime;

import java.nio.file.*;
import java.util.Map;
import java.util.concurrent.*;

public final class CodexAccountCheck {
    public static void main(String[] args) throws Exception {
        Path home = Files.createTempDirectory("codex-account-");
        Path stub = home.resolve("codex"), cancelled = home.resolve("cancelled");
        try (var client = new CodexAccountClient()) {
            Files.writeString(stub, """
                #!/usr/bin/python3 -u
                import sys, json, os
                assert sys.argv[1:] == ['app-server']
                assert os.getcwd() == os.environ['CODEX_HOME'] and 'HOME' not in os.environ
                for line in sys.stdin:
                    request = json.loads(line)
                    method = request['method']
                    if method == 'initialized': continue
                    if method == 'initialize': result = {}
                    elif method == 'account/read':
                        assert request['params']['refreshToken'] is ('FINISH' not in os.environ)
                        result = dict(account=dict(type='chatgpt'))
                    elif method == 'account/rateLimits/read': result = dict(rateLimits={})
                    elif method == 'account/login/start':
                        assert request['params']['type'] == 'chatgptDeviceCode'
                        result = dict(type='chatgptDeviceCode', loginId='private', userCode='ABC-123',
                                      verificationUrl='https://auth.openai.com/codex/device')
                    elif method == 'account/login/cancel':
                        assert request['params']['loginId'] == 'private'
                        open('cancelled','w').close()
                        break
                    else: raise AssertionError()
                    print(json.dumps(dict(id=request['id'],result=result)))
                    if method == 'account/login/start':
                        print(json.dumps(dict(method='account/login/completed',params=dict(loginId='other',success=False))))
                        if os.getenv('FINISH'):
                            print(json.dumps(dict(method='account/login/completed',params=dict(loginId='private',success=os.getenv('FINISH')=='yes'))))
                """);
            if (!stub.toFile().setExecutable(true)) throw new AssertionError();
            String executable = stub.toString();
            var env = Map.of("CODEX_HOME",home.toString());
            var expected = client.read(executable,env);
            if (!expected.at("/limits/rateLimits").isObject()) throw new AssertionError();
            var result = new CompletableFuture<Object>();
            var flow = client.begin("one",executable,env,result::complete);
            String id = flow.path("flowId").asText();
            if (flow.toString().contains("private") || id.isBlank()) throw new AssertionError();
            try { client.cancel("other",id); throw new AssertionError(); }
            catch (RuntimeFailure e) { if (!e.code().equals("CODEX_LOGIN_NOT_FOUND")) throw e; }
            client.cancel("one",id);
            if (!Files.exists(cancelled) || result.isDone()) throw new AssertionError();
            client.begin("one",executable,Map.of("CODEX_HOME",home.toString(),"FINISH","yes"),result::complete);
            if (!expected.equals(result.get(5,TimeUnit.SECONDS))) throw new AssertionError();
            var failed = new CompletableFuture<Object>();
            client.begin("one",executable,Map.of("CODEX_HOME",home.toString(),"FINISH","no"),failed::complete);
            if (failed.get(5,TimeUnit.SECONDS) != null) throw new AssertionError();
            var stopped = new CompletableFuture<Object>();
            client.begin("one",executable,env,stopped::complete);
            client.close();
            if (stopped.get(5,TimeUnit.SECONDS) != null) throw new AssertionError();
        } finally {
            Files.deleteIfExists(cancelled);
            Files.deleteIfExists(stub);
            Files.deleteIfExists(home);
        }
    }
}
