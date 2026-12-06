import { DAEMON_UNAVAILABLE, dispatchHook, isCiMode } from "../../../agent-adapters/src/hook-client.ts";
import { formatHookOutput, type HookProcessOutput } from "../../../agent-adapters/src/hook-output.ts";
import {
  activePause,
  normalizeEventName,
  normalizeHookPayload,
  type AgentHookPayload,
  type HookVerdictResponse,
} from "../../../core/src/index.ts";
import { CRASH_HINT, recordCrashWhilePaused, safeMessage } from "../hook/crash.ts";
import { findProjectRoot } from "../../../daemon/src/lock.ts";
import { CONTEXT_EVENTS } from "../../../core/src/index.ts";
import type { PromptSupervision, StopSupervision, ToolSupervision } from "../hook/supervisor-steps.ts";
import { needsToolSupervision } from "../hook/tool-gate.ts";

export interface HookRunOptions {
  agent?: string;
  cwd?: string;
  timeoutMs?: number;
  /** Extra context to inject (SessionStart context pack). Resolved lazily so other events stay fast. */
  contextProvider?: (payload: AgentHookPayload, projectRoot: string) => Promise<string | undefined>;
  /** Replaces the daemon call (tests). */
  dispatch?: typeof dispatchHook;
  /** Holds a Claude Code prompt until a Supervisor is chosen (D-25); the real hook passes one, tests may not. */
  setupGate?: () => string | null | Promise<string | null>;
  /** Layer 2 for a prompt Layer 1 let through (D-25); the real hook passes one, tests may not. */
  supervise?: (payload: AgentHookPayload, projectRoot: string) => Promise<PromptSupervision>;
  /** Layer 2 for a PreToolUse ask or an AskUserQuestion (D-25); called only when `needsToolSupervision` says so. */
  superviseTool?: (
    payload: AgentHookPayload,
    projectRoot: string,
    verdict: HookVerdictResponse,
  ) => Promise<ToolSupervision>;
  /** Layer 2 when Claude Code stops (D-30); the real hook passes one, tests may not. */
  superviseStop?: (
    payload: AgentHookPayload,
    projectRoot: string,
    verdict: HookVerdictResponse,
  ) => Promise<StopSupervision>;
}

/** Turns what Layer 2 decided about a tool call into the hook answer; nothing decided keeps Layer 1's answer. */
function toolOutput(
  payload: AgentHookPayload,
  verdict: HookVerdictResponse,
  supervised: ToolSupervision,
): HookProcessOutput | null {
  if (supervised.deny)
    return formatHookOutput(payload, { ...verdict, decision: "DENY", exitCode: 2, stderrMessage: supervised.deny });
  if (supervised.allow) {
    const out: Record<string, unknown> = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        permissionDecisionReason: supervised.allow.reason,
        ...(supervised.allow.updatedInput ? { updatedInput: supervised.allow.updatedInput } : {}),
      },
    };
    if (supervised.systemMessage) out.systemMessage = supervised.systemMessage;
    return { exitCode: 0, stdout: JSON.stringify(out) };
  }
  if (supervised.askNote && verdict.decision === "REQUIRE_MANUAL_APPROVAL") {
    const reason = verdict.stderrMessage ?? verdict.steeringInstruction ?? "";
    return formatHookOutput(payload, { ...verdict, stderrMessage: `${reason} ${supervised.askNote}` });
  }
  return null;
}

const NESTED_DENY =
  "[ctrlplane] Inside a Supervisor call no tool may run: the Supervisor only reads what it is given (D-25).";

/** Inside a Supervisor call (live nonce) nothing runs: stricter than normal supervision, never weaker. */
async function nestedOutput(eventName: string | undefined): Promise<HookProcessOutput | null> {
  const { SUPERVISOR_CALL_ENV, isNestedSupervisorCall } = await import("../../../supervisor/src/nonce.ts");
  if (!process.env[SUPERVISOR_CALL_ENV] || !isNestedSupervisorCall()) return null;
  const event = normalizeEventName(eventName) ?? eventName;
  return event === "PreToolUse" ? { exitCode: 2, stderr: NESTED_DENY } : { exitCode: 0 };
}

// Tool-call hooks stay on the fast path: only these events load the context store.

