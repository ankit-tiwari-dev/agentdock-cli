import type { AgentHookPayload, HookVerdictResponse } from "../../../core/src/index.ts";

/** Whether a PreToolUse answer needs Layer 2 (D-29); kept apart so an ordinary tool call never loads the Supervisor. */
export function needsToolSupervision(payload: AgentHookPayload, verdict: HookVerdictResponse): boolean {
  if (payload.hookEventName !== "PreToolUse" || payload.agent !== "claude-code") return false;
  if (verdict.decision === "REQUIRE_MANUAL_APPROVAL") return !!verdict.askRuleIds?.length;
  return verdict.decision === "ALLOW" && payload.toolName === "AskUserQuestion";
}
