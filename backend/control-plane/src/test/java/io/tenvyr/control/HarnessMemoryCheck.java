package io.tenvyr.control;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.Db;
import java.net.URI;
import java.net.http.*;
import java.nio.file.Path;
import java.time.Duration;
import java.util.*;
import static io.tenvyr.control.RuntimeIntegrationCheck.*;
import static io.tenvyr.control.HarnessWorkspaceIntegrationCheck.expect;
import static io.tenvyr.platform.Json.*;

/** Real operator requests against the same PostgreSQL project after control-plane restarts. */
final class HarnessMemoryCheck {
    static final String TOKEN = UUID.randomUUID().toString();
    static final ObjectNode SUMMARY = object("language","java","buildTool","maven");
    private static final HttpClient CLIENT = HttpClient.newHttpClient();

    private static JsonNode send(String id,String action,JsonNode summary,String token,int status) throws Exception {
        ObjectNode body=object("workspaceId",id,"action",action);
        if (summary!=null) body.set("summary",summary);
        var post=HttpRequest.newBuilder(URI.create("http://127.0.0.1:"+port+"/internal/harness/memory"))
            .timeout(Duration.ofSeconds(8)).header("Authorization","Bearer "+token).header("Content-Type","application/json")
            .POST(HttpRequest.BodyPublishers.ofString(stringify(body))).build();
        var response=CLIENT.send(post,HttpResponse.BodyHandlers.ofString());
        expect(response.statusCode()==status,action+" expected "+status+" received "+response.statusCode());
        expect(!response.body().contains("private-data"),"No rejected data echoed");
        return parse(response.body());
    }

    private static JsonNode act(String id,String action) throws Exception {
        return send(id,action,null,TOKEN,200);
    }

    private static void save(String id) throws Exception {
        expect(act(id,"enable").path("enabled").asBoolean(),"Explicit opt-in");
        send(id,"edit",SUMMARY,TOKEN,200);
        expect(SUMMARY.equals(act(id,"inspect").get("summary")),"Inspect selected facts");
    }

    static void prepare(String id) throws Exception {
        send(id,"inspect",null,"unauthorized",403);
        expect(!act(id,"inspect").path("enabled").asBoolean(),"Default off");
        send(id,"edit",SUMMARY,TOKEN,409);
        act(id,"enable");
        for (var invalid : List.of(object("transcript","private-data"),object("language","private-data"),
                object("tools",array("apply_patch")),object("credentials","private-data"),object("role","system")))
            send(id,"edit",invalid,TOKEN,400);
        send(id,"edit",object("language","go"),TOKEN,200);
        save(id);
    }

    static void delete(String id) throws Exception {
        expect(act(id,"delete").path("summary").isNull(),"Delete facts");
    }

    static void restart(Db db,Map<String,String> env,String id,Path repo,Path other) throws Exception {
        try (Main service=new Main(db,env)) {
            service.start();
            var empty=act(id,"inspect");
            expect(empty.path("enabled").asBoolean() && empty.path("summary").isNull(),"Deletion survives restart");
            save(id);
            git(other,"init","--initial-branch=main");
            commit(other);
            String another=api("/workbench/commands/create-workspace",object("idempotencyKey","other","name","other",
                "path",other.toString())).at("/result/workspaceId").asText();
            expect(!act(another,"inspect").path("enabled").asBoolean(),"Isolated projects");
            expect(!act(id,"disable").path("enabled").asBoolean() && !db.exists("SELECT 1 FROM harness_project_memory"),
                "Opt-out forgets facts");
            save(id);
            commit(repo);
            expect(!act(id,"inspect").path("enabled").asBoolean(),"New revision invalidates consent");
            save(id);
        }
        Map<String,String> changed=new HashMap<>(env);
        for (String key : List.of("TENVYR_HARNESS_MEMORY_ACCOUNT","TENVYR_HARNESS_GRANT_SECRET","TENVYR_HARNESS_MODEL","TENVYR_POLICY")) {
            changed.put(key,key.equals("TENVYR_POLICY") ? stringify(object("version",2,"rules",array(object(
                "id","deny","actionType","executor_action","effect","DENY")))) : UUID.randomUUID().toString());
            try (Main service=new Main(db,changed)) {
                service.start();
                expect(!act(id,"inspect").path("enabled").asBoolean() && !db.exists("SELECT 1 FROM harness_project_memory"),
                    "Invalidated stale scope on "+key);
                save(id);
            }
        }
    }

    private static void commit(Path repo) throws Exception {
        git(repo,"-c","user.name=Tenvyr","-c","user.email=test@example.invalid","commit","--allow-empty","-m","revision");
    }
}