/** Pure core of the hook shim: stdin text in, process output out. */
export async function runHook(
  eventName: string | undefined,
  stdinText: string,
  options: HookRunOptions = {},
): Promise<HookProcessOutput> {
  if (process.env.CTRLPLANE_SUPERVISOR_CALL) {
    try {
      const nested = await nestedOutput(eventName);
      if (nested) return nested;
    } catch {
      // An unreadable nonce proves nothing: supervise as usual.
    }
  }

  const fallbackCwd = options.cwd ?? process.cwd();
  // Read before anything that can crash, so a crash later on can always be bypassed by the developer (D-18).
  let startRoot = fallbackCwd;
  let paused = false;
  try {
    startRoot = findProjectRoot(fallbackCwd) ?? fallbackCwd;
    paused = activePause(startRoot) !== null;
  } catch {
    // An unreadable pause counts as no pause (D-18).
  }

  let raw: Record<string, unknown> = {};
  if (stdinText.trim()) {
    try {
      const parsed = JSON.parse(stdinText);
      if (parsed && typeof parsed === "object") raw = parsed as Record<string, unknown>;
    } catch {
      // Unparseable input still goes through with what we know (event name, cwd).
    }
  }

  let payload: AgentHookPayload | undefined;
  let projectRoot: string | undefined;
  let verdict: HookVerdictResponse;
  try {
    payload = normalizeHookPayload(eventName, raw, fallbackCwd, options.agent);
    projectRoot = findProjectRoot(payload.cwd) ?? findProjectRoot(fallbackCwd) ?? payload.cwd;

    if (options.setupGate && payload.hookEventName === "UserPromptSubmit" && payload.agent === "claude-code") {
      const hold = await options.setupGate();
      if (hold) return formatHookOutput(payload, { decision: "DENY", exitCode: 0, stderrMessage: hold, latencyMs: 0 });
    }

    const dispatch = options.dispatch ?? dispatchHook;
    verdict = await dispatch(payload, { projectPath: projectRoot, timeoutMs: options.timeoutMs });

    // No daemon: still enforce the rules in-process rather than letting everything through.
    if (verdict.decision === "ALLOW" && verdict.matchedRuleId === DAEMON_UNAVAILABLE) {
      verdict = await evaluateLocally(payload, projectRoot);
      if (CONTEXT_EVENTS.has(payload.hookEventName)) {
        try {
          const { recordWithoutDaemon } = await import("../../../context/src/hook-context.ts");
          recordWithoutDaemon(payload, projectRoot);
        } catch {
          // Context is a convenience; it must never change the verdict.
        }
      }
    }
  } catch (err) {
    return onCrash(err, { payload, raw, projectRoot: projectRoot ?? startRoot, eventName, paused });
  }

  let supervised: PromptSupervision = {};
  if (options.supervise && payload.hookEventName === "UserPromptSubmit" && verdict.decision !== "DENY") {
    try {
      supervised = await options.supervise(payload, projectRoot);
    } catch (err) {
      supervised = {
        systemMessage: `[ctrlplane] The Supervisor failed (${safeMessage(err)}), so your prompt went to the agent as you wrote it.`,
      };
    }
    if (supervised.block)
      return formatHookOutput(payload, {
        decision: "DENY",
        exitCode: 0,
        stderrMessage: supervised.block,
        latencyMs: 0,
      });
  }

  if (options.superviseTool && needsToolSupervision(payload, verdict)) {
    let supervisedTool: ToolSupervision;
    try {
      supervisedTool = await options.superviseTool(payload, projectRoot, verdict);
    } catch {
      // A Supervisor failure never weakens Layer 1: its ask or allow stands.
      supervisedTool = {};
    }
    const out = toolOutput(payload, verdict, supervisedTool);
    if (out) return out;
  }

  let stopNote: string | undefined;
  if (options.superviseStop && payload.hookEventName === "Stop" && payload.agent === "claude-code") {
    let supervisedStop: StopSupervision;
    try {
      supervisedStop = await options.superviseStop(payload, projectRoot, verdict);
    } catch (err) {
      supervisedStop = {
        systemMessage: `[ctrlplane] The Supervisor failed (${safeMessage(err)}), so the agent stopped unchecked.`,
      };
    }
    if (supervisedStop.block)
      return formatHookOutput(payload, {
        decision: "DENY",
        exitCode: 2,
        stderrMessage: supervisedStop.block,
        latencyMs: 0,
      });
    stopNote = supervisedStop.systemMessage;
  }

  let extraContext: string | undefined;
  if (
    options.contextProvider &&
    (payload.hookEventName === "SessionStart" || payload.hookEventName === "UserPromptSubmit")
  ) {
    try {
      extraContext = await options.contextProvider(payload, projectRoot);
    } catch {
      extraContext = undefined;
    }
  }

  const context = [extraContext, supervised.context].filter(Boolean).join("\n\n") || undefined;
  const note = [supervised.systemMessage, stopNote].filter(Boolean).join("\n\n") || undefined;
  return withSystemMessage(formatHookOutput(payload, verdict, context), note);
}

