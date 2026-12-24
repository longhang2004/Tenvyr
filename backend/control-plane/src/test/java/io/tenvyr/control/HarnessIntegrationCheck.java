package io.tenvyr.control;

import com.fasterxml.jackson.databind.JsonNode;
import com.sun.net.httpserver.HttpServer;
import io.tenvyr.platform.Json;
import io.tenvyr.worker.Harness;
import io.tenvyr.worker.Worker;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import static io.tenvyr.platform.Json.*;

/** Signed HTTP callbacks from the harness through the real control plane and PostgreSQL. */
public final class HarnessIntegrationCheck {
    private static final HttpClient CLIENT=HttpClient.newHttpClient();

    private static JsonNode api(String url,JsonNode body)throws Exception {
        var request=HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(5));
        if(body!=null)request.header("Content-Type","application/json").POST(HttpRequest.BodyPublishers.ofString(stringify(body)));
        var response=CLIENT.send(request.build(),HttpResponse.BodyHandlers.ofString());
        JsonNode value=Json.parse(response.body());
        if(response.statusCode()>=300||!value.path("success").asBoolean())throw new AssertionError(url+" "+value);
        return value.path("data");
    }

    private static JsonNode reply(int turn,JsonNode request){
        JsonNode messages=request.path("messages"),last=messages.path(messages.size()-1);
        var message=object("role","assistant");
        if(turn==2){
            boolean read="tool".equals(last.path("role").asText())&&"read1".equals(last.path("tool_call_id").asText())
                &&last.path("content").asText().contains("file evidence 世界");
            message.put("content",read?"verified":"missing evidence");
        }else{
            var function=object("name",turn==1?"read_file":"apply_patch","arguments","{\"path\":\"README.md\"}");
            message.putNull("content").set("tool_calls",array(object("id","read1","type","function","function",function)));
        }
        return object("choices",array(object("finish_reason",turn==2?"stop":"tool_calls","message",message)),
            "usage",object("prompt_tokens",10,"completion_tokens",3,"total_tokens",13,"prompt_tokens_details",object("cached_tokens",2)));
    }

    public static void main(String[] args)throws Exception {
        HttpServer model=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        AtomicInteger calls=new AtomicInteger();
        model.createContext("/v1/chat/completions",exchange->{
            try(exchange){
                JsonNode request=Json.parse(new String(exchange.getRequestBody().readAllBytes(),StandardCharsets.UTF_8));
                byte[] body=stringify(reply(calls.incrementAndGet(),request)).getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type","application/json");
                exchange.sendResponseHeaders(200,body.length);
                exchange.getResponseBody().write(body);
            }
        });
        model.start();
        try(IntegrationDatabase fixture=new IntegrationDatabase()){
            int port;
            try(var socket=new ServerSocket(0,1,InetAddress.getByName("127.0.0.1"))){port=socket.getLocalPort();}
            String origin="http://127.0.0.1:"+port;
            var env=Map.of("TENVYR_WORKER_TOKEN","test-token","TENVYR_CALLBACK_KEY_ID","test-key","TENVYR_CALLBACK_SECRET","test-secret",
                "TENVYR_CALLBACK_ORIGIN",origin,"TENVYR_ALLOW_INSECURE_HTTP","true","TENVYR_HARNESS_MODEL","local-test",
                "TENVYR_HARNESS_MODEL_PORT",Integer.toString(model.getAddress().getPort()));
            try(Worker worker=Harness.worker(env)){
                int workerPort=worker.start("127.0.0.1",0).getPort();
                var transport=object("kind","http","submitUrl","http://127.0.0.1:"+workerPort+"/v1/runs",
                    "outboundAuthentication",object("type","bearer","tokenEnv","TEST_TOKEN"),
                    "callbackAuthentication",object("keyId","test-key","secretEnv","TEST_SECRET"),"requestTimeoutMs",3000,"maxResponseBytes",65536);
                try(Main control=new Main(fixture.db,Map.of("ORCHESTRATOR_PORT",Integer.toString(port),"HTTP_AGENT_ALLOW_INSECURE","true",
                    "HTTP_AGENT_CALLBACK_BASE_URL",origin,"TEST_TOKEN","test-token","TEST_SECRET","test-secret","GATEWAY_URL","http://127.0.0.1:1",
                    "AGENT_TRANSPORT_CONFIG",stringify(object("tenvyr-harness",transport))))){
                    control.start();
                    var input=object("goal","Check README","files",object("README.md","file evidence 世界"));
                    JsonNode pipeline=api(origin+"/pipelines",object("name","harness-check","steps",array(object("id","read","agent","tenvyr-harness","input",input))));
                    for(String expected:List.of("COMPLETED","FAILED")){
                        JsonNode execution=api(origin+"/executions",object("pipelineId",pipeline.get("id")));
                        String id=execution.path("id").asText();
                        long deadline=System.nanoTime()+Duration.ofSeconds(12).toNanos();
                        do{
                            execution=api(origin+"/executions/"+id,null);
                            if(Set.of("COMPLETED","FAILED").contains(execution.path("status").asText()))break;
                            Thread.sleep(30);
                        }while(System.nanoTime()<deadline);
                        if(!expected.equals(execution.path("status").asText()))throw new AssertionError(execution);
                        var rows=fixture.db.query("SELECT i.status,i.payload FROM result_inbox i JOIN step_attempts a ON a.id=i.\"stepAttemptId\" WHERE a.\"executionId\"=?",id);
                        if(rows.size()!=1||!"APPLIED".equals(rows.get(0).path("status").asText()))throw new AssertionError(rows);
                        JsonNode result=rows.get(0).path("payload");
                        if(expected.equals("COMPLETED")){
                            JsonNode usage=result.path("usage");
                            if(calls.get()!=2||!"verified".equals(execution.path("steps").path(0).path("output").path("answer").asText())
                                ||usage.path("inputTokens").asInt()!=20||usage.path("outputTokens").asInt()!=6
                                ||usage.path("totalTokens").asInt()!=26||usage.path("cachedInputTokens").asInt()!=4)throw new AssertionError(result);
                        }else if(calls.get()!=3||!"failed".equals(result.path("status").asText())||result.hasNonNull("output")
                            ||!"HARNESS_TOOL_DENIED".equals(result.path("error").path("code").asText()))throw new AssertionError(result);
                    }
                }
            }
        }finally{model.stop(0);}
        System.out.println("HarnessIntegrationCheck: signed read and denied patch passed");
    }
}
