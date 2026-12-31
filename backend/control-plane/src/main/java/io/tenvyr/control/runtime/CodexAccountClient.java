package io.tenvyr.control.runtime;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.Json;
import java.io.*;
import java.nio.file.Path;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.Consumer;

/** Short-lived stdio sessions. Only the caller's sanitized projection may be persisted. */
final class CodexAccountClient implements AutoCloseable {
    private final Map<String, Session> active = new HashMap<>();
    private final ScheduledThreadPoolExecutor timer = new ScheduledThreadPoolExecutor(2, task -> {
        Thread thread = new Thread(task, "codex-account-timeout");
        thread.setDaemon(true);
        return thread;
    });

    CodexAccountClient() { timer.setRemoveOnCancelPolicy(true); }

    private static RuntimeFailure unavailable() {
        return new RuntimeFailure("CODEX_ACCOUNT_UNAVAILABLE", "Codex account service unavailable");
    }

    private synchronized Session open(String key, String executable, Map<String,String> env) {
        if (active.containsKey(key)) throw new RuntimeFailure("CODEX_LOGIN_IN_PROGRESS", "Login already in progress");
        if (timer.isShutdown() || active.size() >= 8) throw unavailable();
        try {
            var builder = new ProcessBuilder(executable, "app-server")
                    .directory(Path.of(env.get("CODEX_HOME")).toFile())
                    .redirectError(ProcessBuilder.Redirect.DISCARD);
            builder.environment().clear();
            builder.environment().putAll(env);
            Session session = new Session(key, builder.start());
            active.put(key, session);
            session.timeout(20);
            return session;
        } catch (Exception ignored) { throw unavailable(); }
    }

    ObjectNode read(String executable, Map<String,String> env) {
        try (Session session = open("read:"+UUID.randomUUID(), executable, env)) {
            session.initialize();
            return session.snapshot(true);
        } catch (Exception ignored) { throw unavailable(); }
    }

    ObjectNode begin(String connectionId, String executable, Map<String,String> env, Consumer<ObjectNode> onComplete) {
        Session session = open("login:"+connectionId, executable, env);
        try {
            session.initialize();
            JsonNode result = session.call("account/login/start", Json.object("type","chatgptDeviceCode"));
            String url = result.path("verificationUrl").textValue();
            String code = result.path("userCode").textValue();
            session.loginId = result.path("loginId").textValue();
            if (!"chatgptDeviceCode".equals(result.path("type").textValue())
                    || !"https://auth.openai.com/codex/device".equals(url)
                    || code == null || !code.matches("[A-Za-z0-9-]{4,32}")
                    || session.loginId == null || session.loginId.isBlank() || session.loginId.length()>128)
                throw unavailable();
            Instant expiry = Instant.now().plusSeconds(600);
            session.timeout(600);
            Thread watcher = new Thread(() -> session.watch(onComplete), "codex-account-login");
            watcher.setDaemon(true);
            watcher.start();
            return Json.object("flowId",session.flowId,"verificationUrl",url,"userCode",code,"expiresAt",expiry.toString());
        } catch (Exception ignored) {
            session.close();
            throw unavailable();
        }
    }

    void cancel(String connectionId, String flowId) {
        Session session;
        synchronized (this) {
            session = active.get("login:"+connectionId);
            if (session == null || !session.flowId.equals(flowId) || session.closed || session.cancelled)
                throw new RuntimeFailure("CODEX_LOGIN_NOT_FOUND", "Login unavailable");
            session.cancelled = true;
        }
        try {
            session.send(Json.object("id",0,"method","account/login/cancel","params",Json.object("loginId",session.loginId)));
            session.process.waitFor(300, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        catch (IOException ignored) { }
        finally { session.close(); }
    }

    @Override public void close() {
        List<Session> sessions;
        synchronized (this) {
            timer.shutdownNow();
            sessions = List.copyOf(active.values());
        }
        sessions.forEach(Session::close);
    }

    private final class Session implements AutoCloseable {
        final String key, flowId = UUID.randomUUID().toString();
        final Process process;
        final InputStream input;
        ScheduledFuture<?> deadline;
        String loginId;
        boolean cancelled;
        volatile boolean closed;
        int sequence, remaining = 1_048_576;

        Session(String key, Process process) {
            this.key = key;
            this.process = process;
            input = new BufferedInputStream(process.getInputStream());
        }

        synchronized void timeout(int seconds) {
            if (closed || deadline != null && !deadline.cancel(false)) throw unavailable();
            deadline = timer.schedule(this::close, seconds, TimeUnit.SECONDS);
        }

        synchronized void send(ObjectNode message) throws IOException {
            var out = process.getOutputStream();
            out.write(Json.MAPPER.writeValueAsBytes(message));
            out.write('\n');
            out.flush();
        }

        JsonNode receive() throws IOException {
            var line = new ByteArrayOutputStream();
            while (remaining-- > 0) {
                int b = input.read();
                if (b < 0) throw new EOFException();
                if (b == '\n') return Json.MAPPER.readTree(line.toByteArray());
                line.write(b);
            }
            throw unavailable();
        }

        JsonNode call(String method, ObjectNode params) throws IOException {
            send(Json.object("id",++sequence,"method",method,"params",params));
            while (true) {
                JsonNode message = receive();
                if (!message.path("id").equals(Json.value(sequence)) || message.has("method")) continue;
                if (message.has("error") && method.equals("account/rateLimits/read")) return null;
                if (!message.path("result").isObject()) throw unavailable();
                return message.get("result");
            }
        }

        void initialize() throws IOException {
            call("initialize", Json.object("clientInfo",Json.object("name","tenvyr","version","1.0.0")));
            send(Json.object("method","initialized","params",Json.object()));
        }

        ObjectNode snapshot(boolean refreshToken) throws IOException {
            JsonNode account = call("account/read", Json.object("refreshToken",refreshToken)).path("account");
            if (!account.isObject() && !account.isNull()) throw unavailable();
            return Json.object("account",account,"limits",account.isNull() ? null : call("account/rateLimits/read",Json.object()));
        }

        void watch(Consumer<ObjectNode> onComplete) {
            ObjectNode result = null;
            try {
                while (true) {
                    JsonNode message = receive(), params = message.path("params");
                    if (message.path("id").asInt(-1)==0) return;
                    if (!"account/login/completed".equals(message.path("method").textValue())
                            || !loginId.equals(params.path("loginId").textValue())) continue;
                    if (!params.path("success").booleanValue()) return;
                    timeout(20);
                    ObjectNode snapshot = snapshot(false);
                    if (snapshot.path("account").isObject()) result = snapshot;
                    return;
                }
            } catch (Exception ignored) { /* Provider failures may include credentials. */ }
            finally {
                synchronized (CodexAccountClient.this) {
                    if (closed || timer.isShutdown()) result = null;
                    closed = true;
                }
                close();
                if (!cancelled) {
                    try { onComplete.accept(result); }
                    catch (RuntimeException ignored) { /* Keep account details out of thread diagnostics. */ }
                }
            }
        }

        @Override public synchronized void close() {
            synchronized (CodexAccountClient.this) {
                if (active.get(key) != this) return;
                closed = true;
            }
            deadline.cancel(false);
            ProcessBoundary.terminate(process);
            synchronized (CodexAccountClient.this) { active.remove(key,this); }
        }
    }
}
