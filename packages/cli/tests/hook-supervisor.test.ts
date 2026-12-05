import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook, withSystemMessage } from "../src/commands/hook-cmd.ts";
import { supervisePreToolUse, superviseUserPrompt, type ToolSupervision } from "../src/commands/hook-supervisor.ts";
import { auditDbPath, normalizeHookPayload, type HookVerdictResponse } from "../../core/src/index.ts";
import { StorageEngine } from "../../storage/src/index.ts";
import { CLAUDE_HOOK_EVENTS } from "../../agent-adapters/src/claude-adapter.ts";
import {
  JUDGE_BUDGET_MS,
  QUESTIONS_BUDGET_MS,
  REFINE_BUDGET_MS,
  readSessionState,
  sessionStateDir,
  writeProfile,
  type FetchLike,
  type SupervisorProfile,
} from "../../supervisor/src/index.ts";

const ALLOW: HookVerdictResponse = { decision: "ALLOW", exitCode: 0, latencyMs: 0 };

function temp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function prompt(dir: string, text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: "sess-1",
    cwd: dir,
    hook_event_name: "UserPromptSubmit",
    transcript_path: join(dir, "t.jsonl"),
    prompt: text,
    ...extra,
  });
}

function json(out: { stdout?: string }): Record<string, unknown> {
  return JSON.parse(out.stdout ?? "{}") as Record<string, unknown>;
}

