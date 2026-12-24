package io.tenvyr.control.runtime;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.*;
import java.time.Instant;
import java.util.*;

/** Local operator device flows. Verification codes never enter command receipts or the database. */
public final class CodexAccounts implements AutoCloseable {
    private final Db db;
    private final RuntimeConnectionService connections;
    private final Map<String,String> env;
    private final CodexAccountClient client = new CodexAccountClient();

    public CodexAccounts(Db db, RuntimeConnectionService connections, Map<String,String> env) {
        this.db = db;
        this.connections = connections;
        this.env = env;
    }

    private String executable() {
        String command = RuntimeOnboardingService.resolveExecutableOnPath("codex",env);
        if (command == null) throw new RuntimeFailure("RUNTIME_NOT_DETECTED","Install Codex CLI first");
        return command;
    }

    private static ObjectNode managed(ObjectNode row) {
        if (row==null || !row.hasNonNull("codexAccount"))
            throw new RuntimeFailure("CONNECTION_NOT_FOUND","Choose an existing managed Codex account or a new alias");
        if ("REVOKED".equals(Json.text(row,"statusState")))
            throw new RuntimeFailure("CONNECTION_REVOKED","Connection revoked");
        return (ObjectNode)row.get("codexAccount");
    }

    private static String id(JsonNode input) {
        String id = input.path("connectionId").textValue();
        RuntimeConnectionService.validateId(id);
        return id;
    }

    public ObjectNode start(JsonNode input) {
        String alias = input.path("alias").asText("");
        if (input.size()!=1 || !alias.matches("[a-z][a-z0-9-]{0,31}") || alias.equals("app-server"))
            throw new RuntimeFailure("PAYLOAD_INVALID","Use a unique lowercase alias of 1 to 32 letters, digits or hyphens starting with a letter");
        String id = "conn:codex-"+alias;
        String executable = executable();
        ObjectNode binding = db.transaction(tx -> {
            ObjectNode row = tx.one("SELECT * FROM runtime_connections WHERE \"connectionId\"=? FOR UPDATE",id);
            ObjectNode account;
            if (row==null) {
                ObjectNode profile = RuntimeProfiles.buildRuntimeConnectionProfile(Json.object("name","Codex · "+alias,
                        "runtimeKind","codex","codexTransport","app-server","executorId","local-host","executable",executable));
                ObjectNode revision = connections.createConnection(tx,id,profile);
                account = Json.object("alias",alias,"profileId",UUID.randomUUID().toString(),"configHash",revision.get("configHash"));
            } else {
                account = managed(row);
                String state = Json.text(CodexAccount.view(row,Instant.now()),"state");
                if (!Set.of("LOGIN_REQUIRED","ACCOUNT_CHANGED").contains(state))
                    throw new RuntimeFailure("CODEX_LOGIN_IN_PROGRESS","This alias already has a login or pending request");
                verifyExecutable(tx,id,executable);
            }
            account.put("generation",UUID.randomUUID().toString()).put("state","LOGIN_PENDING")
                    .put("expiresAt",Instant.now().plusSeconds(620).toString());
            tx.execute("""
                UPDATE runtime_connections SET "codexAccount"=?::jsonb,"statusState"='AUTH_REQUIRED',
                    "statusReasonCode"='auth-required',"updatedAt"=now() WHERE "connectionId"=?
                """,account,id);
            return account;
        });
        CodexAccount profile = new CodexAccount(db,id,binding);
        try {
            ObjectNode flow = client.begin(id,executable,profile.environment(env,true), snapshot -> {
                if (snapshot==null) failed(id,binding);
                else profile.record(snapshot.path("account"),snapshot.path("limits"));
            });
            return flow.put("connectionId",id);
        } catch (RuntimeException e) {
            failed(id,binding);
            if (e instanceof RuntimeFailure failure) throw failure;
            throw new RuntimeFailure("CODEX_ACCOUNT_UNAVAILABLE","Could not prepare the managed Codex profile");
        }
    }

    private static void verifyExecutable(Db tx, String id, String executable) {
        if (!tx.exists("""
            SELECT 1 FROM connection_revisions WHERE "connectionId"=? AND "revisionNumber"=1
              AND profile #>> '{cli,command}'=?
            """,id,executable)) throw new RuntimeFailure("RUNTIME_NOT_DETECTED","The original Codex executable is unavailable");
    }

    private void failed(String id, ObjectNode binding) {
        db.execute("""
            UPDATE runtime_connections SET "codexAccount"=("codexAccount"-'expiresAt') || '{"state":"LOGIN_REQUIRED"}'::jsonb
            WHERE "connectionId"=? AND "codexAccount"->>'generation'=? AND "codexAccount"->>'state'='LOGIN_PENDING'
            """,id,binding.get("generation"));
    }

    public ObjectNode cancel(JsonNode input) {
        String id = id(input);
        ObjectNode account = managed(db.one("SELECT * FROM runtime_connections WHERE \"connectionId\"=?",id));
        client.cancel(id,input.path("flowId").textValue());
        failed(id,account);
        return Json.object("connectionId",id);
    }

    public ObjectNode refresh(JsonNode input) {
        String id = id(input);
        ObjectNode row = db.one("SELECT * FROM runtime_connections WHERE \"connectionId\"=?",id);
        ObjectNode binding = managed(row);
        if (!binding.hasNonNull("identity") || "LOGIN_PENDING".equals(Json.text(binding,"state")))
            throw new RuntimeFailure("CODEX_LOGIN_REQUIRED","Finish signing in to this account first");
        String executable = executable();
        verifyExecutable(db,id,executable);
        CodexAccount profile = new CodexAccount(db,id,binding);
        try {
            ObjectNode snapshot = client.read(executable,profile.environment(env,false));
            profile.record(snapshot.path("account"),snapshot.path("limits"));
        } catch (IllegalStateException e) {
            throw new RuntimeFailure("CODEX_ACCOUNT_UNAVAILABLE","The managed Codex profile is unavailable");
        }
        return Json.object("connectionId",id);
    }

    @Override public void close() { client.close(); }
}
