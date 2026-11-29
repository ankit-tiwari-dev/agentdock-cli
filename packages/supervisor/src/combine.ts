import type { PolicyAction } from "../../core/src/index.ts";
import type { SupervisorProfile } from "./profile.ts";

/** What a Supervisor may answer for a call Layer 1 asked about. */
export type SupervisorVerdict = "ALLOW" | "DENY" | "ASK";

/**
 * The ask rules a Supervisor may ever decide. It is reviewed code, not config: a profile can only narrow it, and a
 * rule added to the catalog later stays human-only until it is listed here. Every ask rule in today's catalog is a
 * safety call (sudo, protected pushes, infra, publish, destructive SQL, test protection, design rules), so none is.
 */
export const DELEGATION_CANDIDATES: ReadonlySet<string> = new Set<string>();

export function isDelegable(ruleId: string | undefined, profile: Pick<SupervisorProfile, "delegable">): boolean {
  return !!ruleId && DELEGATION_CANDIDATES.has(ruleId) && profile.delegable.includes(ruleId);
}

/**
 * The only way a Layer-2 verdict turns into a decision. A hard DENY and a clear ALLOW from Layer 1 never change;
 * an ask may become stricter (DENY) or stay an ask, and becomes ALLOW only for a delegable rule.
 */
export function combine(
  layer1: PolicyAction,
  ruleId: string | undefined,
  layer2: SupervisorVerdict | undefined,
  profile: Pick<SupervisorProfile, "delegable">,
): PolicyAction {
  if (layer1 !== "REQUIRE_MANUAL_APPROVAL" || layer2 === undefined) return layer1;
  if (layer2 === "DENY") return "DENY";
  if (layer2 === "ALLOW" && isDelegable(ruleId, profile)) return "ALLOW";
  return "REQUIRE_MANUAL_APPROVAL";
}
