import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook } from "../src/commands/hook-cmd.ts";
import { superviseStop, superviseUserPrompt } from "../src/commands/hook-supervisor.ts";
import { auditDbPath, normalizeHookPayload, type HookVerdictResponse } from "../../core/src/index.ts";
import { StorageEngine } from "../../storage/src/index.ts";
import { CLAUDE_HOOK_EVENTS } from "../../agent-adapters/src/claude-adapter.ts";
import {
  MAX_STOP_BLOCKS,
  TURN_QUESTION_BUDGET_MS,
  VERIFY_BUDGET_MS,
  readSessionState,
  writeProfile,
  type FetchLike,
  type SupervisorProfile,
} from "../../supervisor/src/index.ts";

const ALLOW: HookVerdictResponse = { decision: "ALLOW", exitCode: 0, latencyMs: 0 };

const PROFILE: SupervisorProfile = {
  version: 1,
  enabled: true,
  backend: "api",
  harness: "claude",
  api: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1" },
  model: "local-model",
  models: {},
  refine: "off",
  delegable: [],
  configuredAt: 1,
};

/** An OpenAI-compatible server answering with the queued outputs, exactly as queued. */
function provider(...answers: Record<string, unknown>[]): { fetch: FetchLike; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    fetch: async () => {
      calls++;
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answers.shift()) } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

const drifted = (issue: string) => ({
  verdict: "drifted",
  issues: [issue],
  explanation: "Added an export.",
  checkByHand: [],
});
const complete = {
  verdict: "complete",
  issues: [],
  explanation: "Added the CSV export.",
  checkByHand: ["Large files"],
};

