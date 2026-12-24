package io.tenvyr.worker;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.*;
import io.tenvyr.platform.Json;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpRequest;
import io.tenvyr.platform.WorkspaceToolSchema;
import java.time.Instant;

final class WorkspaceTools {
    final WorkspaceToolSchema schema;
    private final URI endpoint;

    WorkspaceTools(String origin, String enabled) {
        if (!origin.matches("http://127\\.0\\.0\\.1:[1-9][0-9]{0,4}") || URI.create(origin).getPort() > 65535)
            throw new IllegalArgumentException("Workspace tools require a numeric loopback callback origin");
        endpoint = URI.create(origin + "/internal/harness/tools");
        schema = new WorkspaceToolSchema(enabled);
    }

    JsonNode invoke(Worker.Context ctx, Instant deadline, String id, String name, String raw) throws Exception {
        try {
            JsonNode args = Harness.STRICT_JSON.readTree(raw);
            if (!schema.valid(name, args)) throw denied();
            JsonNode invocation = ctx.invocation;
            ObjectNode body = Json.object("schemaVersion", 1, "invocationId", invocation.get("invocationId"),
                "executionId", invocation.get("executionId"), "callId", id, "tool", name, "arguments", args);
            HttpRequest post = HttpRequest.newBuilder(endpoint).header("Content-Type", "application/json")
                .header("Authorization", "Bearer " + invocation.at("/metadata/tenvyr/harnessGrant").textValue())
                .POST(HttpRequest.BodyPublishers.ofString(Json.stringify(body))).build();
            JsonNode result = LocalChatModel.send(post, ctx.signal, deadline);
            if (!result.isObject()) throw denied();
            return result;
        } catch (IOException | IllegalArgumentException error) {
            throw denied();
        }
    }

    private static Worker.AgentFailure denied() {
        return new Worker.AgentFailure("HARNESS_TOOL_DENIED", "Workspace tool request denied", false, null);
    }
}
