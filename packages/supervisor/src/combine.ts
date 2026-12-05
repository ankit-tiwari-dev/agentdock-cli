import type { PolicyAction } from "../../core/src/index.ts";
import type { SupervisorProfile } from "./profile.ts";

/** What a Supervisor may answer for a call Layer 1 asked about. */
export type SupervisorVerdict = "ALLOW" | "DENY" | "ASK";

/**
 * The ask rules a Supervisor may ever decide. It is reviewed code, not config: a profile can only narrow it, and a
 * rule added to the catalog later stays human-only until it is listed here. Only low-risk asks are listed: adding a
 * project dependency and staging everything. Every other ask rule (sudo, protected pushes, infra, publish,
 * destructive SQL, discarded work, test protection, design rules) is a safety call and stays with the developer.
 */
export const DELEGATION_CANDIDATES: ReadonlySet<string> = new Set<string>([
  "RULE-ASK-ADD-DEPENDENCY",
  "RULE-GIT-STAGE-ALL",
]);

export function isDelegable(ruleId: string | undefined, profile: Pick<SupervisorProfile, "delegable">): boolean {
  return !!ruleId && DELEGATION_CANDIDATES.has(ruleId) && profile.delegable.includes(ruleId);
}

/** A call may be judged only when every ask rule it matched is delegable; one human-only ask keeps it with the developer. */
export function allDelegable(
  ruleIds: string | readonly string[] | undefined,
  profile: Pick<SupervisorProfile, "delegable">,
): boolean {
  const ids = typeof ruleIds === "string" ? [ruleIds] : (ruleIds ?? []);
  return ids.length > 0 && ids.every((id) => isDelegable(id, profile));
}

/**
 * The only way a Layer-2 verdict turns into a decision. A hard DENY and a clear ALLOW from Layer 1 never change;
 * an ask may become stricter (DENY) or stay an ask, and becomes ALLOW only when every ask rule it matched is delegable.
 */
export function combine(
  layer1: PolicyAction,
  ruleIds: string | readonly string[] | undefined,
  layer2: SupervisorVerdict | undefined,
  profile: Pick<SupervisorProfile, "delegable">,
): PolicyAction {
  if (layer1 !== "REQUIRE_MANUAL_APPROVAL" || layer2 === undefined) return layer1;
  if (layer2 === "DENY") return "DENY";
  if (layer2 === "ALLOW" && allDelegable(ruleIds, profile)) return "ALLOW";
  return "REQUIRE_MANUAL_APPROVAL";
}
