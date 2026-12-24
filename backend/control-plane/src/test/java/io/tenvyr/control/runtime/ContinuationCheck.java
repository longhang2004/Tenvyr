package io.tenvyr.control.runtime;

import io.tenvyr.platform.Json;

/** Follow-up intent validation and bounded diff sanitization (no database). */
public final class ContinuationCheck {
    private static int checks;
    private static void check(boolean ok,String label){checks++;if(!ok)throw new AssertionError(label);}
    private static void rejected(String code,Runnable action){
        try{action.run();throw new AssertionError("Expected "+code);}
        catch(RuntimeFailure failure){check(code.equals(failure.code()),code+" (got "+failure.code()+")");}
    }
    public static void main(String[] args){
        followUp();
        diffSanitization();
        System.out.println("ContinuationCheck: "+checks+" checks passed (follow-up intent, bounded diff evidence)");
    }
    private static void followUp(){
        check(WorkbenchCommandService.followUpGoal(Json.object())==null,"an omitted follow-up keeps legacy behaviour");
        rejected("PAYLOAD_INVALID",()->WorkbenchCommandService.followUpGoal(Json.object("followUpGoal",(Object)null)));
        check(WorkbenchCommandService.followUpGoal(Json.object("followUpGoal","  Also cover timeouts.\r\n")).equals("Also cover timeouts."),"the follow-up is normalized once");
        check(WorkbenchCommandService.followUpGoal(Json.object("followUpGoal","x".repeat(4096))).length()==4096,"4096 characters are accepted");
        rejected("FOLLOW_UP_GOAL_TOO_LARGE",()->WorkbenchCommandService.followUpGoal(Json.object("followUpGoal","x".repeat(4097))));
        rejected("PAYLOAD_INVALID",()->WorkbenchCommandService.followUpGoal(Json.object("followUpGoal","   \n\t ")));
        rejected("PAYLOAD_INVALID",()->WorkbenchCommandService.followUpGoal(Json.object("followUpGoal",5)));
        rejected("PAYLOAD_INVALID",()->WorkbenchCommandService.followUpGoal(Json.object("followUpGoal",Json.array("a"))));
    }
    private static void diffSanitization(){
        check(WorkspaceExecutionService.sanitizeDiff("a\u001b[31mred\u001b[0mb").equals("aredb"),"ANSI CSI sequences never reach a terminal");
        check(WorkspaceExecutionService.sanitizeDiff("+line\n\tcontext\n").equals("+line\n\tcontext\n"),"diff layout is preserved");
        check(WorkspaceExecutionService.sanitizeDiff("bell\u0007 nul\u0000 over\u007f").equals("bell nul over"),"control bytes are dropped");
        check(WorkspaceExecutionService.sanitizeDiff(null).isEmpty(),"null diff text is empty, not a crash");
        String long_=WorkspaceExecutionService.sanitizeDiff("x".repeat(70_000));
        check(long_.length()==65536,"diff evidence is bounded");
        check(WorkspaceExecutionService.sanitizeDiff("c1\u009b").equals("c1"),"C1 control bytes are dropped");
    }
}
