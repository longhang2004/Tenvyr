package io.tenvyr.executorhost;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.Json;
import io.tenvyr.platform.CodexAccount;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.List;

/** One stdio process per invocation. Only a server-issued session can resume a thread. */
final class CodexAppServer {
    static boolean matches(HostConfig.Profile profile) {
        return "codex".equals(profile.runtimeKind())
                && profile.args().equals(List.of("app-server", "--listen", "stdio://"));
    }

    static boolean acceptsSandbox(JsonNode policy, boolean write) {
        if (!Json.value(false).equals(policy.path("networkAccess"))) return false;
        if (!write) return "readOnly".equals(policy.path("type").textValue());
        return "workspaceWrite".equals(policy.path("type").textValue())
                && Json.array().equals(policy.path("writableRoots"))
                && Json.value(true).equals(policy.path("excludeSlashTmp"))
                && Json.value(true).equals(policy.path("excludeTmpdirEnvVar"));
    }

    private final InputStream fromServer;
    private final OutputStream toServer;
    private int remaining;
    private volatile boolean interrupted;
    private String activeThread, activeTurn;
    private volatile boolean interruptSent;

    CodexAppServer(InputStream stdout, OutputStream stdin, int maxBytes) {
        fromServer = new BufferedInputStream(stdout);
        toServer = stdin;
        remaining = maxBytes;
    }

    Supervisor.Outcome run(JsonNode invocation, String model, Path cwd) {
        return run(invocation, model, cwd, null);
    }

    Supervisor.Outcome run(JsonNode invocation, String model, Path cwd, CodexSession session) {
        return run(invocation,model,cwd,session,null);
    }

    Supervisor.Outcome run(JsonNode invocation, String model, Path cwd, CodexSession session, CodexAccount account) {
        try (toServer) {
            request(1, "initialize", Json.object("clientInfo",
                    Json.object("name", "tenvyr", "title", "Tenvyr", "version", "0.1.0")));
            send(Json.object("method", "initialized", "params", Json.object()));
            boolean resume = session != null && session.resuming();
            boolean write = session != null && session.writable();
            ObjectNode config = Json.object("web_search", "disabled");
            if (write) config.set("sandbox_workspace_write",Json.object("network_access",false,
                    "writable_roots",Json.array(),"exclude_slash_tmp",true,"exclude_tmpdir_env_var",true));
            ObjectNode settings = Json.object("cwd", cwd.toString(),
                    "sandbox", write ? "workspace-write" : "read-only", "approvalPolicy", "on-request", "config",config);
            JsonNode auth = null;
            if (session != null || account != null) {
                auth = request(5, "account/read", Json.object("refreshToken",false)).path("account");
                if (account != null) {
                    JsonNode limits = auth.isObject() ? request(7,"account/rateLimits/read",Json.object()) : Json.object();
                    String state = account.record(auth,limits);
                    if (!CodexAccount.usable(state))
                        throw new CodexSession.Refused("Codex login changed or is missing. Check the account in Runtimes");
                    if ("RATE_LIMITED".equals(state) && !(resume && session.sameInvocation()))
                        return new Supervisor.Outcome("quota_paused",-1,"","","Codex quota exhausted",null,null,null);
                }
                if (session != null) session.identify(auth);
            }
            if (resume) {
                if (session.turnId() == null) throw new CodexSession.Refused("Unconfirmed Codex submission requires review");
                JsonNode previous = request(6, "thread/read", Json.object("threadId",session.threadId(),"includeTurns",true));
                JsonNode last = lastTurn(previous.path("thread"), cwd, session);
                if (session.sameInvocation()) {
                    String answer = null;
                    for (JsonNode item : last.path("items")) if (isAnswer(item)) answer = item.path("text").textValue();
                    return completed(last, answer, null, session);
                }
                if (!"READY".equals(session.state()))
                    throw new CodexSession.Refused("Previous Codex attempt requires review");
                settings.put("threadId", session.threadId());
                model = session.model();
            } else settings.put("ephemeral", session == null);
            if (model != null) settings.put("model", model);
            JsonNode started = request(2, resume ? "thread/resume" : "thread/start", settings);
            if (!cwd.toString().equals(started.path("cwd").textValue())
                    || !started.at("/thread/ephemeral").equals(Json.value(session == null))
                    || session != null && (!started.path("model").isTextual() || started.path("model").asText().isBlank())
                    || !"on-request".equals(started.path("approvalPolicy").textValue())
                    || !"user".equals(started.path("approvalsReviewer").textValue())
                    || !acceptsSandbox(started.path("sandbox"),write)
                    || model != null && !model.equals(started.path("model").textValue())) {
                throw new CodexSession.Refused("Codex did not confirm the requested workspace, model or sandbox policy");
            }
            if (resume) lastTurn(started.path("thread"), cwd, session);
            String threadId = id(started.path("thread"));
            // Keep transport IDs, callback metadata and provider credentials out of model input.
            ObjectNode task = Json.object("input", invocation.get("input"));
            if (invocation.hasNonNull("context")) task.set("context", invocation.get("context"));
            JsonNode input = Json.object("type", "text", "text", Json.stringify(task), "text_elements", Json.array());
            if (interrupted) return failed("Codex cancelled before submission");
            if (session != null) session.submitting(threadId, started.path("model").textValue());
            JsonNode turn = request(3, "turn/start", Json.object("threadId", threadId, "input", Json.array(input)));
            String turnId = id(turn.path("turn"));
            synchronized (this) {
                activeThread = threadId;
                activeTurn = turnId;
                if (interrupted) interrupt();
            }
            if (session != null) session.accepted(turnId);
            return finish(threadId, turnId, session, account, auth);
        } catch (CodexSession.Refused e) {
            if (session != null) session.review();
            return failed(e.getMessage());
        } catch (IOException | IllegalArgumentException e) {
            if (session != null) session.review();
            return remaining < 0
                    ? new Supervisor.Outcome("output_limit", -1, "", "", null, null, null, "stdout", null)
                    : failed("Codex App Server returned invalid or incomplete data");
        }
    }