test("a Supervisor block stops the prompt and shows its message; the agent never gets the prompt", async () => {
  const dir = temp("ctrlplane-hook-sup-");
  try {
    const out = await runHook("UserPromptSubmit", prompt(dir, "add export"), {
      cwd: dir,
      dispatch: async () => ALLOW,
      supervise: async () => ({ block: "1. Which formats?" }),
    });
    assert.equal(out.exitCode, 0);
    assert.deepEqual(json(out), { decision: "block", reason: "[ctrlplane] 1. Which formats?" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Supervisor context joins the session context, and its note goes to the developer", async () => {
  const dir = temp("ctrlplane-hook-sup-");
  try {
    const out = await runHook("UserPromptSubmit", prompt(dir, "go"), {
      cwd: dir,
      dispatch: async () => ALLOW,
      contextProvider: async () => "pack",
      supervise: async () => ({ context: "approved spec", systemMessage: "note" }),
    });
    assert.deepEqual(json(out), {
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "pack\n\napproved spec" },
      systemMessage: "note",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Supervisor that throws lets the prompt through with a note; a prompt Layer 1 denies is never sent to it", async () => {
  const dir = temp("ctrlplane-hook-sup-");
  try {
    const failed = await runHook("UserPromptSubmit", prompt(dir, "x"), {
      cwd: dir,
      dispatch: async () => ALLOW,
      supervise: async () => {
        throw new Error("boom");
      },
    });
    assert.equal(failed.exitCode, 0);
    assert.match(String(json(failed).systemMessage), /The Supervisor failed \(Error: boom\)/);

    let asked = false;
    const denied = await runHook("UserPromptSubmit", prompt(dir, "x"), {
      cwd: dir,
      dispatch: async () => ({ decision: "DENY", exitCode: 0, stderrMessage: "rule says no", latencyMs: 0 }),
      supervise: async () => {
        asked = true;
        return {};
      },
    });
    assert.equal(asked, false);
    assert.deepEqual(json(denied), { decision: "block", reason: "[ctrlplane] rule says no" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withSystemMessage keeps what the answer tells the agent and leaves a blocking exit alone", () => {
  assert.deepEqual(withSystemMessage({ exitCode: 0 }, "n"), {
    exitCode: 0,
    stdout: JSON.stringify({ systemMessage: "n" }),
  });
  assert.deepEqual(withSystemMessage({ exitCode: 2, stderr: "x" }, "n"), { exitCode: 2, stderr: "x" });
  assert.deepEqual(withSystemMessage({ exitCode: 0, stdout: "{}" }, undefined), { exitCode: 0, stdout: "{}" });
});

const API_PROFILE: SupervisorProfile = {
  version: 1,
  enabled: true,
  backend: "api",
  harness: "claude",
  api: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1" },
  model: "local-model",
  models: {},
  refine: "first-prompt",
  delegable: [],
  configuredAt: 1,
};

/** An OpenAI-compatible server that answers with the queued refiner answers, counting the calls. */
function provider(...answers: Record<string, unknown>[]): { fetch: FetchLike; calls: () => number } {
  return rawProvider(...answers.map((a) => ({ questions: [], spec: "", why: "", ...a })));
}

/** The same server, sending each answer exactly as queued. */
function rawProvider(...answers: Record<string, unknown>[]): { fetch: FetchLike; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    fetch: async () => {
      calls++;
      const answer = answers.shift();
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

function payload(dir: string, text: string, agent?: string) {
  return normalizeHookPayload("UserPromptSubmit", JSON.parse(prompt(dir, text)) as Record<string, unknown>, dir, agent);
}

test("the refiner end to end: questions, a reply, a draft and go, saved per session and audited", async () => {
  const home = temp("ctrlplane-home-");
  const root = temp("ctrlplane-project-");
  try {
    writeProfile(API_PROFILE, home);
    mkdirSync(join(root, ".ctrlplane"));
    new StorageEngine(auditDbPath(root)).close();
    const p = provider(
      { kind: "questions", questions: ["CSV or JSON?"], why: "format is open" },
      { kind: "draft", spec: "## Goal\nCSV export", why: "settled" },
    );
    const opts = { home, env: {}, fetch: p.fetch };

    const first = await superviseUserPrompt(payload(root, "add export"), root, opts);
    assert.match(first.block ?? "", /1\. CSV or JSON\?/);
    assert.equal(readSessionState(root, "sess-1").pending?.stage, "questions");

    const second = await superviseUserPrompt(payload(root, "CSV"), root, opts);
    assert.match(second.block ?? "", /## Goal\nCSV export/);

    const go = await superviseUserPrompt(payload(root, "go"), root, opts);
    assert.equal(go.block, undefined);
    assert.match(go.context ?? "", /approved this task spec[\s\S]*CSV export/);
    assert.equal(readSessionState(root, "sess-1").approvedSpec?.text, "## Goal\nCSV export");
    assert.equal(p.calls(), 2);

    const storage = new StorageEngine(auditDbPath(root));
    try {
      const runs = storage.listSupervisorRuns({ sessionId: "sess-1" });
      assert.deepEqual(
        runs.map((r) => [r.checkpoint, r.status, r.verdict]),
        [
          ["refiner", "ok", "draft"],
          ["refiner", "ok", "questions"],
        ],
      );
      assert.deepEqual(
        storage.listContextEntries("refined_spec", { sessionId: "sess-1" }).map((e) => e.body),
        ["## Goal\nCSV export"],
      );
    } finally {
      storage.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("no refinement in CI, for another agent, without a profile, or with the Supervisor turned off", async () => {
  const home = temp("ctrlplane-home-");
  const root = temp("ctrlplane-project-");
  try {
    const p = provider({ kind: "questions", questions: ["?"] });
    const opts = { home, env: {}, fetch: p.fetch };
    assert.deepEqual(await superviseUserPrompt(payload(root, "add export"), root, opts), {}, "no profile");
    writeProfile({ ...API_PROFILE, enabled: false }, home);
    assert.deepEqual(await superviseUserPrompt(payload(root, "add export"), root, opts), {}, "turned off");
    writeProfile(API_PROFILE, home);
    assert.deepEqual(await superviseUserPrompt(payload(root, "add export"), root, { ...opts, ci: true }), {}, "CI");
    assert.deepEqual(await superviseUserPrompt(payload(root, "add export", "codex"), root, opts), {}, "codex");
    assert.equal(p.calls(), 0);
    assert.equal(existsSync(sessionStateDir(root)), false, "nothing is written when nothing is refined");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("regression: Claude Code waits longer for the prompt hook than the refiner may take", () => {
  const spec = CLAUDE_HOOK_EVENTS.find((e) => e.event === "UserPromptSubmit");
  assert.ok(spec && spec.timeoutSeconds * 1000 > REFINE_BUDGET_MS + 10_000, `${spec?.timeoutSeconds} s`);
});

function toolCall(dir: string, toolName: string, toolInput: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: "sess-1",
    cwd: dir,
    hook_event_name: "PreToolUse",
    transcript_path: join(dir, "t.jsonl"),
    tool_name: toolName,
    tool_input: toolInput,
  });
}

const DEPENDENCY_ASK: HookVerdictResponse = {
  decision: "REQUIRE_MANUAL_APPROVAL",
  exitCode: 0,
  stderrMessage: "Adding a dependency is a design decision.",
  matchedRuleId: "RULE-ASK-ADD-DEPENDENCY",
  askRuleIds: ["RULE-ASK-ADD-DEPENDENCY"],
  latencyMs: 0,
};

test("a Supervisor allow, deny or note on a tool call becomes Claude Code's answer; a failure keeps the ask", async () => {
  const dir = temp("ctrlplane-hook-judge-");
  try {
    const run = (superviseTool: () => Promise<ToolSupervision>) =>
      runHook("PreToolUse", toolCall(dir, "Bash", { command: "npm install zod" }), {
        cwd: dir,
        dispatch: async () => DEPENDENCY_ASK,
        superviseTool,
      });

    const allowed = await run(async () => ({ allow: { reason: "ok per D-12" }, systemMessage: "approved for you" }));
    assert.deepEqual(json(allowed), {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        permissionDecisionReason: "ok per D-12",
      },
      systemMessage: "approved for you",
    });

    const denied = await run(async () => ({ deny: "The Supervisor refused this call: D-15" }));
    assert.equal(denied.exitCode, 2);
    assert.match(denied.stderr ?? "", /refused this call: D-15/);

    const noted = await run(async () => ({ askNote: "The Supervisor left this to you." }));
    const ask = json(noted).hookSpecificOutput as Record<string, unknown>;
    assert.equal(ask.permissionDecision, "ask");
    assert.match(String(ask.permissionDecisionReason), /design decision\. The Supervisor left this to you\./);

    const failed = await run(async () => {
      throw new Error("boom");
    });
    assert.equal((json(failed).hookSpecificOutput as Record<string, unknown>).permissionDecision, "ask");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: an ordinary tool call, and an ask without its rule list, never reach the Supervisor", async () => {
  const dir = temp("ctrlplane-hook-judge-");
  try {
    let calls = 0;
    const superviseTool = async () => {
      calls++;
      return { allow: { reason: "x" } };
    };
    await runHook("PreToolUse", toolCall(dir, "Bash", { command: "ls" }), {
      cwd: dir,
      dispatch: async () => ALLOW,
      superviseTool,
    });
    const old = await runHook("PreToolUse", toolCall(dir, "Bash", { command: "npm install zod" }), {
      cwd: dir,
      dispatch: async () => ({ ...DEPENDENCY_ASK, askRuleIds: undefined }),
      superviseTool,
    });
    assert.equal(calls, 0);
    assert.equal((json(old).hookSpecificOutput as Record<string, unknown>).permissionDecision, "ask");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the judge and the question filter end to end through an API Supervisor", async () => {
  const home = temp("ctrlplane-home-");
  const root = temp("ctrlplane-project-");
  try {
    writeProfile({ ...API_PROFILE, delegable: ["RULE-ASK-ADD-DEPENDENCY"] }, home);
    const p = rawProvider(
      { verdict: "ALLOW", reason: "zod is the validator D-12 names" },
      { kind: "answer", answers: [{ index: 0, label: "zod", source: "D-12" }], why: "" },
    );
    const opts = { home, env: {}, fetch: p.fetch };
    const bash = normalizeHookPayload(
      "PreToolUse",
      JSON.parse(toolCall(root, "Bash", { command: "npm install zod" })),
      root,
    );
    const judged = await supervisePreToolUse(bash, root, DEPENDENCY_ASK, opts);
    assert.match(judged.allow?.reason ?? "", /approved this: zod is the validator D-12 names/);

    const sudo = { ...DEPENDENCY_ASK, askRuleIds: ["RULE-ASK-ADD-DEPENDENCY", "RULE-ASK-SUDO"] };
    assert.deepEqual(await supervisePreToolUse(bash, root, sudo, opts), {}, "a human-only ask stays an ask");

    const questions = {
      questions: [{ question: "Which validator?", header: "V", options: [{ label: "zod" }, { label: "yup" }] }],
    };
    const asked = normalizeHookPayload("PreToolUse", JSON.parse(toolCall(root, "AskUserQuestion", questions)), root);
    const answered = await supervisePreToolUse(asked, root, ALLOW, opts);
    assert.deepEqual(answered.allow?.updatedInput, { ...questions, answers: { "Which validator?": "zod" } });
    assert.match(answered.systemMessage ?? "", /Which validator\? → zod \(D-12\)/);
    assert.equal(p.calls(), 2);

    assert.deepEqual(await supervisePreToolUse(bash, root, DEPENDENCY_ASK, { ...opts, ci: true }), {}, "never in CI");
    assert.equal(p.calls(), 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("regression: Claude Code waits longer for the tool-call hook than the judge may take", () => {
  const spec = CLAUDE_HOOK_EVENTS.find((e) => e.event === "PreToolUse");
  assert.ok(
    spec && spec.timeoutSeconds * 1000 >= Math.max(JUDGE_BUDGET_MS, QUESTIONS_BUDGET_MS) + 10_000,
    `${spec?.timeoutSeconds} s`,
  );
});

test("regression: a verdict reused from the cache is audited too", async () => {
  const home = temp("ctrlplane-home-");
  const root = temp("ctrlplane-project-");
  try {
    writeProfile({ ...API_PROFILE, delegable: ["RULE-ASK-ADD-DEPENDENCY"] }, home);
    mkdirSync(join(root, ".ctrlplane"));
    new StorageEngine(auditDbPath(root)).close();
    const p = rawProvider({ verdict: "ALLOW", reason: "zod is the validator D-12 names" });
    const opts = { home, env: {}, fetch: p.fetch };
    const bash = normalizeHookPayload(
      "PreToolUse",
      JSON.parse(toolCall(root, "Bash", { command: "npm install zod" })),
      root,
    );
    await supervisePreToolUse(bash, root, DEPENDENCY_ASK, opts);
    const again = await supervisePreToolUse(bash, root, DEPENDENCY_ASK, opts);
    assert.ok(again.allow, "the cached ALLOW still applies");
    assert.equal(p.calls(), 1);

    const storage = new StorageEngine(auditDbPath(root));
    try {
      const runs = storage.listSupervisorRuns({ sessionId: "sess-1" });
      assert.deepEqual(
        runs.map((r) => [r.checkpoint, r.verdict]),
        [
          ["judge", "ALLOW"],
          ["judge", "ALLOW"],
        ],
      );
      assert.ok(runs.some((r) => /earlier verdict/.test(r.reason ?? "") && r.durationMs === 0));
    } finally {
      storage.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
