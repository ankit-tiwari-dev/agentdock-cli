import { existsSync } from "node:fs";
import { auditDbPath, type AgentHookPayload, type HookVerdictResponse } from "../../../core/src/index.ts";
import { needsToolSupervision } from "./tool-supervision-gate.ts";
import type { ContextKind } from "../../../storage/src/index.ts";
import { StorageEngine } from "../../../storage/src/index.ts";
import {
  MAX_STOP_BLOCKS,
  answerMessage,
  answerTurnQuestion,
  driftMessage,
  explanationMessage,
  snapshotTree,
  readVerdictCache,
  stopStateFor,
  turnWork,
  verifyTurn,
  type StopState,
  filterQuestions,
  isValidSessionId,
  judgeToolCall,
  modelFor,
  readProfile,
  readSessionState,
  recordRun,
  refinePrompt,
  supervisorFor,
  writeSessionState,
  type BackendOptions,
  type SupervisorRequest,
  type SupervisorResult,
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

type Run = { request: SupervisorRequest; result: SupervisorResult; verdict?: string; reason?: string };

/** Adds a context entry for the dashboard and later sessions; like the audit row, it is a record, not a gate. */
function recordContext(projectRoot: string, sessionId: string, kind: ContextKind, body: string): void {
  const dbPath = auditDbPath(projectRoot);
  if (!existsSync(dbPath)) return;
  let storage: StorageEngine | undefined;
  try {
    storage = new StorageEngine(dbPath);
    storage.addContextEntry({ sessionId, kind, body });
  } catch {
    // A locked audit log loses the entry, never the verdict.
  } finally {
    storage?.close();
  }
}

/** Writes one supervisor_runs row; an audit log that cannot be opened never changes what the developer sees. */
function audit(projectRoot: string, write: (storage: StorageEngine) => void): void {
  const dbPath = auditDbPath(projectRoot);
  if (!existsSync(dbPath)) return;
  let storage: StorageEngine | undefined;
  try {
    storage = new StorageEngine(dbPath);
    write(storage);
  } catch {
    // The audit row is a record, not a gate.
  } finally {
    storage?.close();
  }
}

function recordRefinement(projectRoot: string, sessionId: string | undefined, step: { run?: Run }): void {
  const run = step.run;
  if (run)
    audit(projectRoot, (storage) =>
      recordRun(storage, run.request, run.result, { sessionId, verdict: run.verdict, reason: run.reason }),
    );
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

  const before = readSessionState(projectRoot, sessionId);
  const step = await refinePrompt({
    prompt: payload.prompt,
    projectRoot,
    profile: profile.profile,
    state: before,
    supervisor: supervisorFor(profile.profile, options),
    now: options.now,
  });
  recordRefinement(projectRoot, sessionId, step);
  // The verifier compares the session's work with the working tree as it was at the session's first prompt.
  if (!step.state.baseTree) step.state.baseTree = snapshotTree(projectRoot);
  const approved = step.state.approvedSpec;
  if (approved && approved.approvedAt !== before.approvedSpec?.approvedAt)
    recordContext(projectRoot, sessionId, "refined_spec", approved.text);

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

/** What Layer 2 does with a PreToolUse call: nothing (Layer 1's answer stands), allow, deny, or add to the ask. */
export interface ToolSupervision {
  allow?: { reason: string; updatedInput?: Record<string, unknown> };
  deny?: string;
  /** Added to the ask the developer sees. */
  askNote?: string;
  /** A note for the developer only. */
  systemMessage?: string;
}

/**
 * The judge and the question filter (D-25). Only a Supervisor the developer chose runs, never in CI, and every
 * failure leaves Layer 1's answer as it was: an ask stays an ask, a question goes to the developer.
 */
export async function supervisePreToolUse(
  payload: AgentHookPayload,
  projectRoot: string,
  verdict: HookVerdictResponse,
  options: SuperviseOptions = {},
): Promise<ToolSupervision> {
  if (options.ci || !needsToolSupervision(payload, verdict)) return {};
  const profile = readProfile(options.home);
  if (profile.state !== "ok" || !profile.profile.enabled) return {};
  const sessionId = isValidSessionId(payload.sessionId) ? payload.sessionId : undefined;
  const approvedSpec = sessionId ? readSessionState(projectRoot, sessionId).approvedSpec?.text : undefined;
  const supervisor = supervisorFor(profile.profile, options);
  // A raw-string input has no fields to judge or answer; it stays with the developer.
  if (!payload.toolInput || typeof payload.toolInput !== "object") return {};
  const toolInput = payload.toolInput;

  if (verdict.decision === "ALLOW") {
    const step = await filterQuestions({ toolInput, projectRoot, profile: profile.profile, supervisor, approvedSpec });
    recordRefinement(projectRoot, sessionId, step);
    if (!step.answers) return {};
    return {
      allow: {
        reason: "[ctrlplane] Answered by the Supervisor from the written decisions.",
        updatedInput: { ...toolInput, answers: step.answers },
      },
      systemMessage: step.note,
    };
  }

  const step = await judgeToolCall({
    toolName: payload.toolName ?? "",
    toolInput,
    ruleIds: verdict.askRuleIds ?? [],
    ruleReason: verdict.stderrMessage ?? verdict.steeringInstruction ?? "",
    projectRoot,
    profile: profile.profile,
    supervisor,
    sessionId,
    approvedSpec,
    now: options.now,
  });
  if (step.run)
    recordRefinement(projectRoot, sessionId, { run: { ...step.run, verdict: step.verdict, reason: step.reason } });
  else if (step.cached && step.cacheKey) {
    const cacheKey = step.cacheKey;
    audit(projectRoot, (storage) =>
      storage.addSupervisorRun({
        sessionId,
        checkpoint: "judge",
        model: modelFor(profile.profile, "judge"),
        status: "ok",
        verdict: step.verdict,
        reason: `Reused an earlier verdict for the same call: ${step.reason}`,
        inputSha256: cacheKey,
        inputBytes: 0,
        durationMs: 0,
      }),
    );
  }
  const why = step.reason ? `: ${step.reason}` : "";
  if (step.decision === "ALLOW")
    return {
      allow: { reason: `[ctrlplane] The Supervisor approved this${why}` },
      systemMessage: `[ctrlplane] The Supervisor approved ${verdict.askRuleIds?.join(", ")} for you${why}`,
    };
  if (step.decision === "DENY") return { deny: `The Supervisor refused this call${why}` };
  if (step.verdict === "ASK") return { askNote: `The Supervisor left this to you${why}` };
  return step.reason ? { askNote: `The Supervisor could not decide (${step.reason}).` } : {};
}

/** What Layer 2 does when the agent stops: let it, send it back to work, and tell the developer what happened. */
export interface StopSupervision {
  /** Keep the agent working; it reads this. */
  block?: string;
  /** For the developer only. */
  systemMessage?: string;
}

/**
 * The Stop checkpoints (D-30): the question check, then the verifier with its explanation. They run only for Claude
 * Code, never in CI, and the stop is blocked at most `MAX_STOP_BLOCKS` times per developer prompt. A failure never
 * blocks: the agent stops and the developer gets a note.
 */
export async function superviseStop(
  payload: AgentHookPayload,
  projectRoot: string,
  verdict: HookVerdictResponse,
  options: SuperviseOptions = {},
): Promise<StopSupervision> {
  if (payload.hookEventName !== "Stop" || payload.agent !== "claude-code" || options.ci) return {};
  // Layer 1 already keeps the agent working; adding to it would only stack reasons.
  if (verdict.decision === "DENY" || verdict.decision === "REQUIRE_MANUAL_APPROVAL") return {};
  if (!isValidSessionId(payload.sessionId)) return {};
  const profile = readProfile(options.home);
  if (profile.state !== "ok" || !profile.profile.enabled) return {};
  const sessionId = payload.sessionId;
  const state = readSessionState(projectRoot, sessionId);
  const stop = stopStateFor(state);
  const canBlock = stop.blocks < MAX_STOP_BLOCKS;
  const supervisor = supervisorFor(profile.profile, options);
  const approvedSpec = state.approvedSpec?.text;
  const save = (next: StopState): boolean => {
    try {
      writeSessionState(projectRoot, { ...state, stop: next }, options.now);
      return true;
    } catch {
      return false;
    }
  };

  if (canBlock && payload.lastAssistantMessage) {
    const step = await answerTurnQuestion({
      message: payload.lastAssistantMessage,
      projectRoot,
      profile: profile.profile,
      supervisor,
      approvedSpec,
    });
    recordRefinement(projectRoot, sessionId, step);
    // Unsaved, the block count could not stop a loop; the agent then stops and the developer sees the question.
    if (step.answer && save({ ...stop, blocks: stop.blocks + 1 })) {
      recordContext(
        projectRoot,
        sessionId,
        "supervisor_question",
        `Asked: ${payload.lastAssistantMessage.trimEnd().slice(-600)}\n\nAnswered (${step.answer.source}): ${step.answer.text}`,
      );
      return { block: answerMessage(step.answer) };
    }
  }

  const work = turnWork(projectRoot, state.baseTree);
  // No changes since the session began, or none since the last check: nothing to verify, no model call.
  if (!work || (!work.diff && !work.newFiles.length) || work.hash === stop.verifiedHash) return {};
  if ("problem" in supervisor)
    return { systemMessage: `[ctrlplane] The Supervisor could not check this turn (${supervisor.problem}).` };

  const step = await verifyTurn({
    work,
    projectRoot,
    profile: profile.profile,
    supervisor,
    approvedSpec,
    decisions: readVerdictCache(projectRoot, sessionId).map((c) => `${c.verdict}: ${c.reason}`),
    laterPrompts: state.approvedSpec?.prompt === undefined ? 0 : state.prompts - state.approvedSpec.prompt,
  });
  recordRefinement(projectRoot, sessionId, step);
  if ("failed" in step)
    return { systemMessage: `[ctrlplane] The Supervisor could not check this turn (${step.failed}).` };

  if (step.verdict === "drifted" && canBlock && save({ ...stop, blocks: stop.blocks + 1, verifiedHash: work.hash }))
    return { block: driftMessage(step.issues) };

  save({ ...stop, verifiedHash: work.hash });
  const message = explanationMessage(step, step.verdict === "drifted" ? step.issues : undefined);
  recordContext(projectRoot, sessionId, "explanation", message);
  return { systemMessage: message };
}