    synchronized void interrupt() throws IOException {
        interrupted = true;
        if (activeTurn == null || interruptSent) return;
        interruptSent = true;
        send(Json.object("id",4,"method","turn/interrupt","params",
                Json.object("threadId",activeThread,"turnId",activeTurn)));
    }

    private static JsonNode lastTurn(JsonNode thread, Path cwd, CodexSession session) {
        JsonNode turns = thread.path("turns");
        JsonNode last = turns.path(turns.size()-1);
        if (!session.threadId().equals(thread.path("id").textValue())
                || !cwd.toString().equals(thread.path("cwd").textValue())
                || !Json.value(false).equals(thread.get("ephemeral"))
                || !session.turnId().equals(last.path("id").textValue())
                || !"completed".equals(last.path("status").textValue()) || last.hasNonNull("error"))
            throw new CodexSession.Refused("Codex history does not confirm the previous turn. Review the session");
        return last;
    }

    private static boolean isAnswer(JsonNode item) {
        return "agentMessage".equals(item.path("type").textValue())
                && (!item.hasNonNull("phase") || "final_answer".equals(item.path("phase").textValue()));
    }

    private static boolean unauthorized(JsonNode info) {
        if ("unauthorized".equals(info.textValue())) return true;
        for (String type : List.of("httpConnectionFailed", "responseStreamConnectionFailed",
                "responseStreamDisconnected", "responseTooManyFailedAttempts")) {
            if (info.path(type).path("httpStatusCode").intValue() == 401) return true;
        }
        return false;
    }

    private static Supervisor.Outcome completed(JsonNode turn, String answer, JsonNode usage, CodexSession session) {
        String status = turn.path("status").asText();
        boolean success = "completed".equals(status) && !turn.hasNonNull("error") && answer != null && !answer.isBlank();
        if (session != null) {
            String state = success ? "READY" : "interrupted".equals(status) ? "INTERRUPTED" : "FAILED";
            usage = session.terminal(state, usage);
        }
        if ("failed".equals(status) && unauthorized(turn.at("/error/codexErrorInfo")))
            return new Supervisor.Outcome("auth_required", -1, "", "",
                    "Codex rejected the login. Refresh the account in Runtimes or run codex login for a CLI connection.",
                    null, null, null);
        return success ? new Supervisor.Outcome("succeeded", 0, answer, "", null, null, null, null, usage)
                : failed("Codex turn failed, was interrupted or had no final answer");
    }

