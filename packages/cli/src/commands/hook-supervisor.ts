import { existsSync } from "node:fs";
import { auditDbPath, type AgentHookPayload } from "../../../core/src/index.ts";
import { StorageEngine } from "../../../storage/src/index.ts";
import {
  isValidSessionId,
  readProfile,
  readSessionState,
  recordRun,
  refinePrompt,
  supervisorFor,
  writeSessionState,
  type BackendOptions,
  type RefineStep,
} from "../../../supervisor/src/index.ts";

/** What Layer 2 adds to a UserPromptSubmit that Layer 1 let through. */
export interface PromptSupervision {
  /** Stop the prompt and show this to the developer. */
  block?: string;
  /** Context the agent reads with the prompt. */
  context?: string;
  /** A note for the developer only. */
  systemMessage?: string;
}

export interface SuperviseOptions extends BackendOptions {
  ci?: boolean;
  now?: number;
}

/** Writes one supervisor_runs row; an audit log that cannot be opened never changes what the developer sees. */
function recordRefinement(projectRoot: string, sessionId: string, step: RefineStep): void {
  if (!step.run) return;
  const dbPath = auditDbPath(projectRoot);
  if (!existsSync(dbPath)) return;
  let storage: StorageEngine | undefined;
  try {
    storage = new StorageEngine(dbPath);
    recordRun(storage, step.run.request, step.run.result, {
      sessionId,
      verdict: step.run.verdict,
      reason: step.run.reason,
    });
  } catch {
    // The audit row is a record, not a gate.
  } finally {
    storage?.close();
  }
}

/**
 * The refiner checkpoint for a Claude Code prompt (D-25). Only a Supervisor the developer chose runs, never in CI
 * (nobody can answer there), and any failure lets the prompt through.
 */
export async function superviseUserPrompt(
  payload: AgentHookPayload,
  projectRoot: string,
  options: SuperviseOptions = {},
): Promise<PromptSupervision> {
  if (payload.hookEventName !== "UserPromptSubmit" || payload.agent !== "claude-code" || options.ci) return {};
  if (payload.prompt === undefined || !isValidSessionId(payload.sessionId)) return {};
  const profile = readProfile(options.home);
  if (profile.state !== "ok" || !profile.profile.enabled) return {};
  const sessionId = payload.sessionId;

  const step = await refinePrompt({
    prompt: payload.prompt,
    projectRoot,
    profile: profile.profile,
    state: readSessionState(projectRoot, sessionId),
    supervisor: supervisorFor(profile.profile, options),
    now: options.now,
  });
  recordRefinement(projectRoot, sessionId, step);

  try {
    writeSessionState(projectRoot, step.state, options.now);
  } catch (err) {
    // Unsaved, a reply to these questions or this draft would be read as a new prompt; send the prompt on instead.
    if (step.outcome.kind === "block" && step.state.pending)
      return {
        systemMessage: `[ctrlplane] The Supervisor's refinement could not be saved (${(err as Error).message}), so your prompt went to the agent as you wrote it.`,
      };
  }

  return step.outcome.kind === "block"
    ? { block: step.outcome.message }
    : { context: step.outcome.context, systemMessage: step.outcome.systemMessage };
}
