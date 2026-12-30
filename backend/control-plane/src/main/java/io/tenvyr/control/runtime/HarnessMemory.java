package io.tenvyr.control.runtime;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.*;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.*;
import java.util.function.Function;

/** Operator-curated facts only. Neither a transcript nor a model response is a memory write. */
final class HarnessMemory {
    // ponytail: one typed summary per project. Extend this allowlist for new facts without accepting free text.
    private static final Map<String,Set<String>> FIELDS = Map.of(
        "language", Set.of("java","go","typescript","javascript","python","rust","cpp","mixed"),
        "buildTool", Set.of("maven","gradle","go","pnpm","npm","yarn","cargo","cmake","make","uv"),
        "testRunner", Set.of("junit","go-test","node-test","jest","vitest","pytest","cargo-test","ctest"),
        "indentation", Set.of("tabs","two-spaces","four-spaces"));
    private final Path root;
    private final String account, model, identity;
    private final byte[] authorization;
    private final Function<Db,String> authority;

    HarnessMemory(Path root, Map<String,String> env, String bearer, String secret, Function<Db,String> authority) {
        this.root = root;
        this.authority = authority;
        account = env.get("TENVYR_HARNESS_MEMORY_ACCOUNT");
        model = env.get("TENVYR_HARNESS_MODEL");
        String token = env.getOrDefault("TENVYR_HARNESS_MEMORY_TOKEN","");
        String grant = env.get("TENVYR_HARNESS_GRANT_SECRET");
        if (!token.matches("[!-~]{32,256}") || token.equals(grant) || token.equals(secret) || token.equals(bearer)
                || !account.matches("[A-Za-z0-9_.-]{1,96}") || model == null || model.isBlank())
            throw new IllegalArgumentException("Project memory requires a separate operator token, account and model");
        authorization = ("Bearer " + token).getBytes(StandardCharsets.UTF_8);
        identity = Json.hash(Json.array(account,model,"worker",grant,bearer,secret,token));
    }

    private static boolean valid(JsonNode summary) {
        if (summary == null || !summary.isObject() || summary.isEmpty()) return false;
        for (String key : Json.keys(summary))
            if (!summary.get(key).isTextual() || !FIELDS.getOrDefault(key,Set.of()).contains(summary.get(key).textValue()))
                return false;
        return true;
    }

    Http.Response handle(Db db, Http.Request request) throws IOException {
        String auth = request.header("Authorization");
        if (!request.exchange().getRemoteAddress().getAddress().isLoopbackAddress() || request.header("Origin") != null
                || auth == null || request.exchange().getRequestHeaders().get("Authorization").size() != 1
                || !MessageDigest.isEqual(authorization,auth.getBytes(StandardCharsets.UTF_8))) return denied(403);
        byte[] bytes = request.rawBody();
        if (bytes.length > 1024) return denied(413);
        JsonNode body;
        try {
            body = Json.MAPPER.reader().with(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY).readTree(bytes);
        } catch (IOException e) { return denied(400); }
        if (body == null || !body.isObject()) return denied(400);
        String id = body.path("workspaceId").asText(), action = body.path("action").asText();
        if (!id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
                || !Set.of("enable","inspect","edit","delete","disable").contains(action)
                || (action.equals("edit") ? body.size()!=3 || !valid(body.get("summary")) : body.size()!=2))
            return denied(400);
        return db.transaction(tx -> {
            var project = tx.one("SELECT path FROM workspaces WHERE id=? FOR UPDATE",id);
            if (project == null || !Path.of(Json.text(project,"path")).normalize().startsWith(root)) return denied(404);
            String source = Json.text(project,"path");
            if (action.equals("disable")) {
                forget(tx,id);
                return view(false,null);
            }
            String head = head(source);
            if (head == null) return denied(409);
            String scope = scope(tx,id,source,head);
            var row = current(tx,id,scope);
            if (row == null && action.equals("enable")) {
                tx.execute("INSERT INTO harness_project_memory (\"workspaceId\",\"scopeHash\") VALUES (?,?)",id,scope);
                return view(true,null);
            }
            if (action.equals("edit") || action.equals("delete")) {
                if (row == null) return denied(409);
                JsonNode summary = body.get("summary");
                tx.execute("UPDATE harness_project_memory SET summary=? WHERE \"workspaceId\"=?",summary,id);
                return view(true,summary);
            }
            return view(row!=null,Json.get(row,"summary"));
        });
    }

    private static Http.Response denied(int code) {
        return Http.error(code,"MEMORY_UNAVAILABLE","Project memory unavailable");
    }

    private static Http.Response view(boolean enabled, JsonNode summary) {
        var response = Http.json(200,Json.object("enabled",enabled,"summary",summary));
        return new Http.Response(200,response.bytes(),response.contentType(),Map.of("Cache-Control","no-store"));
    }

    private static void forget(Db tx,String id) {
        tx.execute("DELETE FROM harness_project_memory WHERE \"workspaceId\"=?",id);
    }

    private static ObjectNode current(Db tx,String id,String scope) {
        var row = tx.one("SELECT * FROM harness_project_memory WHERE \"workspaceId\"=? FOR UPDATE",id);
        if (row == null) return null;
        if (scope.equals(Json.text(row,"scopeHash")) && (!row.hasNonNull("summary") || valid(row.get("summary"))))
            return row;
        forget(tx,id);
        return null;
    }

    private String scope(Db tx,String id,String path,String head) {
        return Json.hash(Json.array(identity,id,path,head,authority.apply(tx)));
    }

    private static String head(String path) {
        if (!WorkspaceService.resolveWorkspacePath(path).equals(path)) return null;
        var git = ProcessBoundary.run("git",List.of("--no-replace-objects","rev-parse","--show-toplevel","HEAD"),
            Path.of(path),WorkspaceService.gitEnvironment(),3000,8192);
        if (!Objects.equals(git.status(),0) || git.timedOut() || git.exceeded()) return null;
        String[] lines = git.stdout().split("\n");
        return lines.length == 2 && lines[0].equals(path) && lines[1].matches("[a-f0-9]{40}") ? lines[1] : null;
    }

    JsonNode recall(Db tx, JsonNode row, JsonNode args, WorkspaceExecutionService leases) {
        if (!account.equals(args.path("account").textValue()) || !model.equals(args.path("model").textValue())) return null;
        JsonNode workspace = row.get("workspace"), lease = row.get("lease");
        String id = Json.text(workspace,"workspaceId");
        if (!id.matches("[0-9a-f-]{36}") || !tx.exists("SELECT 1 FROM harness_project_memory WHERE \"workspaceId\"=?",id))
            return null;
        String source = Json.text(lease,"sourcePath");
        if (!tx.exists("SELECT 1 FROM workspaces WHERE id=? AND path=?",id,source)) return null;
        leases.verifyLease(workspace,lease);
        String revision = head(source);
        if (revision == null) return null;
        var memory = current(tx,id,scope(tx,id,source,revision));
        if (memory == null || !memory.hasNonNull("summary") || !revision.equals(Json.text(workspace,"headSha"))
                || !revision.equals(Json.text(lease,"baseHeadSha")) || !revision.equals(head(Json.text(lease,"executionPath"))))
            return null;
        return memory.get("summary");
    }
}
