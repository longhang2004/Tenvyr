package io.tenvyr.worker;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.Json;
import java.io.IOException;
import java.net.URI;
import java.net.http.*;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.concurrent.*;

final class LocalChatModel implements Harness.Model {
    private static final HttpClient CLIENT = HttpClient.newBuilder()
            .proxy(HttpClient.Builder.NO_PROXY).followRedirects(HttpClient.Redirect.NEVER).build();
    private final URI endpoint;

    LocalChatModel(int port) {
        if (port < 1 || port > 65535) throw new IllegalArgumentException("Invalid model port");
        endpoint = URI.create("http://127.0.0.1:" + port + "/v1/chat/completions");
    }

    @Override
    public JsonNode complete(ObjectNode request, Cancellation signal, Instant deadline) throws Exception {
        HttpRequest post = HttpRequest.newBuilder(endpoint).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(Json.stringify(request))).build();
        return send(post, signal, deadline);
    }

    static JsonNode send(HttpRequest post, Cancellation signal, Instant deadline) throws Exception {
        return send(post,signal,deadline,false);
    }

    static JsonNode send(HttpRequest post, Cancellation signal, Instant deadline, boolean poll) throws Exception {
        ByteBuffer body = ByteBuffer.allocate(65_536);
        CompletableFuture<Void> rejected = new CompletableFuture<>();
        Harness.checkActive(signal, deadline);
        CompletableFuture<HttpResponse<Void>> pending = CLIENT.sendAsync(post, headers -> {
            String type = headers.headers().firstValue("Content-Type").orElse("").split(";", 2)[0].trim();
            if ((headers.statusCode() != 200 && !(poll && headers.statusCode()==202)) || !"application/json".equalsIgnoreCase(type)) rejected.complete(null);
            return HttpResponse.BodySubscribers.ofByteArrayConsumer(chunk -> chunk.ifPresent(bytes -> {
                if (bytes.length > body.remaining()) rejected.complete(null);
                else body.put(bytes);
            }));
        });
        // Keep the exchange cancellable through the last chunk, including a stalled body.
        try (var registration = signal.onCancel(() -> pending.cancel(true))) {
            CompletableFuture.anyOf(rejected, pending)
                    .get(Duration.between(Instant.now(), deadline).toNanos(), TimeUnit.NANOSECONDS);
            if (rejected.isDone()) throw new IOException();
            JsonNode reply = Harness.STRICT_JSON.readTree(StandardCharsets.UTF_8.newDecoder().decode(body.flip()).toString());
            if (reply == null || reply.isMissingNode()) throw new IOException();
            Harness.checkActive(signal, deadline);
            if (pending.join().statusCode()==202) {
                if (!Json.object("status","pending").equals(reply)) throw new IOException();
                return null;
            }
            return reply;
        } catch (ExecutionException disconnected) {
            Harness.checkActive(signal,deadline);
            if (!rejected.isDone() && disconnected.getCause() instanceof IOException)
                throw new java.net.ConnectException("Local transport interrupted");
            throw new IOException("Invalid local model response");
        } catch (IOException e) {
            Harness.checkActive(signal, deadline);
            throw new IOException("Invalid local model response");
        } finally {
            pending.cancel(true);
        }
    }
}
