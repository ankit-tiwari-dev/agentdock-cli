import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ctrlplaneDir } from "../../core/src/index.ts";
import { redactSecrets } from "../../storage/src/index.ts";

/** A refinement waiting for the developer's reply: questions to answer, or a draft spec to approve. */
export interface PendingRefinement {
  stage: "questions" | "draft";
  /** The prompt the developer first sent; `skip` sends this one. */
  originalPrompt: string;
  questions: string[];
  draft: string;
  /** Replies the developer has given so far, oldest first. */
  replies: string[];
  startedAt: number;
}

export interface StopState {
  prompt: number;
  /** Stops blocked for this prompt: a drifted verdict or an answered question. */
  blocks: number;
  /** Hash of the work last verified, so an unchanged tree is not verified twice. */
  verifiedHash?: string;
}

/** What the Supervisor remembers about one agent session (D-25). */
export interface SessionState {
  version: 1;
  sessionId: string;
  /** Prompts seen in this session; the first one is refined in the `first-prompt` mode. */
  prompts: number;
  pending?: PendingRefinement;
  /** The spec the developer approved with `go`, which the verifier later checks the work against. */
  approvedSpec?: {
    text: string;
    approvedAt: number;
    /** The prompt number of the developer's `go`. */ prompt?: number;
  };
  /** The commit the session started from; the verifier compares the work against it. */
  baseTree?: string;
  /** Stop checks since the developer's last prompt (`prompt` is that prompt's number in `prompts`). */
  stop?: StopState;
  updatedAt: number;
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const KEEP_MS = 14 * 24 * 3600_000;

/** Session ids come from the agent's hook input; only a plain id may name a file. */
export function isValidSessionId(id: unknown): id is string {
  return typeof id === "string" && SESSION_ID.test(id);
}

export function sessionStateDir(projectRoot: string): string {
  return join(ctrlplaneDir(projectRoot), "supervisor", "sessions");
}

function statePath(projectRoot: string, sessionId: string): string {
  if (!isValidSessionId(sessionId)) throw new Error("not a session id");
  return join(sessionStateDir(projectRoot), `${sessionId}.json`);
}

function isPending(value: unknown): value is PendingRefinement {
  if (!value || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return (
    (p.stage === "questions" || p.stage === "draft") &&
    typeof p.originalPrompt === "string" &&
    Array.isArray(p.questions) &&
    p.questions.every((q) => typeof q === "string") &&
    typeof p.draft === "string" &&
    Array.isArray(p.replies) &&
    p.replies.every((r) => typeof r === "string") &&
    typeof p.startedAt === "number"
  );
}

function isStop(value: unknown): value is StopState {
  const s = value as Record<string, unknown> | null;
  return (
    !!s &&
    typeof s.prompt === "number" &&
    typeof s.blocks === "number" &&
    (s.verifiedHash === undefined || typeof s.verifiedHash === "string")
  );
}

/** A missing or unreadable file is a fresh session: refining again is safer than trusting half a file. */
export function readSessionState(projectRoot: string, sessionId: string): SessionState {
  const fresh: SessionState = { version: 1, sessionId, prompts: 0, updatedAt: 0 };
  try {
    const raw = JSON.parse(readFileSync(statePath(projectRoot, sessionId), "utf8")) as Record<string, unknown>;
    if (raw.version !== 1 || raw.sessionId !== sessionId || typeof raw.prompts !== "number") return fresh;
    const approved = raw.approvedSpec as Record<string, unknown> | undefined;
    return {
      version: 1,
      sessionId,
      prompts: raw.prompts,
      pending: isPending(raw.pending) ? raw.pending : undefined,
      approvedSpec:
        approved && typeof approved.text === "string" && typeof approved.approvedAt === "number"
          ? {
              text: approved.text,
              approvedAt: approved.approvedAt,
              ...(typeof approved.prompt === "number" ? { prompt: approved.prompt } : {}),
            }
          : undefined,
      ...(typeof raw.baseTree === "string" && /^[0-9a-f]{40,64}$/.test(raw.baseTree) ? { baseTree: raw.baseTree } : {}),
      ...(isStop(raw.stop)
        ? { stop: { prompt: raw.stop.prompt, blocks: raw.stop.blocks, verifiedHash: raw.stop.verifiedHash } }
        : {}),
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    };
  } catch {
    return fresh;
  }
}

function redacted(state: SessionState): SessionState {
  const clean = (text: string) => redactSecrets(text).sanitized;
  const { pending, approvedSpec } = state;
  return {
    ...state,
    pending: pending && {
      ...pending,
      originalPrompt: clean(pending.originalPrompt),
      questions: pending.questions.map(clean),
      draft: clean(pending.draft),
      replies: pending.replies.map(clean),
    },
    approvedSpec: approvedSpec && { ...approvedSpec, text: clean(approvedSpec.text) },
  };
}

/** A project's `.gitignore` may not cover these files, and a prompt can hold anything. */
function ignoreInGit(dir: string): void {
  try {
    writeFileSync(join(dir, ".gitignore"), "*\n", { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

/**
 * Redacted (D-4), git-ignored, and written through a temp file and a rename; session files untouched for two weeks
 * are swept on the way.
 */
export function writeSessionState(projectRoot: string, state: SessionState, now = Date.now()): void {
  const dir = sessionStateDir(projectRoot);
  mkdirSync(dir, { recursive: true });
  ignoreInGit(dirname(dir));
  const path = statePath(projectRoot, state.sessionId);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ ...redacted(state), updatedAt: now }, null, 2) + "\n");
  renameSync(temp, path);
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      // File times are wall-clock, so the sweep never uses the caller's `now`.
      if (Date.now() - statSync(file).mtimeMs > KEEP_MS) rmSync(file, { force: true });
    } catch {
      // Another hook removed it first.
    }
  }
}
