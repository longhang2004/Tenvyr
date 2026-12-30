package io.tenvyr.control;

import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.control.authority.ContextDomain;
import io.tenvyr.control.runtime.WorkbenchProjectionService;
import java.util.List;
import static io.tenvyr.platform.Json.*;
import static io.tenvyr.control.HarnessWorkspaceIntegrationCheck.expect;

final class EfficiencyProjectionCheck {
    private static ObjectNode attempt(String id, String kind, ObjectNode usage) {
        var evidence = ContextDomain.claimEvidence(object("invocationId",id,
            "harness",object("agent","conn__test","executorKind","http","configHash","private"),
            "startedAt","2025-01-01T00:00:00Z"));
        evidence.set("usage",ContextDomain.reportedUsage(usage));
        return object("invocationId",id,"inputSnapshot",object("role","worker"),
            "executorSnapshot",object("connection",object("runtimeKind",kind),"requestedModelId","m"),
            "efficiency",evidence,"status","SUCCESS");
    }

    static void run() {
        var first=attempt("1","codex",object("inputTokens",100,"cachedInputTokens",25,"cacheWriteTokens",12))
            .put("codexAccountAlias","team").put("primaryUsed",0).put("billedApiUsd",5);
        var other=attempt("2","claude",object("inputTokens",60,"cachedInputTokens",30,"cacheWriteTokens",10))
            .put("estimatedUsd",0.2).put("billedApiUsd",0.15);
        var failed=attempt("3","codex",object("inputTokens",20,"cachedInputTokens",5)).put("status","FAILED");
        var unknown=attempt("4","opencode",object("inputTokens",10,"cachedInputTokens",2));
        var result=WorkbenchProjectionService.aggregateEfficiency(List.of(first,other,first,failed,unknown),false);
        var groups=result.path("usageGroups");
        expect(result.path("attemptCount").asInt()==4 && groups.size()==3,"Mixed providers and duplicate invocation");
        expect(groups.at("/0/inclusiveInputTokens").asInt()==120 && groups.at("/0/uncachedInputTokens").asInt()==90
            && groups.at("/0/cachedInputShare").asDouble()==0.25,"Retries count once, inclusive writes never added twice");
        expect(groups.at("/1/inclusiveInputTokens").asInt()==100 && groups.at("/1/uncachedInputTokens").asInt()==70
            && groups.at("/1/cachedInputShare").asDouble()==0.3,"Separate read and write buckets");
        expect(groups.at("/2/cachedInputShare").isNull() && groups.at("/2/cachedInputTokens").asInt()==2,
            "Unknown semantics retain raw evidence only");
        expect(groups.at("/0/billedApiUsd").isNull() && result.at("/subscriptionQuotas/0/primaryUsed").asInt(-1)==0
            && groups.at("/1/estimatedUsd").asDouble()==0.2 && groups.at("/1/billedApiUsd").asDouble()==0.15,
            "Quota and estimated or billed usage stay separate");
        var missing=attempt("5","codex",object("inputTokens",100));
        var zero=attempt("6","claude",object("inputTokens",0,"cachedInputTokens",0,"cacheWriteTokens",0));
        var invalid=attempt("7","codex",object("inputTokens",8,"cachedInputTokens",9)).put("reportedModel","other");
        var partial=attempt("8","claude",object("inputTokens",5,"cachedInputTokens",4));
        ((ObjectNode)partial.get("inputSnapshot")).put("role","planner");
        var unsafe=attempt("9","claude",object("inputTokens",9007199254740991L,"cachedInputTokens",1,"cacheWriteTokens",0))
            .put("reportedModel","large");
        groups=WorkbenchProjectionService.aggregateEfficiency(List.of(first,missing,zero,invalid,partial,unsafe),true).path("usageGroups");
        expect(groups.size()==5 && groups.at("/0/coverage/cachedInputTokens").asInt()==1
            && groups.at("/0/cachedInputTokens").isNull() && groups.at("/1/cachedInputTokens").asInt(-1)==0,
            "Missing coverage and measured zero");
        for (var group:groups) expect(group.path("cachedInputShare").isNull(),"Unsafe or incomplete denominator");
        expect(!stringify(groups).contains("private"),"No private evidence");
        var turn=attempt("10","codex",object("inputTokens",10,"cachedInputTokens",0)).put("turnMicros",2500);
        turn.set("executorSnapshot",object("agent","tenvyr-harness"));
        var local=WorkbenchProjectionService.aggregateEfficiency(List.of(turn),false).at("/usageGroups/0");
        expect(local.path("estimatedUsd").asDouble()==0.0025 && local.path("billedApiUsd").isNull()
            && "TENVYR_HARNESS_TURN_MICROS".equals(local.path("estimateSource").asText())
            && local.path("cachedInputShare").asDouble(-1)==0,"A turn allowance is an estimate and zero reads are known");
        var partialCost=turn.deepCopy().put("invocationId","11");
        partialCost.remove("turnMicros");
        var incomplete=WorkbenchProjectionService.aggregateEfficiency(List.of(turn,partialCost),false).at("/usageGroups/0");
        expect(incomplete.path("estimatedUsd").isNull() && incomplete.at("/coverage/estimatedUsd").asInt()==1,
            "Do not display a partial estimate as a total");
    }
}
