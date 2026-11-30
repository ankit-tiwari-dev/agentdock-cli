import { readProfile } from "./profile.ts";

export const SETUP_COMMAND = "ctrlplane supervisor setup";

/**
 * The message that holds a Claude Code session's prompt until the developer chooses a Supervisor, or null to let
 * it through. A hook has no terminal, so setup is a command the developer runs; an agent cannot run it
 * (`CLI_COMMAND_SAFETY`). In CI there is nobody to run it, so CI is never held.
 */
export function setupGateMessage(options: { ci: boolean; home?: string }): string | null {
  if (options.ci) return null;
  const state = readProfile(options.home);
  if (state.state === "ok") return null;
  if (state.state === "invalid")
    return `AgentDock Supervisor settings are broken (${state.error}). In your own terminal run \`${SETUP_COMMAND}\` (or \`ctrlplane supervisor setup --off\` for rules only), then send your prompt again.`;
  return `AgentDock Supervisor isn't set up yet. In your own terminal run \`${SETUP_COMMAND}\`: it finds Claude Code if it is installed, or connects your own API key. Or run \`ctrlplane supervisor setup --off\` for the deterministic rules only. Then send your prompt again.`;
}
