import type { SupervisorCall } from "./backend.ts";
import { buildInput, type InputSection } from "./input.ts";
import { SUPERVISOR_PERSONA } from "./persona.ts";
import { modelFor, type SupervisorProfile } from "./profile.ts";
import { projectContextSections } from "./project-context.ts";
import type { SupervisorRequest, SupervisorResult } from "./runner.ts";
import type { JsonSchema } from "./schema.ts";
import type { PendingRefinement, SessionState } from "./session-state.ts";

/** The whole refiner call, start to answer; the UserPromptSubmit hook is installed with room to spare. */
export const REFINE_BUDGET_MS = 90_000;
/** After this many replies the refiner must return a draft, so a refinement always ends. */
export const MAX_REFINE_ROUNDS = 3;
/** A refinement nobody answered for a day is dropped, and the next prompt is treated as new. */
export const PENDING_TTL_MS = 24 * 3600_000;

export type RefinerAnswer =
  | { kind: "passthrough"; why: string }
  | { kind: "questions"; questions: string[]; why: string }
  | { kind: "draft"; spec: string; why: string };

const REFINER_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["passthrough", "questions", "draft"] },
    questions: { type: "array", items: { type: "string", maxLength: 300 }, maxItems: 4 },
    spec: { type: "string", maxLength: 6000 },
    why: { type: "string", maxLength: 400 },
  },
  required: ["kind", "questions", "spec", "why"],
  additionalProperties: false,
};

const REFINER_INSTRUCTIONS = [
  "Checkpoint: refine the developer's prompt before a coding agent starts on it.",
  'Answer "passthrough" when the prompt is not a task (a question, an explanation, small talk), or is a small task with nothing left to decide: a clear bug fix, a rename, a one-file change the project\'s rules already cover.',
  'Answer "questions" (one to four, each answerable in a line) when the task leaves open a product, architecture or design decision that the written decisions do not settle and the agent would otherwise guess. Ask only what changes what gets built. Put spec and why as "" except why, which says what is undecided.',
  'Answer "draft" when the decisions are settled by the prompt, the replies and the project\'s written decisions. The spec is Markdown with these sections: "## Goal" (one or two sentences), "## In scope", "## Out of scope", "## Decisions to keep" (each citing where it is written, such as D-12 or CLAUDE.md, or "the developer\'s reply"), "## Done when" (checkable acceptance criteria). Never add a decision of your own; an assumption you had to make is a question instead.',
  'When the input says this is the final round, answer "draft" and list anything still open under "## Open, decide before merging".',
  'Fill every field: questions as [] unless the kind is questions, spec as "" unless the kind is draft.',
].join("\n");

const GO = /^\s*go[.!]?\s*$/i;
const SKIP = /^\s*skip[.!]?\s*$/i;
const CANCEL = /^\s*cancel[.!]?\s*$/i;
const TASK_PREFIX = /^\s*task:\s*/i;

type RefineOutcome =
  /** Let the prompt go to the agent, with extra context for the agent and a note for the developer. */
  | { kind: "pass"; context?: string; systemMessage?: string }
  /** Stop the prompt; the message is shown to the developer and the agent never sees the prompt. */
  | { kind: "block"; message: string };

export interface RefineRun {
  request: SupervisorRequest;
  result: SupervisorResult;
  verdict?: string;
  reason?: string;
}

export interface RefineStep {
  outcome: RefineOutcome;
  /** The state to save; unchanged fields are carried over. */
  state: SessionState;
  /** The Supervisor call made, if any, for the audit log. */
  run?: RefineRun;
}

/** Reads an answer that passed the schema, and refuses one whose fields contradict its kind. */
function readRefinerAnswer(output: unknown): RefinerAnswer | null {
  const o = output as { kind: string; questions: string[]; spec: string; why: string };
  if (o.kind === "passthrough") return { kind: "passthrough", why: o.why };
  if (o.kind === "questions") {
    const questions = o.questions.map((q) => q.trim()).filter(Boolean);
    return questions.length ? { kind: "questions", questions, why: o.why } : null;
  }
  if (o.kind === "draft") return o.spec.trim() ? { kind: "draft", spec: o.spec.trim(), why: o.why } : null;
  return null;
}

function triggers(prompt: string, state: SessionState, profile: SupervisorProfile): boolean {
  if (profile.refine === "off") return false;
  if (TASK_PREFIX.test(prompt)) return true;
  return profile.refine === "first-prompt" && state.prompts === 0;
}

const REPLY_HELP = {
  questions: "Reply with your answers, `skip` to send your prompt to the agent as it was, or `cancel`.",
  draft:
    "Reply `go` to send this spec to the agent, describe what to change, `skip` to send your prompt as it was, or `cancel`.",
};

function questionsMessage(questions: readonly string[]): string {
  return [
    "AgentDock Supervisor: before the agent starts, these decisions are yours:",
    "",
    ...questions.map((q, i) => `${i + 1}. ${q}`),
    "",
    REPLY_HELP.questions,
  ].join("\n");
}

function draftMessage(spec: string): string {
  return ["AgentDock Supervisor drafted this task spec:", "", spec, "", REPLY_HELP.draft].join("\n");
}

/** What the agent reads with the developer's `go`: the approved spec, as instructions the developer chose. */
function approvedSpecContext(spec: string): string {
  return [
    "[ctrlplane] The developer approved this task spec. Build exactly this: stay inside its scope, keep every decision it lists, and stop and ask the developer before changing any of them.",
    "",
    spec,
  ].join("\n");
}

function skippedContext(original: string): string {
  return [
    "[ctrlplane] The developer skipped the Supervisor's refinement. Their request, as they first sent it:",
    "",
    original,
  ].join("\n");
}

