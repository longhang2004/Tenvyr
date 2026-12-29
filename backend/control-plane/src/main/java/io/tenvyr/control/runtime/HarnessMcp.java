package io.tenvyr.control.runtime;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.Json;
import java.io.*;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.BooleanSupplier;

/** One trusted, stateless stdio peer. No installation, discovery or caller-controlled argv. */
final class HarnessMcp {
    static final int TIMEOUT_MS=5000;
    private static final String VERSION="2025-06-18";
    private final Path executable;
    private final String binaryHash,server,definition,launcher;
    final String identity;

    HarnessMcp(String launcher,Map<String,String> env) {
        this.launcher=launcher;
        executable=Path.of(env.getOrDefault("TENVYR_MCP_EXECUTABLE",""));
        binaryHash=env.getOrDefault("TENVYR_MCP_SHA256","");
        server=env.getOrDefault("TENVYR_MCP_SERVER","");
        definition=env.getOrDefault("TENVYR_MCP_LOOKUP_SHA256","");
        if (!executable.isAbsolute() || !server.matches("[A-Za-z0-9._-]{1,64}") || !definition.matches("[a-f0-9]{64}")
                || !trusted()) throw new IllegalArgumentException("Pin one trusted MCP lookup server");
        identity=Json.hash(Json.array(VERSION,server,executable.toString(),binaryHash,definition));
    }

    private boolean trusted() {
        try {
            if (!executable.equals(executable.toRealPath()) || !Files.isRegularFile(executable)
                    || !Files.isExecutable(executable) || Files.size(executable)>64*1024*1024) return false;
            MessageDigest sha=MessageDigest.getInstance("SHA-256");
            try (var in=new DigestInputStream(Files.newInputStream(executable),sha)) {
                in.transferTo(OutputStream.nullOutputStream());
            }
            return HexFormat.of().formatHex(sha.digest()).equals(binaryHash);
        } catch (IOException | NoSuchAlgorithmException error) { return false; }
    }

    ObjectNode lookup(JsonNode args,BooleanSupplier active) {
        if (!trusted() || !active.getAsBoolean()) throw unavailable();
        ProcessBuilder builder=new ProcessBuilder(launcher,"exec",executable.toString());
        builder.directory(new File("/")).redirectError(ProcessBuilder.Redirect.DISCARD);
        builder.environment().clear();
        Process process;
        try { process=builder.start(); } catch (IOException e) {throw unavailable();}
        ExecutorService io=java.util.concurrent.Executors.newSingleThreadExecutor();
        long end=System.nanoTime()+TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MS);
        try {
            var in=new BufferedInputStream(process.getInputStream());
            OutputStream out=process.getOutputStream();
            await(io.submit(()->{ initialize(in,out); return null; }),active,end);
            // Initialization may outlive the approval. Keep authority checks on the DB transaction thread.
            if (!active.getAsBoolean() || System.nanoTime()>=end) throw unavailable();
            return await(io.submit(()->call(in,out,args)),active,end);
        } finally {
            io.shutdownNow();
            ProcessBoundary.run(launcher,List.of("signal","KILL",Long.toString(process.pid())),null,Map.of(),1000,256);
            process.destroyForcibly();
        }
    }

    private static <T> T await(Future<T> task,BooleanSupplier active,long end) {
        try {
            for (;;) {
                long left=end-System.nanoTime();
                if (left<=0) throw unavailable();
                try { return task.get(Math.min(left,TimeUnit.MILLISECONDS.toNanos(150)),TimeUnit.NANOSECONDS); }
                catch (TimeoutException polling) { if (!active.getAsBoolean()) throw unavailable(); }
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (ExecutionException e) { throw unavailable(); }
    }

    private void initialize(InputStream in,OutputStream out)throws IOException {
        send(out,Json.object("id",1,"method","initialize","params",Json.object("protocolVersion",VERSION,
            "capabilities",Json.object(),"clientInfo",Json.object("name","tenvyr","version","1"))));
        JsonNode hello=receive(in,1);
        if (!VERSION.equals(hello.path("protocolVersion").textValue()) || !server.equals(hello.at("/serverInfo/name").textValue())
                || !hello.at("/capabilities/tools").isObject() || hello.at("/capabilities/tools/listChanged").asBoolean()) throw unavailable();
        send(out,Json.object("method","notifications/initialized"));
        send(out,Json.object("id",2,"method","tools/list","params",Json.object()));
        JsonNode catalog=receive(in,2),tool=catalog.at("/tools/0");
        JsonNode schema=new io.tenvyr.platform.WorkspaceToolSchema("mcp_lookup").tools().at("/0/function/parameters");
        if (catalog.has("nextCursor") || !catalog.path("tools").isArray() || catalog.path("tools").size()!=1
                || !"lookup".equals(tool.path("name").textValue()) || !schema.equals(tool.get("inputSchema"))
                || !definition.equals(Json.hash(tool)) || !trusted()) throw unavailable();
    }

    private static ObjectNode call(InputStream in,OutputStream out,JsonNode args)throws IOException {
        send(out,Json.object("id",3,"method","tools/call","params",Json.object("name","lookup","arguments",args)));
        JsonNode result=receive(in,3),block=result.at("/content/0");
        if (result.path("isError").asBoolean() || !result.path("content").isArray() || result.path("content").size()!=1
                || !"text".equals(block.path("type").textValue()) || !block.path("text").isTextual()
                || Json.bytes(block.get("text"))>8192) throw unavailable();
        return Json.object("untrustedText",block.get("text"));
    }

    private static void send(OutputStream out,ObjectNode frame)throws IOException {
        out.write((Json.stringify(frame.put("jsonrpc","2.0"))+"\n").getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static JsonNode receive(InputStream in,int id)throws IOException {
        byte[] bytes=new byte[16384];
        for (int i=0;i<bytes.length;i++) {
            int b=in.read();
            if (b<0) throw unavailable();
            if (b!='\n') {bytes[i]=(byte)b;continue;}
            JsonNode frame=Json.MAPPER.reader().with(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY,
                DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readTree(
                    StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes,0,i)).toString());
            if (frame==null || frame.size()!=3 || !"2.0".equals(frame.path("jsonrpc").textValue())
                    || !Json.value(id).equals(frame.get("id")) || !frame.path("result").isObject()) throw unavailable();
            return frame.get("result");
        }
        throw unavailable();
    }

    private static RuntimeFailure unavailable() {return new RuntimeFailure("MCP_UNAVAILABLE","Trusted lookup unavailable");}
}
