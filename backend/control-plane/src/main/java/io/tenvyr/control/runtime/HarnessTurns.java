package io.tenvyr.control.runtime;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.tenvyr.control.authority.*;
import io.tenvyr.platform.*;
import java.time.*;
import java.util.*;

/** Only the authenticated local worker can reserve a turn or submit provider counters. */
public final class HarnessTurns {
    private final BudgetLedgerService ledger;
    final ObjectNode limits;
    final Long micros;
    private static final int MAX_TOKENS = 65536 + 1024;

    HarnessTurns(BudgetLedgerService ledger,Map<String,String> env) {
        this.ledger=ledger;
        String price=env.get("TENVYR_HARNESS_TURN_MICROS");
        micros=price==null?null:BudgetDomain.amount("currency_micros",Json.parse(price));
        limits=BudgetDomain.ceilings(Json.parse(env.getOrDefault("TENVYR_HARNESS_BUDGET",
            "{\"tokens\":532480,\"wall_time_ms\":120000}")));
    }

    private ObjectNode account(Db tx,JsonNode active) {
        String configured=Json.text(active.path("config"),"budgetAccountId");
        return configured==null
            ? ledger.ensureExecutionAccount(tx.connection(),Json.text(active.path("invocation"),"executionId"),null,limits)
            : tx.one("SELECT * FROM budget_accounts WHERE id=? FOR UPDATE",configured);
    }

    boolean reserveLookup(Db tx,JsonNode active,String ref) {
        var account=account(tx,active);
        if (account==null || !account.path("ceilings").has("wall_time_ms")
                || Instant.now().plusMillis(HarnessMcp.TIMEOUT_MS).isAfter(Instant.parse(Json.text(active,"due")))) return false;
        try {
            ledger.reserve(Json.object("accountId",account.get("id"),"dimension","wall_time_ms","amount",HarnessMcp.TIMEOUT_MS,
                "actionRef",ref,"idempotencyKey",ref+":wall_time_ms"),tx.connection());
            return true;
        } catch (AuthorityError error) {
            if (!"INSUFFICIENT_BUDGET".equals(error.code)) throw error;
            return false;
        }
    }

    ObjectNode handle(Db tx,JsonNode call,JsonNode active) {
        JsonNode args=call.path("arguments");
        String id=Json.text(call,"callId"),op=Json.text(call,"tool");
        if (!id.matches("turn:[1-8]") && !("delegate".equals(op) && id.matches("child:[0-9a-f-]{36}"))) return null;
        String prefix="harness:"+Json.text(active,"attempt")+":",ref=prefix+id;
        boolean delegation="delegate".equals(op);
        int turn=delegation?0:id.charAt(5)-'0';
        if ("turn_start".equals(op) || delegation) {
            boolean memory = args.size()==2 && args.path("account").isTextual() && args.path("model").isTextual();
            if ((!delegation && !args.isEmpty() && !memory) || tx.exists("SELECT 1 FROM budget_reservations WHERE \"actionRef\"=?",ref)
                    || turn>1 && !tx.exists("""
                        SELECT 1 FROM budget_reservations WHERE "actionRef"=?
                        GROUP BY "actionRef" HAVING bool_and(status IN ('RELEASED','COMMITTED'))
                        """,prefix+"turn:"+(turn-1))) return null;
            var account=account(tx,active);
            if (account==null) return null;
            var ceilings=account.get("ceilings");
            if (!ceilings.has("tokens") || !ceilings.has("wall_time_ms")) return null;
            var facts=tx.query("SELECT * FROM budget_ledger_entries WHERE \"accountId\"=? LIMIT 10001",account.get("id"));
            if (facts.size()>10000) return null;
            long tokens=Math.min(MAX_TOKENS,BudgetDomain.available(ceilings,facts,"tokens"));
            long millis=Math.min(Duration.between(Instant.now(),Instant.parse(Json.text(active,"due"))).toMillis(),
                BudgetDomain.available(ceilings,facts,"wall_time_ms"));
            if (tokens<MAX_TOKENS || millis<1) return null;
            ObjectNode amounts=Json.object("tokens",tokens,"wall_time_ms",millis);
            // No provider price is inferred from token counts.
            if (ceilings.has("currency_micros")) {
                if (micros==null) return null;
                amounts.put("currency_micros",micros);
            }
            for (String d:Json.keys(amounts))
                ledger.reserve(Json.object("accountId",account.get("id"),"dimension",d,"amount",amounts.get(d),
                    "actionRef",ref,"idempotencyKey",ref+":"+d),tx.connection());
            return Json.object("maxTokens",1024,"timeoutMs",millis);
        }
        if ("turn_check".equals(op) && args.isEmpty())
            return timeRemaining(tx,ref) ? Json.object("active",true) : null;
        if (!"turn_finish".equals(op) || args.size()>1 || !args.isEmpty() && !args.has("tokens")) return null;
        JsonNode n=args.path("tokens");
        if (!n.isMissingNode() && (!n.isIntegralNumber() || !n.canConvertToLong() || n.longValue()<0)) return null;
        return settle(tx,ledger,ref,n.isMissingNode()?null:n.longValue()) ? Json.object("settled",true) : null;
    }

    static boolean timeRemaining(Db tx,String ref) {
        return tx.exists("""
            SELECT 1 FROM budget_reservations WHERE "actionRef"=? AND status='ACTIVE' AND dimension='wall_time_ms'
              AND "createdAt"+amount*interval '1 millisecond'>clock_timestamp()
            """,ref);
    }

    static boolean settle(Db tx,BudgetLedgerService ledger,String ref,Long tokens) {
        var rows=tx.query("""
            SELECT *,greatest(1,ceil(extract(epoch FROM clock_timestamp()-"createdAt")*1000))::bigint AS elapsed
            FROM budget_reservations WHERE "actionRef"=? AND status='ACTIVE' ORDER BY id FOR UPDATE
            """,ref);
        boolean ok=!rows.isEmpty();
        for (var row:rows) {
            String dimension=Json.text(row,"dimension");
            boolean time="wall_time_ms".equals(dimension);
            long reserved=row.path("amount").asLong();
            boolean currency="currency_micros".equals(dimension);
            long measured=time?row.path("elapsed").asLong():currency || tokens==null?reserved:tokens;
            if (measured>reserved) ok=false;
            long spent=Math.min(reserved,measured);
            String source=currency?"estimated":time || tokens!=null?"actual":"unknown";
            if (spent>0) ledger.commit(Json.object("reservationId",row.get("id"),"amount",spent,"source",source),tx.connection());
            if (reserved>spent) ledger.release(Json.object("reservationId",row.get("id"),"amount",reserved-spent,
                "reason","unused local turn allowance"),tx.connection());
        }
        return ok;
    }

    public static void recover(Db db) {
        var ledger=new BudgetLedgerService(db);
        for (var row:db.query("""
            SELECT DISTINCT b."actionRef" FROM budget_reservations b LEFT JOIN step_attempts a
              ON a.id::text=split_part(b."actionRef",':',2)
            WHERE b.status='ACTIVE' AND b."actionRef" ~ '^harness:[a-f0-9-]{36}:(turn:[1-8]|(child|lookup):[a-f0-9-]{36})$'
              AND (a.id IS NULL OR a.status NOT IN ('CREATED','DISPATCHED','RUNNING')
                   OR b."createdAt"<clock_timestamp()-interval '2 minutes') LIMIT 100
            """)) db.transaction(tx->settle(tx,ledger,Json.text(row,"actionRef"),null));
    }
}