function failureNote(detail: string): string {
  return `[ctrlplane] The Supervisor could not refine this prompt (${detail}), so it went to the agent as you wrote it.`;
}

function refinementSections(
  prompt: string,
  pending: PendingRefinement | undefined,
  reply: string | undefined,
  final: boolean,
): InputSection[] {
  const sections: InputSection[] = [];
  if (!pending) {
    sections.push({ title: "The developer's prompt", body: prompt, maxBytes: 16_000 });
  } else {
    const history = [
      `First prompt:\n${pending.originalPrompt}`,
      ...pending.replies.map((r, i) => `Reply ${i + 1}:\n${r}`),
      pending.stage === "questions"
        ? `Your last questions:\n${pending.questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}`
        : `Your last draft:\n${pending.draft}`,
      `The developer's new reply:\n${reply ?? ""}`,
    ].join("\n\n");
    sections.push({ title: "This refinement so far", body: history, maxBytes: 24_000 });
  }
  if (final) sections.push({ title: "Round", body: "This is the final round: answer with a draft.", maxBytes: 200 });
  return sections;
}

export interface RefineOptions {
  prompt: string;
  projectRoot: string;
  profile: SupervisorProfile;
  state: SessionState;
  /** Null when the Supervisor cannot be reached (no key); the prompt then goes through with a note. */
  supervisor: { call: SupervisorCall } | { problem: string };
  now?: number;
}

/**
 * The refiner checkpoint (D-25) for one UserPromptSubmit. It never throws and never stops a prompt because the
 * Supervisor failed: every failure lets the prompt through with a note to the developer.
 */
export async function refinePrompt(options: RefineOptions): Promise<RefineStep> {
  const now = options.now ?? Date.now();
  const prompt = options.prompt;
  const counted: SessionState = { ...options.state, prompts: options.state.prompts + 1 };
  const pending = counted.pending && now - counted.pending.startedAt < PENDING_TTL_MS ? counted.pending : undefined;
  const base: SessionState = { ...counted, pending };

  // A slash command is the harness's own: it runs, and a refinement waiting for a reply keeps waiting.
  if (prompt.trimStart().startsWith("/")) return { outcome: { kind: "pass" }, state: base };

  if (pending) {
    if (CANCEL.test(prompt))
      return {
        outcome: { kind: "block", message: "Cancelled. Nothing was sent to the agent." },
        state: { ...base, pending: undefined },
      };
    if (SKIP.test(prompt))
      return {
        outcome: { kind: "pass", context: skippedContext(pending.originalPrompt) },
        state: { ...base, pending: undefined },
      };
    if (pending.stage === "draft" && GO.test(prompt))
      return {
        outcome: { kind: "pass", context: approvedSpecContext(pending.draft) },
        state: {
          ...base,
          pending: undefined,
          approvedSpec: { text: pending.draft, approvedAt: now, prompt: base.prompts },
        },
      };
  } else if (!triggers(prompt, options.state, options.profile)) {
    return { outcome: { kind: "pass" }, state: base };
  }

  if ("problem" in options.supervisor) {
    // A refinement in progress cannot continue; its original prompt goes through as if skipped.
    const context = pending ? skippedContext(pending.originalPrompt) : undefined;
    return {
      outcome: { kind: "pass", context, systemMessage: failureNote(options.supervisor.problem) },
      state: { ...base, pending: undefined },
    };
  }

  const reply = pending ? prompt : undefined;
  const replies = pending ? [...pending.replies, prompt] : [];
  const final = replies.length >= MAX_REFINE_ROUNDS;
  const originalPrompt = pending ? pending.originalPrompt : prompt.replace(TASK_PREFIX, "");
  const input = buildInput([
    ...refinementSections(originalPrompt, pending, reply, final),
    ...projectContextSections(options.projectRoot),
  ]);
  const request: SupervisorRequest = {
    checkpoint: "refiner",
    model: modelFor(options.profile, "refiner"),
    systemPrompt: `${SUPERVISOR_PERSONA}\n\n${REFINER_INSTRUCTIONS}`,
    input,
    schema: REFINER_SCHEMA,
    budgetMs: REFINE_BUDGET_MS,
  };
  const result = await options.supervisor.call(request);
  const answer = result.status === "ok" ? readRefinerAnswer(result.output) : null;

  if (!answer || (final && answer.kind !== "draft")) {
    const detail =
      result.status !== "ok"
        ? result.detail
        : !answer
          ? "its answer did not fit its kind"
          : "it did not return a draft in the final round";
    return {
      outcome: {
        kind: "pass",
        context: pending ? skippedContext(pending.originalPrompt) : undefined,
        systemMessage: failureNote(detail),
      },
      state: { ...base, pending: undefined },
      run: { request, result, reason: detail },
    };
  }

  const run: RefineRun = { request, result, verdict: answer.kind, reason: answer.why || undefined };
  if (answer.kind === "passthrough") {
    return {
      outcome: { kind: "pass", context: pending ? skippedContext(pending.originalPrompt) : undefined },
      state: { ...base, pending: undefined },
      run,
    };
  }
  const next: PendingRefinement = {
    stage: answer.kind,
    originalPrompt,
    questions: answer.kind === "questions" ? answer.questions : [],
    draft: answer.kind === "draft" ? answer.spec : "",
    replies,
    startedAt: pending?.startedAt ?? now,
  };
  return {
    outcome: {
      kind: "block",
      message: answer.kind === "questions" ? questionsMessage(answer.questions) : draftMessage(answer.spec),
    },
    state: { ...base, pending: next },
    run,
  };
}
