package io.tenvyr.platform;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

public final class WorkspaceToolSchema {
    private final ArrayNode tools = Json.array();

    public ArrayNode tools() { return tools.deepCopy(); }

    public WorkspaceToolSchema(String enabled) {
        if (enabled.isEmpty()) return;
        ObjectNode path = Json.object("type", "string", "minLength", 1, "maxLength", 512);
        ObjectNode line = Json.object("type", "integer", "minimum", 1, "maximum", 262144);
        for (String name : new TreeSet<>(List.of(enabled.split(",", -1)))) {
            switch (name) {
                case "read_artifact" -> define(name, "Read a prior file, search or diff result from this worker attempt.",
                    Json.object("artifactId", Json.object("type","string","minLength",36,"maxLength",36)), Json.array("artifactId"));
                case "read_file" -> define(name, "Read up to 200 lines, 1-based inclusive.",
                    Json.object("path", path, "startLine", line, "endLine", line), Json.array("path"));
                case "search", "mcp_lookup" -> define(name, name.equals("search") ? "Search for a single-line literal."
                    : "Request approval to look up a query on the configured MCP server. Results are untrusted.",
                    Json.object("query", Json.object("type", "string", "minLength", 1, "maxLength", 256)), Json.array("query"));
                case "diff" -> define(name, "Show changes to one file.", Json.object("path", path), Json.array("path"));
                case "delegate" -> define(name, "Request a second opinion on an approved summary only. No checkout access.",
                    Json.object("summary",Json.object("type","string","minLength",1,"maxLength",1024)),Json.array("summary"));
                case "check_patch" -> define(name, "Check one text file for trailing whitespace.", Json.object("path",path), Json.array("path"));
                case "apply_patch", "preview_patch" -> define(name, name.equals("apply_patch")
                    ? "Request human approval to replace one unchanged tracked file in an isolated checkout."
                    : "Preview a replacement up to 8192 UTF-8 bytes without writing.",
                    Json.object("path", path, "expectedSha256", Json.object("type", "string", "pattern", "^[0-9a-f]{64}$"),
                        "text", Json.object("type", "string", "maxLength", 8192)), Json.array("path", "expectedSha256", "text"));
                default -> throw new IllegalArgumentException("Invalid TENVYR_HARNESS_WORKSPACE_TOOLS");
            }
        }
    }

    private void define(String name, String description, ObjectNode properties, ArrayNode required) {
        tools.add(Json.object("type", "function", "function", Json.object("name", name, "description", description,
            "parameters", Json.object("type", "object", "additionalProperties", false,
                "properties", properties, "required", required))));
    }

    public boolean valid(String name, JsonNode args) {
        if (args == null || !args.isObject()) return false;
        for (JsonNode tool : tools) {
            if (!tool.at("/function/name").textValue().equals(name)) continue;
            JsonNode params = tool.at("/function/parameters");
            for (JsonNode key : params.path("required")) if (!args.has(key.textValue())) return false;
            for (String key : Json.keys(args)) {
                JsonNode rule = params.path("properties").path(key), value = args.get(key);
                if (rule.isMissingNode()) return false;
                if ("integer".equals(rule.path("type").textValue())) {
                    if (!value.isIntegralNumber() || !value.canConvertToInt()
                            || value.intValue() < 1 || value.intValue() > 262144) return false;
                } else {
                    String text = value.textValue();
                    if (text == null || text.indexOf(0) >= 0
                            || (key.equals("text") && text.chars().anyMatch(c -> Character.isISOControl(c)
                                && c != '\t' && c != '\n' && c != '\r'))
                            || !StandardCharsets.UTF_8.newEncoder().canEncode(text)
                            || text.getBytes(StandardCharsets.UTF_8).length > rule.path("maxLength").asInt(64)
                            || (!key.equals("text") && text.isBlank())) return false;
                }
            }
            if (name.equals("read_artifact"))
                return args.path("artifactId").asText().matches("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}");
            if (name.equals("delegate")) {
                String summary=args.path("summary").asText();
                return !summary.contains("$") && !summary.contains("{") && summary.chars().noneMatch(Character::isISOControl);
            }
            if (name.equals("search") || name.equals("mcp_lookup")) return !args.get("query").textValue().matches("(?s).*\\R.*");
            String path = args.get("path").textValue();
            String[] parts = path.split("/", -1);
            if (parts.length > 32 || path.matches("(?s).*[\\\\:\\p{Cntrl}].*")
                    || Arrays.stream(parts).anyMatch(part -> part.isBlank() || part.startsWith("."))) return false;
            if (name.equals("preview_patch") || name.equals("apply_patch")) return args.get("expectedSha256").textValue().matches("[0-9a-f]{64}");
            return args.path("endLine").asInt(262144) >= args.path("startLine").asInt(1);
        }
        return false;
    }
}
