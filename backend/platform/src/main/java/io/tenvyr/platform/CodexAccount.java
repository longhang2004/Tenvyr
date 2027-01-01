package io.tenvyr.platform;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.file.*;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Instant;
import java.util.*;

/** The connection owns a Codex home. Only identity and bounded provider evidence enter PostgreSQL. */
public final class CodexAccount {
    public static final String APP_SERVER_VERSION = "0.163.0";
    public static final List<String> NETWORK_ENV = List.of("HTTPS_PROXY","NO_PROXY","SSL_CERT_FILE");
    private final Db db;
    private final String id;
    private final ObjectNode binding;

    public CodexAccount(Db db, String id, ObjectNode binding) {
        this.db = db;
        this.id = id;
        this.binding = binding;
    }

    public static CodexAccount forDispatch(Db db, JsonNode ref) {
        String id = Json.text(ref,"connectionId");
        ObjectNode row = db.one("""
            SELECT "codexAccount", "currentRevisionNumber", "statusState"
            FROM runtime_connections WHERE "connectionId"=?
            """,id);
        if (row == null || "REVOKED".equals(Json.text(row,"statusState"))) throw new IllegalStateException();
        if (!row.hasNonNull("codexAccount")) return null;
        ObjectNode account = Json.requireObject(row.get("codexAccount"),"account");
        if (!row.get("currentRevisionNumber").equals(ref.get("revisionNumber"))
                || !ref.path("configHash").equals(account.get("configHash"))
                || !account.hasNonNull("identity") || !usable(account.path("state").asText()))
            throw new IllegalStateException();
        return new CodexAccount(db,id,account);
    }

    /** Both services must opt into the exact canonical source repository, never a parent directory. */
    public static boolean permitsWorkerWrite(Map<String,String> env, String source) {
        String allowed = env.get("TENVYR_CODEX_WRITE_REPO");
        if (allowed == null || !allowed.equals(source)) return false;
        try {
            Path repo = Path.of(source);
            return repo.isAbsolute() && repo.equals(repo.toRealPath()) && Files.isDirectory(repo.resolve(".git"),LinkOption.NOFOLLOW_LINKS);
        } catch (IOException | InvalidPathException e) { return false; }
    }

    /** Match the launcher's allowlist even when a backend is run directly from the shell. */
    public static void copyNetworkEnv(Map<String,String> host, Map<String,String> target) {
        NETWORK_ENV.forEach(target::remove);
        try {
            var proxy = java.net.URI.create(host.getOrDefault("HTTPS_PROXY",""));
            if (("http".equalsIgnoreCase(proxy.getScheme()) || "https".equalsIgnoreCase(proxy.getScheme()))
                    && proxy.getHost()!=null && proxy.getRawUserInfo()==null && proxy.getPort()<=65535
                    && Set.of("","/").contains(proxy.getRawPath())
                    && proxy.getRawQuery()==null && proxy.getRawFragment()==null) {
                target.put("HTTPS_PROXY",proxy.getScheme()+"://"+proxy.getRawAuthority());
                if (host.containsKey("NO_PROXY")) target.put("NO_PROXY",host.get("NO_PROXY"));
            }
        } catch (IllegalArgumentException ignored) { /* Drop malformed proxy URLs. */ }
        String ca = host.get("SSL_CERT_FILE");
        if (ca != null && ca.startsWith("/")) target.put("SSL_CERT_FILE",ca);
    }

    public static boolean usable(String state) {
        return Set.of("READY","RATE_LIMITED","QUOTA_UNKNOWN").contains(state);
    }

    public Map<String,String> environment(Map<String,String> env, boolean provision) {
        try {
            Path home = Path.of(env.get("HOME")).toRealPath();
            String profile = UUID.fromString(binding.path("profileId").asText()).toString();
            Path dir = home.resolve(".tenvyr-codex").resolve(profile);
            if (provision) {
                var privateDir = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------"));
                Files.createDirectories(dir.getParent(),privateDir);
                if (!dir.getParent().equals(dir.getParent().toRealPath())) throw new IOException();
                Files.createDirectories(dir,privateDir);
            }
            if (!dir.equals(dir.toRealPath()) || !Files.isDirectory(dir)) throw new IOException();
            Map<String,String> result = new HashMap<>();
            for (String name : List.of("PATH","TMPDIR","SYSTEMROOT"))
                if (env.containsKey(name)) result.put(name,env.get(name));
            copyNetworkEnv(env,result);
            result.put("HOME", dir.toString());
            result.put("CODEX_HOME", dir.toString());
            return result;
        } catch (IOException | RuntimeException e) {
            throw new IllegalStateException("Managed Codex profile unavailable");
        }
    }

