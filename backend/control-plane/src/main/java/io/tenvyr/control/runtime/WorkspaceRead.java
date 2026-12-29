package io.tenvyr.control.runtime;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.platform.Json;
import java.nio.file.Path;
import java.util.*;

/** Fixed workspace operations. The model cannot supply an executable, environment or cwd. */
final class WorkspaceRead {
    private WorkspaceRead() {}

    static ObjectNode execute(String launcher, JsonNode lease, JsonNode workspace, JsonNode call,
                              java.util.function.BooleanSupplier authorized) {
        Path root = Path.of(Json.text(lease,"executionPath"));
        JsonNode args = call.get("arguments");
        String tool = Json.text(call,"tool");
        if ("search".equals(tool) || "read_file".equals(tool)) return read(launcher,root,tool,args);
        if ("check_patch".equals(tool)) return read(launcher,root,tool,args);
        boolean write = "apply_patch".equals(tool);
        boolean preview = write || "preview_patch".equals(tool);
        if (!preview && !"diff".equals(tool)) throw refused();
        String name = Json.text(args,"path");
        ObjectNode target = Json.object("path",name);
        ObjectNode current = read(launcher,root,"snapshot",target);
        String text = Json.text(current,"text"), sha = Json.text(current,"sha256");
        if (preview && !sha.equals(Json.text(args,"expectedSha256"))) throw refused();
        String base = Json.text(lease,"baseHeadSha");
        String original = null;
        if (base != null && base.matches("[a-f0-9]{40}") && lease.path("sourcePath").equals(workspace.path("repoRoot"))) {
            String entry = git(launcher,root,List.of("ls-tree","-z",base,"--",name));
            if (!entry.matches("(?s)100(644|755) blob [a-f0-9]{40}\\t" + java.util.regex.Pattern.quote(name) + "\\x00"))
                throw refused();
            original = git(launcher,root,List.of("cat-file","blob",entry.substring(12,52)));
            if (original.indexOf('\ufffd') >= 0 || original.chars().anyMatch(c -> Character.isISOControl(c)
                    && c != '\n' && c != '\t' && c != '\r')
                    || (original.contains("-----BEGIN ") && original.contains("PRIVATE KEY-----"))) throw refused();
        } else if (!preview) throw refused();
        if (!sha.equals(Json.text(read(launcher,root,"snapshot",target),"sha256"))) throw refused();
        if (write) {
            if (!"git-worktree".equals(Json.text(lease,"mode")) || !text.equals(original)
                    || !base.equals(git(launcher,root,List.of("rev-parse","HEAD")).strip())
                    || !authorized.getAsBoolean()) throw refused();
            return read(launcher,root,tool,args);
        }
        String before = preview ? text : original;
        String after = preview ? Json.text(args,"text") : text;
        // ponytail: one contiguous hunk for <=8 KiB files. Use a bounded multi-hunk diff for larger patches.
        String[] oldLines = lines(before), newLines = lines(after);
        int start = 0, oldEnd = oldLines.length, newEnd = newLines.length;
        while (start < oldEnd && start < newEnd && oldLines[start].equals(newLines[start])) start++;
        while (oldEnd > start && newEnd > start && oldLines[oldEnd-1].equals(newLines[newEnd-1])) {
            oldEnd--;
            newEnd--;
        }
        return Json.object("path", name, "preview", preview, "changedSinceBase", original == null ? null : !original.equals(text),
            "beforeSha256", Json.sha256(before), "afterSha256", Json.sha256(after), "startLine", start+1,
            "removedLines", oldEnd-start, "addedLines", newEnd-start, "truncated", false,
            "removed", String.join("",Arrays.copyOfRange(oldLines,start,oldEnd)),
            "added", String.join("",Arrays.copyOfRange(newLines,start,newEnd)));
    }

    private static String[] lines(String text) { return text.isEmpty() ? new String[0] : text.split("(?<=\\n)"); }

    private static ObjectNode read(String launcher,Path root,String tool,JsonNode args) {
        String input = Json.stringify(Json.object("root",root.toString(),"tool",tool,"arguments",args));
        var result = ProcessBoundary.run(launcher,List.of("apply_patch".equals(tool) ? "--workspace-apply" : "--workspace-read"),root,Map.of(),5000,49152,input);
        return Json.requireObject(Json.parse(output(result)),"Workspace result");
    }

    private static String git(String launcher, Path root, List<String> operation) {
        var args = new ArrayList<>(List.of("exec","/usr/bin/git","--no-pager","--no-replace-objects","--literal-pathspecs"));
        args.addAll(operation);
        return output(ProcessBoundary.run(launcher,args,root,Map.of("GIT_CONFIG_NOSYSTEM","1","GIT_CONFIG_GLOBAL","/dev/null",
            "GIT_OPTIONAL_LOCKS","0","GIT_TERMINAL_PROMPT","0","GIT_ALLOW_PROTOCOL","","GIT_NO_LAZY_FETCH","1"),3000,8192));
    }

    private static String output(ProcessBoundary.Result result) {
        if (!Objects.equals(0,result.status()) || result.exceeded() || result.timedOut()) throw refused();
        return result.stdout();
    }

    private static RuntimeFailure refused() { return new RuntimeFailure("HARNESS_READ_FAILED","Workspace read refused"); }
}
