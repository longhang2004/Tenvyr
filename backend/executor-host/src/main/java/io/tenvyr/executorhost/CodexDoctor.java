package io.tenvyr.executorhost;

import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.CodexAccount;
import io.tenvyr.platform.Json;
import io.tenvyr.worker.Cancellation;
import java.io.IOException;
import java.nio.file.*;
import java.util.*;
import java.util.regex.Pattern;

/** Operator-only diagnostic. No HTTP endpoint, workspace, saved session or automatic live probe. */
public final class CodexDoctor {
    private CodexDoctor() {}
    private static final Pattern VERSION = Pattern.compile("codex-cli (\\d+\\.\\d+\\.\\d+(?:-[\\w.-]{1,32})?)");

    public static void main(String[] args) throws Exception {
        if (args.length > 1 || args.length == 1 && !"--live".equals(args[0])) {
            System.err.println("Usage: pnpm codex:check [--live]");
            System.exit(2);
        }
        var result = check(Path.of("backend/executor-host/native/tenvyr-process-launcher").toAbsolutePath(),
                System.getenv(), args.length == 1);
        System.out.println(Json.stringify(result));
        if (!Set.of("local_only","live_ok").contains(result.path("status").asText())) System.exit(1);
    }

    static ObjectNode check(Path launcher, Map<String,String> host, boolean live) throws IOException, InterruptedException {
        ObjectNode report = Json.object("expectedVersion",CodexAccount.APP_SERVER_VERSION,"liveRequested",live);
        Path executable = Arrays.stream(host.getOrDefault("PATH","").split(":")).map(Path::of)
                .filter(Path::isAbsolute).map(p -> p.resolve("codex"))
                .filter(p -> Files.isRegularFile(p) && Files.isExecutable(p)).findFirst().orElse(null);
        if (executable == null) return report.put("status","not_installed");
        if (!Files.isExecutable(launcher)) return report.put("status","build_required");
        Map<String,String> env = new HashMap<>();
        for (String key : List.of("PATH","HOME","USERPROFILE","TMPDIR","SYSTEMROOT"))
            if (host.containsKey(key)) env.put(key,host.get(key));
        CodexAccount.copyNetworkEnv(host,env);
        Path cwd = Files.createTempDirectory("tenvyr-codex-check-").toRealPath();
        try {
            var version = run(launcher,executable,cwd,env,List.of("--version"),false);
            var match = VERSION.matcher(version.stdout().strip());
            if (!"succeeded".equals(version.kind()) || !match.matches()) return report.put("status","version_unknown");
            report.put("version",match.group(1)).put("versionMatches",CodexAccount.APP_SERVER_VERSION.equals(match.group(1)));
            var login = run(launcher,executable,cwd,env,List.of("login","status"),false);
            if (!"succeeded".equals(login.kind()))
                return report.put("status","failed".equals(login.kind()) ? "login_required" : "login_check_failed");
            if (!live) return report.put("status","local_only");
            var result = run(launcher,executable,cwd,env,List.of("app-server","--listen","stdio://"),true);
            return report.put("status",switch (result.kind()) {
                case "succeeded" -> "TENVYR_OK".equals(result.stdout().strip()) ? "live_ok" : "unexpected_response";
                case "auth_required", "output_limit", "spawn_failed" -> result.kind();
                case "killed" -> "timeout";
                default -> "live_failed";
            });
        } finally {
            try (var files = Files.walk(cwd)) {
                for (Path file : files.sorted(Comparator.reverseOrder()).toList()) Files.deleteIfExists(file);
            }
        }
    }

    private static Supervisor.Outcome run(Path launcher, Path exe, Path cwd, Map<String,String> env,
                                           List<String> args, boolean live) throws InterruptedException {
        var profile = new HostConfig.Profile("codex-check",exe.toString(),args,cwd,Map.of(),Map.of(),
                live ? 30000 : 5000,live ? 1048576 : 8192,65536,0,null,null,null,"codex",false,null,false);
        ObjectNode task = Json.object();
        if (live) task.put("input","Connection health test only. Reply exactly TENVYR_OK. Do not use tools or read files.");
        return Supervisor.supervise(launcher,profile,env,task,null,new Cancellation(),null,cwd,null);
    }
}