    private Supervisor.Outcome finish(String threadId, String turnId, CodexSession session,
                                      CodexAccount account, JsonNode auth) throws IOException {
        String answer = null;
        JsonNode usage = null;
        while (true) {
            JsonNode frame = receive();
            if (frame.has("id")) {
                if (interruptSent && Json.value(4).equals(frame.get("id")) && !frame.has("method")
                        && !frame.has("error") && frame.path("result").isObject()) continue;
                throw new CodexSession.Refused("Codex requested an unsupported action or approval");
            }
            JsonNode params = frame.path("params");
            if (account != null && "account/rateLimits/updated".equals(frame.path("method").asText())) {
                account.record(auth,params);
                continue;
            }
            if (!threadId.equals(params.path("threadId").textValue())) continue;
            String method = frame.path("method").asText();
            if (method.equals("turn/completed")) {
                JsonNode turn = params.path("turn");
                if (!turnId.equals(turn.path("id").textValue())) continue;
                Supervisor.Outcome outcome = completed(turn, answer, usage, session);
                // Only a live denial for this turn invalidates the managed login. Replays may predate a new login.
                if (account != null && "auth_required".equals(outcome.kind()))
                    account.record(Json.value(null), Json.object());
                return outcome;
            }
            if (!turnId.equals(params.path("turnId").textValue())) continue;
            if (method.equals("item/completed")) {
                JsonNode item = params.path("item");
                if (isAnswer(item)) answer = item.path("text").textValue();
            } else if (method.equals("thread/tokenUsage/updated")) {
                // Multi-call turns report successive cumulative snapshots.
                usage = usage(params.at("/tokenUsage/total"));
            }
        }
    }

    private static JsonNode usage(JsonNode total) {
        ObjectNode reported = Json.object();
        for (String key : List.of("inputTokens", "cachedInputTokens", "cacheWriteInputTokens",
                "outputTokens", "totalTokens")) {
            JsonNode n = total.path(key);
            if (n.isIntegralNumber() && n.canConvertToLong() && n.longValue() >= 0 && n.longValue() <= 9007199254740991L)
                reported.set(key.equals("cacheWriteInputTokens") ? "cacheWriteTokens" : key, n);
        }
        return reported.isEmpty() ? null : reported;
    }

    private static String id(JsonNode object) throws IOException {
        String value = object.path("id").textValue();
        if (value == null || value.isBlank() || value.length() > 255) throw new IOException();
        return value;
    }

    private JsonNode request(int id, String method, JsonNode params) throws IOException {
        send(Json.object("id", id, "method", method, "params", params));
        while (true) {
            JsonNode frame = receive();
            if (!frame.has("id")) continue;
            if ("account/rateLimits/read".equals(method) && !frame.has("method")
                    && frame.path("id").equals(Json.value(id)) && frame.has("error")) return Json.object();
            if (frame.has("method") || !frame.path("id").equals(Json.value(id))
                    || frame.has("error") || !frame.path("result").isObject()) throw new IOException();
            return frame.get("result");
        }
    }

    private synchronized void send(JsonNode message) throws IOException {
        byte[] bytes = Json.stringify(message).getBytes(StandardCharsets.UTF_8);
        if (bytes.length > 1024 * 1024) throw new IOException();
        toServer.write(bytes);
        toServer.write('\n');
        toServer.flush();
    }

    private JsonNode receive() throws IOException {
        // Count wire bytes before parsing, including ignored notifications and unterminated lines.
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        while (true) {
            int b = fromServer.read();
            if (b < 0 || --remaining < 0) throw new IOException();
            if (b == '\n') break;
            line.write(b);
        }
        JsonNode frame = Json.MAPPER.readTree(line.toByteArray());
        if (frame == null || !frame.isObject() || (!frame.has("id") && !frame.path("method").isTextual()))
            throw new IOException();
        return frame;
    }

    private static Supervisor.Outcome failed(String reason) {
        return new Supervisor.Outcome("rpc_failed", -1, "", "", reason, null, null, null, null);
    }
}