/** Adds a note for the developer to a hook answer, keeping whatever the answer already says to the agent. */
export function withSystemMessage(out: HookProcessOutput, message: string | undefined): HookProcessOutput {
  if (!message || out.exitCode !== 0) return out;
  let body: Record<string, unknown> = {};
  if (out.stdout) {
    try {
      body = JSON.parse(out.stdout) as Record<string, unknown>;
    } catch {
      return out;
    }
  }
  // A note Layer 1 already gave the developer is kept, not replaced.
  const earlier = typeof body.systemMessage === "string" ? `${body.systemMessage}\n\n` : "";
  return { ...out, stdout: JSON.stringify({ ...body, systemMessage: earlier + message }) };
}

/**
 * D-18: a crash never lets an unchecked tool call through unless the developer paused supervision, and never in CI.
 * Events that run nothing go ahead with a warning.
 */
async function onCrash(
  error: unknown,
  ctx: {
    payload: AgentHookPayload | undefined;
    raw: Record<string, unknown>;
    projectRoot: string;
    eventName: string | undefined;
    paused: boolean;
  },
): Promise<HookProcessOutput> {
  const event = ctx.payload?.hookEventName ?? normalizeEventName(ctx.eventName) ?? "PreToolUse";
  const message = safeMessage(error);
  if (event !== "PreToolUse") {
    return { exitCode: 0, stderr: `[ctrlplane warning] the ${event} hook failed and was let through: ${message}` };
  }
  if (!ctx.paused || isCiMode()) {
    return { exitCode: 2, stderr: `[ctrlplane hook error] the call could not be checked: ${message}. ${CRASH_HINT}` };
  }
  const recorded = await recordCrashWhilePaused({
    payload: ctx.payload,
    raw: ctx.raw,
    projectRoot: ctx.projectRoot,
    error,
  });
  const warning = `[ctrlplane warning] the hook failed while supervision is paused, so the call went through: ${message}`;
  return {
    exitCode: 0,
    stderr: recorded.stderr
      ? `${warning}
${recorded.stderr}`
      : warning,
  };
}

async function evaluateLocally(payload: AgentHookPayload, projectRoot: string): Promise<HookVerdictResponse> {
  const { buildProjectEngine, fallbackProjectEngine } = await import("../../../policy-engine/src/index.ts");
  let engine: ReturnType<typeof fallbackProjectEngine>;
  let paused = false;
  try {
    const project = await buildProjectEngine(projectRoot);
    engine = project.engine;
    paused = project.isPaused();
  } catch {
    // A broken config must not switch supervision off: fall back to the built-in rules.
    engine = fallbackProjectEngine(projectRoot);
  }
  const result = engine.evaluate({
    paused,
    event: payload.hookEventName,
    toolName: payload.toolName,
    toolInput: payload.toolInput,
    toolResponse: payload.toolResponse,
    prompt: payload.prompt,
    projectRoot,
    stopHookActive: payload.stopHookActive,
    permissionMode: payload.permissionMode,
  });
  // The daemon would have written this call to the audit log; without it, the hook does, the same way.
  try {
    const { recordWithoutDaemon } = await import("../../../daemon/src/audit-record.ts");
    recordWithoutDaemon(payload, projectRoot, result, Math.round(result.latencyMs));
  } catch {
    // A locked or broken audit log must never change the verdict.
  }
  return {
    decision: result.decision,
    exitCode: result.decision === "DENY" ? 2 : 0,
    stderrMessage: result.decision === "ALLOW" ? undefined : result.reason,
    steeringInstruction: result.steeringInstruction,
    matchedRuleId: result.matchedRuleId,
    askRuleIds: result.askRuleIds,
    latencyMs: result.latencyMs,
  };
}

export async function handleHookCommand(eventName: string, args: string[] = []): Promise<number> {
  const agentFlag = args.indexOf("--agent");
  const agent = agentFlag !== -1 ? args[agentFlag + 1] : undefined;
  const stdinPayload = await readAllStdin();

  const out = await runHook(eventName, stdinPayload, {
    agent,
    setupGate: async () => (await import("../../../supervisor/src/setup-gate.ts")).setupGateMessage({ ci: isCiMode() }),
    supervise: async (payload, root) =>
      (await import("../hook/supervisor-steps.ts")).superviseUserPrompt(payload, root, { ci: isCiMode() }),
    superviseStop: async (payload, root, verdict) =>
      (await import("../hook/supervisor-steps.ts")).superviseStop(payload, root, verdict, { ci: isCiMode() }),
    superviseTool: async (payload, root, verdict) =>
      (await import("../hook/supervisor-steps.ts")).supervisePreToolUse(payload, root, verdict, { ci: isCiMode() }),
    contextProvider: async (payload, root) =>
      (await import("../../../context/src/hook-context.ts")).contextForHook(payload, root),
  });

  if (out.stdout) process.stdout.write(`${out.stdout}\n`);
  if (out.stderr) process.stderr.write(`${out.stderr}\n`);
  return out.exitCode;
}

function readAllStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }

    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      resolve(data);
    });
    process.stdin.on("error", () => {
      resolve("");
    });
  });
}