function setup() {
  const home = mkdtempSync(join(tmpdir(), "ctrlplane-home-"));
  const root = mkdtempSync(join(tmpdir(), "ctrlplane-stop-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  git("add", "a.ts");
  git("commit", "-q", "-m", "base");
  mkdirSync(join(root, ".ctrlplane"));
  new StorageEngine(auditDbPath(root)).close();
  writeProfile(PROFILE, home);
  return {
    home,
    root,
    edit: (text: string) => writeFileSync(join(root, "a.ts"), text),
    cleanup: () => {
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function payload(root: string, event: "Stop" | "UserPromptSubmit", extra: Record<string, unknown> = {}) {
  return normalizeHookPayload(event, { session_id: "sess-1", cwd: root, hook_event_name: event, ...extra }, root);
}

test("a drifted turn is sent back at most twice per prompt, then stops with the open issues; a new prompt resets it", async () => {
  const s = setup();
  try {
    const p = provider(drifted("one"), drifted("two"), drifted("three"), drifted("four"));
    const opts = { home: s.home, env: {}, fetch: p.fetch };
    await superviseUserPrompt(payload(s.root, "UserPromptSubmit", { prompt: "add export" }), s.root, opts);
    assert.ok(
      readSessionState(s.root, "sess-1").baseTree,
      "the prompt records the working tree the session starts from",
    );

    const stop = () => superviseStop(payload(s.root, "Stop"), s.root, ALLOW, opts);
    s.edit("export const a = 2;\n");
    assert.match((await stop()).block ?? "", /Fix these, then finish:\n1\. one/);
    assert.deepEqual(await stop(), {}, "no change since the last check: no call");
    assert.equal(p.calls(), 1);

    s.edit("export const a = 3;\n");
    assert.match((await stop()).block ?? "", /1\. two/);
    s.edit("export const a = 4;\n");
    const last = await stop();
    assert.equal(last.block, undefined, `blocked ${MAX_STOP_BLOCKS} times already`);
    assert.match(last.systemMessage ?? "", /Added an export\.[\s\S]*after 2 tries:\n- three/);

    await superviseUserPrompt(payload(s.root, "UserPromptSubmit", { prompt: "now fix it" }), s.root, opts);
    s.edit("export const a = 5;\n");
    assert.match((await stop()).block ?? "", /1\. four/, "a new prompt allows blocks again");

    const storage = new StorageEngine(auditDbPath(s.root));
    try {
      assert.equal(
        storage.listSupervisorRuns({ sessionId: "sess-1" }).filter((r) => r.checkpoint === "verifier").length,
        4,
      );
      assert.equal(storage.listContextEntries("explanation", { sessionId: "sess-1" }).length, 1);
    } finally {
      storage.close();
    }
  } finally {
    s.cleanup();
  }
});

test("regression: a turn without edits costs no model call", async () => {
  const s = setup();
  try {
    const p = provider(complete);
    const opts = { home: s.home, env: {}, fetch: p.fetch };
    await superviseUserPrompt(payload(s.root, "UserPromptSubmit", { prompt: "explain the code" }), s.root, opts);
    assert.deepEqual(await superviseStop(payload(s.root, "Stop"), s.root, ALLOW, opts), {});
    assert.equal(p.calls(), 0, "a clean tree is never sent to the verifier");

    s.edit("export const a = 2;\n");
    const checked = await superviseStop(payload(s.root, "Stop"), s.root, ALLOW, opts);
    assert.match(checked.systemMessage ?? "", /Added the CSV export\.\n\nCheck by hand:\n- Large files/);
    assert.deepEqual(await superviseStop(payload(s.root, "Stop"), s.root, ALLOW, opts), {});
    assert.equal(p.calls(), 1, "the same work is checked once");
  } finally {
    s.cleanup();
  }
});

test("a question the written decisions settle is answered and the agent goes on; the verifier waits", async () => {
  const s = setup();
  try {
    const p = provider({ kind: "answer", answer: "Use zod.", source: "D-12", why: "" });
    const opts = { home: s.home, env: {}, fetch: p.fetch };
    await superviseUserPrompt(payload(s.root, "UserPromptSubmit", { prompt: "add validation" }), s.root, opts);
    s.edit("export const a = 2;\n");
    const out = await superviseStop(
      payload(s.root, "Stop", { last_assistant_message: "Shall I use zod or yup?" }),
      s.root,
      ALLOW,
      opts,
    );
    assert.match(out.block ?? "", /answered your question from the written decisions \(D-12\): Use zod\./);
    assert.equal(p.calls(), 1, "the verifier did not run on this stop");
    const storage = new StorageEngine(auditDbPath(s.root));
    try {
      assert.match(
        storage.listContextEntries("supervisor_question", { sessionId: "sess-1" })[0]?.body ?? "",
        /zod or yup\?[\s\S]*Use zod/,
      );
    } finally {
      storage.close();
    }
  } finally {
    s.cleanup();
  }
});

test("nothing runs in CI, after a Layer-1 block, or for a subagent stop", async () => {
  const s = setup();
  try {
    const p = provider(complete);
    const opts = { home: s.home, env: {}, fetch: p.fetch };
    await superviseUserPrompt(payload(s.root, "UserPromptSubmit", { prompt: "x" }), s.root, opts);
    s.edit("export const a = 2;\n");
    assert.deepEqual(await superviseStop(payload(s.root, "Stop"), s.root, ALLOW, { ...opts, ci: true }), {});
    const denied: HookVerdictResponse = { decision: "DENY", exitCode: 2, latencyMs: 0 };
    assert.deepEqual(await superviseStop(payload(s.root, "Stop"), s.root, denied, opts), {});
    const sub = normalizeHookPayload("SubagentStop", { session_id: "sess-1", cwd: s.root }, s.root);
    assert.deepEqual(await superviseStop(sub, s.root, ALLOW, opts), {});
    assert.equal(p.calls(), 0);
  } finally {
    s.cleanup();
  }
});

test("the hook turns a Stop block into a mandatory action and keeps Layer 1's note next to the Supervisor's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrlplane-hook-stop-"));
  try {
    const stdin = JSON.stringify({ session_id: "s", cwd: dir, hook_event_name: "Stop" });
    const blocked = await runHook("Stop", stdin, {
      cwd: dir,
      dispatch: async () => ALLOW,
      superviseStop: async () => ({ block: "Fix these, then finish:\n1. one" }),
    });
    assert.equal(blocked.exitCode, 2);
    assert.match(blocked.stderr ?? "", /MANDATORY ACTION REQUIRED before you finish: Fix these/);

    const noted = await runHook("Stop", stdin, {
      cwd: dir,
      dispatch: async () => ({ decision: "INSTRUCT", exitCode: 0, stderrMessage: "run the tests", latencyMs: 0 }),
      superviseStop: async () => ({ systemMessage: "summary" }),
    });
    assert.match(JSON.parse(noted.stdout ?? "{}").systemMessage, /run the tests\n\nsummary$/);

    const failed = await runHook("Stop", stdin, {
      cwd: dir,
      dispatch: async () => ALLOW,
      superviseStop: async () => {
        throw new Error("boom");
      },
    });
    assert.equal(failed.exitCode, 0);
    assert.match(
      JSON.parse(failed.stdout ?? "{}").systemMessage,
      /Supervisor failed \(Error: boom\), so the agent stopped unchecked/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a Stop carries the agent's last message, and only its end", () => {
  const long = "x".repeat(20_000) + "Which one?";
  const stop = normalizeHookPayload("Stop", { last_assistant_message: long }, ".");
  assert.equal(stop.lastAssistantMessage?.length, 8_000);
  assert.ok(stop.lastAssistantMessage?.endsWith("Which one?"));
  assert.equal(
    normalizeHookPayload("PreToolUse", { last_assistant_message: "hi" }, ".").lastAssistantMessage,
    undefined,
  );
});

test("regression: Claude Code waits longer for the Stop hook than the question check and the verifier may take together", () => {
  const spec = CLAUDE_HOOK_EVENTS.find((e) => e.event === "Stop");
  assert.ok(
    spec && spec.timeoutSeconds * 1000 >= TURN_QUESTION_BUDGET_MS + VERIFY_BUDGET_MS + 10_000,
    `${spec?.timeoutSeconds} s`,
  );
});
