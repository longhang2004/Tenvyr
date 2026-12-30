package io.tenvyr.worker;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.*;
import io.tenvyr.platform.Json;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import io.tenvyr.platform.WorkspaceToolSchema;
import java.time.Instant;
import java.util.concurrent.*;

final class WorkspaceTools {
    final WorkspaceToolSchema schema;
    private final URI endpoint;
    final boolean compact;
    private final String account;

    WorkspaceTools(String origin, String enabled) {
        this(origin,enabled,java.util.Map.of());
    }

    WorkspaceTools(String origin, String enabled, java.util.Map<String,String> env) {
        compact = "true".equals(env.get("TENVYR_HARNESS_COMPACTION"));
        account = env.get("TENVYR_HARNESS_MEMORY_ACCOUNT");
        if (!origin.matches("http://127\\.0\\.0\\.1:[1-9][0-9]{0,4}") || URI.create(origin).getPort() > 65535)
            throw new IllegalArgumentException("Workspace tools require a numeric loopback callback origin");
        endpoint = URI.create(origin + "/internal/harness/tools");
        schema = new WorkspaceToolSchema(enabled);
    }

    JsonNode invoke(Worker.Context ctx, Instant deadline, String id, String name, String raw) throws Exception {
        try {
            JsonNode args = Harness.STRICT_JSON.readTree(raw);
            if (!schema.valid(name, args)) throw denied();
            return exchange(ctx,deadline,id,name,args,true);
        } catch (IOException | IllegalArgumentException error) {
            throw denied();
        }
    }

    private JsonNode exchange(Worker.Context ctx,Instant deadline,String id,String name,JsonNode args,boolean poll) throws Exception {
        JsonNode invocation = ctx.invocation;
        ObjectNode body = Json.object("schemaVersion", 1, "invocationId", invocation.get("invocationId"),
            "executionId", invocation.get("executionId"), "callId", id, "tool", name, "arguments", args);
        HttpRequest post = HttpRequest.newBuilder(endpoint).header("Content-Type", "application/json")
            .header("Authorization", "Bearer " + invocation.at("/metadata/tenvyr/harnessGrant").textValue())
            .POST(HttpRequest.BodyPublishers.ofString(Json.stringify(body))).build();
        JsonNode result;
        // Poll only the original call. Each exchange ends before the user decides.
        int reconnects=0;
        do {
            try {
                result = LocalChatModel.send(post, ctx.signal, deadline, poll);
            } catch (java.net.ConnectException interrupted) {
                // A heartbeat may span a control-plane restart. Its own deadline still applies.
                if ((!poll && !"turn_check".equals(name)) || ++reconnects>10) throw interrupted;
                result=null;
            }
            if (result==null) ctx.signal.await(400);
        } while (result==null);
        if (!result.isObject()) throw denied();
        return result;
    }

    JsonNode complete(Worker.Context ctx, Instant deadline, int turn, Harness.Model model, ObjectNode request) throws Exception {
        String id="turn:"+turn;
        var scope = account==null ? Json.object() : Json.object("account",account,"model",request.get("model"));
        JsonNode reservation=exchange(ctx,deadline,id,"turn_start",scope,false);
        int bound=reservation.path("maxTokens").asInt();
        long ms=reservation.path("timeoutMs").asLong();
        if (bound<1 || bound>1024 || ms<1 || ms>120000) throw denied();
        Instant limit=Instant.now().plusMillis(ms);
        request.put("max_tokens",bound);
        Cancellation local=new Cancellation();
        ObjectNode measured=Json.object();
        // No authority is inferred from a successful model reply. The server
        // must still accept the settlement before another tool or turn starts.
        ScheduledExecutorService monitor=Executors.newSingleThreadScheduledExecutor();
        try (var listener=ctx.signal.onCancel(local::cancel)) {
            monitor.scheduleWithFixedDelay(()->{
                try {
                    if (!exchange(ctx,Instant.now().plusSeconds(2),id,"turn_check",Json.object(),false)
                            .path("active").asBoolean()) local.cancel();
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                } catch (Exception stopped) {
                    local.cancel();
                }
            },1,1,TimeUnit.SECONDS);
            // Never append recall to the retained turn history. Each new reservation must authorize it again.
            if (account!=null && reservation.hasNonNull("untrustedProjectMemory")) {
                JsonNode summary=reservation.get("untrustedProjectMemory");
                if (!summary.isObject() || Json.bytes(summary)>512) throw denied();
                request=request.deepCopy();
                ObjectNode user=(ObjectNode)request.at("/messages/1");
                ObjectNode data=(ObjectNode)Json.parse(user.get("content").asText());
                data.set("untrustedProjectMemory",summary);
                user.put("content",Json.stringify(data));
            }
            JsonNode response=model.complete(request,local,limit.isBefore(deadline)?limit:deadline);
            Harness.checkActive(local,deadline);
            JsonNode total=response.at("/usage/total_tokens");
            if (total.isIntegralNumber() && total.canConvertToLong() && total.asLong()>=0) measured.set("tokens",total);
            return response;
        } finally {
            monitor.shutdownNow();
            if (!exchange(ctx,deadline,id,"turn_finish",measured,false).path("settled").asBoolean()) throw denied();
        }
    }

    private static Worker.AgentFailure denied() {
        return new Worker.AgentFailure("HARNESS_TOOL_DENIED", "Workspace tool request denied", false, null);
    }
}
