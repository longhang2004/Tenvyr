package io.tenvyr.control.runtime;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.*;
import io.tenvyr.control.authority.BudgetDomain;
import java.math.BigDecimal;
import java.util.*;
import static io.tenvyr.platform.Json.*;

/** Display-only measurements. A group never combines incompatible input counters. */
final class EfficiencyMetrics {
    private record Key(String role, String provider, String model, String modelSource) {}
    private final Map<Key,Group> groups = new LinkedHashMap<>();
    private final Map<String,ObjectNode> quotas = new LinkedHashMap<>();

    private static String model(JsonNode value) {
        String id=value.asText("");
        return value.isTextual() && id.matches("[A-Za-z0-9][A-Za-z0-9._/@:+-]{0,255}") ? id : null;
    }

    void add(ObjectNode row, ObjectNode view) {
        var snapshot=row.path("executorSnapshot");
        String role=row.at("/inputSnapshot/role").asText("");
        if (!Set.of("planner","worker","verifier").contains(role)) role="step";
        String provider=snapshot.at("/connection/runtimeKind").asText("");
        if (!RuntimeConnectionService.KINDS.contains(provider)) provider="unknown";
        boolean harness="tenvyr-harness".equals(snapshot.path("agent").textValue()) && !snapshot.hasNonNull("connection");
        if (harness) provider="local-chat";
        String observed=model(row.at("/result/observedModelId"));
        if (observed==null) observed=model(row.path("reportedModel"));
        String requested=model(snapshot.path("requestedModelId"));
        var key=new Key(role,provider,observed!=null?observed:requested,
            observed!=null?"observed":requested==null?"unknown":"requested");
        boolean managed=row.hasNonNull("codexAccountAlias");
        if (managed) {
            String alias=row.get("codexAccountAlias").asText();
            var quota=object("alias",alias,"checkedAt",get(row,"quotaCheckedAt"));
            for (String field:List.of("primaryUsed","secondaryUsed")) {
                JsonNode n=row.path(field);
                quota.set(field,n.isIntegralNumber() && n.canConvertToInt() && n.asInt()>=0 && n.asInt()<=100 ? n : null);
            }
            quotas.put(alias,quota);
        }
        groups.computeIfAbsent(key,Group::new).add(row,view,managed);
    }

    void project(ObjectNode aggregate) {
        ArrayNode out=aggregate.putArray("usageGroups");
        groups.values().forEach(g -> out.add(g.summary()));
        aggregate.set("subscriptionQuotas",value(quotas.values()));
    }

    private static final class Group {
        final Key key;
        final String semantics;
        final ObjectNode coverage=object("inputTokens",0,"cachedInputTokens",0,"cacheWriteTokens",0,
            "outputTokens",0,"compatible",0,"billedApiUsd",0,"estimatedUsd",0);
        int attempts;
        long inclusive, reads, writes, output;
        BigDecimal billed=BigDecimal.ZERO, estimate=BigDecimal.ZERO;
        String estimateSource;

        Group(Key key) {
            this.key=key;
            semantics=switch(key.provider) {
                case "local-chat","codex" -> "inclusive";
                case "claude" -> "separate";
                default -> "unknown";
            };
        }

        void count(String key) { coverage.put(key,coverage.path(key).asInt()+1); }
        boolean complete(String field) { return coverage.path(field).asInt()==attempts; }

        long tokens(ObjectNode view,String field) {
            if (view==null || !view.path("usageReported").asBoolean() || !view.hasNonNull(field)) return -1;
            count(field);
            return view.get(field).longValue();
        }

        static boolean amount(JsonNode n) {
            return n.isNumber() && Double.isFinite(n.doubleValue()) && n.doubleValue()>=0 && n.doubleValue()<=BudgetDomain.MAX;
        }

        void add(ObjectNode row,ObjectNode view,boolean managed) {
            attempts++;
            long in=tokens(view,"inputTokens"), read=tokens(view,"cachedInputTokens"),
                write=tokens(view,"cacheWriteTokens"), out=tokens(view,"outputTokens");
            if (read>=0) reads+=read;
            if (write>=0) writes+=write;
            if (out>=0) output+=out;
            // Native Claude input excludes both cache buckets. A missing write count is not a zero.
            if (in>=0 && read>=0) {
                long total=switch(semantics) {
                    case "inclusive" -> in;
                    case "separate" -> write>=0 ? in+read+write : -1;
                    default -> -1;
                };
                if (total>=read && total<=BudgetDomain.MAX) {
                    count("compatible");
                    inclusive+=total;
                }
            }
            // Signed result metadata can report a bill. The budget contract treats usage.costUsd as an estimate.
            if (!managed && amount(row.path("billedApiUsd"))) {
                billed=billed.add(row.get("billedApiUsd").decimalValue());
                count("billedApiUsd");
            }
            boolean reported=amount(row.path("estimatedUsd"));
            if (reported || amount(row.path("turnMicros"))) {
                String source=reported?"usage.costUsd":"TENVYR_HARNESS_TURN_MICROS";
                estimateSource=estimateSource==null || estimateSource.equals(source) ? source : "mixed";
                estimate=estimate.add(reported?row.get("estimatedUsd").decimalValue():row.get("turnMicros").decimalValue().movePointLeft(6));
                count("estimatedUsd");
            }
        }

        private BigDecimal total(String field, BigDecimal value) {
            return complete(field) && value.compareTo(BigDecimal.valueOf(BudgetDomain.MAX))<=0 ? value : null;
        }

        ObjectNode summary() {
            boolean compatible=complete("compatible") && inclusive<=BudgetDomain.MAX;
            return object("role",key.role,"provider",key.provider,"model",key.model,"modelSource",key.modelSource,
                "inputSemantics",semantics,"attemptCount",attempts,"coverage",coverage,
                "inclusiveInputTokens",compatible?inclusive:null,
                "cachedInputTokens",complete("cachedInputTokens") && reads<=BudgetDomain.MAX?reads:null,
                "cacheWriteTokens",complete("cacheWriteTokens") && writes<=BudgetDomain.MAX?writes:null,
                "outputTokens",complete("outputTokens") && output<=BudgetDomain.MAX?output:null,
                "uncachedInputTokens",compatible?inclusive-reads:null,
                "cachedInputShare",compatible && inclusive>0?(double)reads/inclusive:null,
                "billedApiUsd",total("billedApiUsd",billed),
                "estimatedUsd",total("estimatedUsd",estimate),"estimateSource",estimateSource);
        }
    }
}