    public static String identity(JsonNode account) {
        String email = account.path("email").textValue();
        if (!"chatgpt".equals(account.path("type").textValue()) || email == null || email.isBlank() || email.length()>320)
            return null;
        return Json.hash(Json.array(System.getProperty("user.name"),email));
    }

    private static ObjectNode window(JsonNode value) {
        JsonNode used = value.path("usedPercent");
        if (!used.isIntegralNumber() || !used.canConvertToInt() || used.intValue()<0 || used.intValue()>100) return null;
        ObjectNode out = Json.object("usedPercent",used.intValue());
        for (String key : List.of("windowDurationMins","resetsAt")) {
            JsonNode n = value.path(key);
            long max = key.equals("resetsAt") ? 253402300799L : 525600;
            if (n.isIntegralNumber() && n.canConvertToLong() && n.longValue()>0 && n.longValue()<=max)
                out.put(key,n.longValue());
        }
        return out;
    }

    /** Absent or unsupported rate-limit evidence must never clear known exhaustion. */
    static String update(ObjectNode next, JsonNode account, JsonNode limits) {
        String identity = identity(account);
        if (identity == null) return "LOGIN_REQUIRED";
        if (next.hasNonNull("identity") && !identity.equals(next.path("identity").textValue())) return "ACCOUNT_CHANGED";
        next.put("identity",identity);
        String plan = account.path("planType").asText("");
        if (plan.matches("[a-zA-Z0-9_-]{1,40}")) next.put("planType",plan);
        else next.remove("planType");
        JsonNode bucket = limits.at("/rateLimitsByLimitId/codex");
        if (!bucket.isObject()) bucket = limits.path("rateLimits");
        if (bucket.hasNonNull("limitId") && !"codex".equals(bucket.path("limitId").textValue()))
            bucket = Json.object();
        boolean limited = bucket.hasNonNull("rateLimitReachedType");
        boolean known = false;
        for (String key : List.of("primary","secondary")) {
            ObjectNode value = window(bucket.path(key));
            if (value == null && next.path(key).path("usedPercent").asInt()>=100) limited = true;
            else if (value == null) next.remove(key);
            else {
                known = true;
                next.set(key,value);
                limited |= value.path("usedPercent").asInt()>=100;
            }
        }
        if (limited || !known && next.path("state").asText().equals("RATE_LIMITED")) return "RATE_LIMITED";
        return known ? "READY" : "QUOTA_UNKNOWN";
    }

    public String record(JsonNode account, JsonNode limits) {
        ObjectNode next = binding.deepCopy();
        String state = update(next,account,limits);
        Instant now = Instant.now();
        next.remove("expiresAt");
        next.put("state",state).put("checkedAt",now.toString());
        boolean available = usable(state);
        int changed = db.execute("""
            UPDATE runtime_connections SET "codexAccount"=?::jsonb, "statusState"=?, "statusReasonCode"=?,
                "statusTestedAt"=?, "updatedAt"=now()
            WHERE "connectionId"=? AND "statusState"<>'REVOKED'
              AND "codexAccount"->>'generation'=? AND "currentRevisionNumber"=1
            """,next, available ? "AVAILABLE" : "AUTH_REQUIRED", available ? "none" : "auth-required",
                now,id,binding.get("generation"));
        if (changed!=1) throw new IllegalStateException("Managed Codex account changed");
        binding.removeAll().setAll(next);
        return state;
    }

    public static ObjectNode view(JsonNode row, Instant now) {
        JsonNode saved = row.path("codexAccount");
        String state = saved.path("state").asText();
        if ("REVOKED".equals(Json.text(row,"statusState"))) state = "REVOKED";
        else if ("LOGIN_PENDING".equals(state) && !now.isBefore(Instant.parse(saved.path("expiresAt").asText())))
            state = "LOGIN_REQUIRED";
        else if (usable(state) && !"RATE_LIMITED".equals(state)
                && !now.isBefore(Instant.parse(saved.path("checkedAt").asText()).plusSeconds(300))) state = "STALE";
        ObjectNode result = Json.object("alias",saved.get("alias"),"state",state);
        for (String field : List.of("planType","checkedAt","primary","secondary"))
            if (saved.hasNonNull(field)) result.set(field,saved.get(field));
        return result;
    }
}
