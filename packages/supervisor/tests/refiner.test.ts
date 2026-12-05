import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_REFINE_ROUNDS,
  PENDING_TTL_MS,
  isValidSessionId,
  projectContextSections,
  readSessionState,
  refinePrompt,
  sessionStateDir,
  writeSessionState,
  type RefineOptions,
  type SessionState,
  type SupervisorProfile,
  type SupervisorRequest,
  type SupervisorResult,
} from "../src/index.ts";

const PROFILE: SupervisorProfile = {
  version: 1,
  enabled: true,
  backend: "claude-cli",
  harness: "claude",
  model: "opus",
  models: { refiner: "sonnet" },
  refine: "first-prompt",
  delegable: [],
  configuredAt: 1,
};

const NOW = 1_800_000_000_000;

function project(): string {
  return mkdtempSync(join(tmpdir(), "ctrlplane-refiner-"));
}

function fresh(sessionId = "s1"): SessionState {
  return { version: 1, sessionId, prompts: 0, updatedAt: 0 };
}

type Answer = { kind: string; questions?: string[]; spec?: string; why?: string } | SupervisorResult;

/** A Supervisor that gives the queued answers in order and keeps every request it got. */
function fakeSupervisor(...answers: Answer[]) {
  const requests: SupervisorRequest[] = [];
  return {
    requests,
    supervisor: {
      call: async (request: SupervisorRequest): Promise<SupervisorResult> => {
        requests.push(request);
        const next = answers.shift();
        if (!next) throw new Error("the fake Supervisor was asked more often than expected");
        if ("status" in next) return next;
        return {
          status: "ok",
          durationMs: 5,
          output: { questions: [], spec: "", why: "", ...next },
        };
      },
    },
  };
}

function options(
  root: string,
  prompt: string,
  state: SessionState,
  supervisor: RefineOptions["supervisor"],
): RefineOptions {
  return { prompt, projectRoot: root, profile: PROFILE, state, supervisor, now: NOW };
}

const SPEC = "## Goal\nAdd CSV export.\n## Done when\n- the button downloads a CSV";

test("the first prompt is refined; later prompts, slash commands and the off mode are not, but task: always is", async () => {
  const root = project();
  try {
    const { supervisor, requests } = fakeSupervisor(
      { kind: "passthrough", why: "a question" },
      { kind: "passthrough" },
    );
    const first = await refinePrompt(options(root, "how does the cache work?", fresh(), supervisor));
    assert.deepEqual(first.outcome, { kind: "pass", context: undefined });
    assert.equal(first.state.prompts, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].checkpoint, "refiner");
    assert.equal(requests[0].model, "sonnet", "the per-checkpoint model wins");

    const second = await refinePrompt(options(root, "now add a test", first.state, supervisor));
    assert.deepEqual(second.outcome, { kind: "pass" });
    assert.equal(requests.length, 1, "a later prompt costs no call");

    const slash = await refinePrompt(options(root, "/compact", fresh(), supervisor));
    assert.deepEqual(slash.outcome, { kind: "pass" });
    assert.equal(requests.length, 1, "a slash command belongs to the harness");

    const tagged = await refinePrompt(options(root, "task: add CSV export", second.state, supervisor));
    assert.equal(tagged.outcome.kind, "pass");
    assert.equal(requests.length, 2);
    assert.ok(requests[1].input.text.includes("add CSV export") && !requests[1].input.text.includes("task:"));

    const off = await refinePrompt({
      ...options(root, "task: x", fresh(), supervisor),
      profile: { ...PROFILE, refine: "off" },
    });
    assert.deepEqual(off.outcome, { kind: "pass" });
    const prefixOnly = await refinePrompt({
      ...options(root, "build it", fresh(), supervisor),
      profile: { ...PROFILE, refine: "task-prefix" },
    });
    assert.deepEqual(prefixOnly.outcome, { kind: "pass" });
    assert.equal(requests.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("questions hold the prompt, a reply carries the history, and go sends the approved spec to the agent", async () => {
  const root = project();
  try {
    const { supervisor, requests } = fakeSupervisor(
      { kind: "questions", questions: ["Which formats?", " ", "Who may export?"], why: "scope is open" },
      { kind: "draft", spec: SPEC, why: "settled" },
    );
    const asked = await refinePrompt(options(root, "add export", fresh(), supervisor));
    assert.equal(asked.outcome.kind, "block");
    assert.match(
      asked.outcome.kind === "block" ? asked.outcome.message : "",
      /1\. Which formats\?\n2\. Who may export\?/,
    );
    assert.equal(asked.state.pending?.stage, "questions");
    assert.deepEqual(asked.state.pending?.questions, ["Which formats?", "Who may export?"]);
    assert.equal(asked.run?.verdict, "questions");

    const drafted = await refinePrompt(options(root, "CSV only, admins only", asked.state, supervisor));
    const history = requests[1].input.text;
    for (const part of ["add export", "Which formats?", "CSV only, admins only"])
      assert.ok(history.includes(part), part);
    assert.equal(drafted.outcome.kind, "block");
    assert.ok(drafted.outcome.kind === "block" && drafted.outcome.message.includes(SPEC));
    assert.equal(drafted.state.pending?.stage, "draft");
    assert.deepEqual(drafted.state.pending?.replies, ["CSV only, admins only"]);

    const go = await refinePrompt(options(root, "  Go! ", drafted.state, supervisor));
    assert.equal(go.outcome.kind, "pass");
    assert.ok(go.outcome.kind === "pass" && go.outcome.context?.includes(SPEC));
    assert.ok(go.outcome.kind === "pass" && go.outcome.context?.startsWith("[ctrlplane] The developer approved"));
    assert.equal(go.state.pending, undefined);
    assert.deepEqual(go.state.approvedSpec, { text: SPEC, approvedAt: NOW, prompt: 3 });
    assert.equal(requests.length, 2, "go costs no call");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("skip sends the first prompt as it was, cancel sends nothing, and neither asks the Supervisor", async () => {
  const root = project();
  try {
    const pending: SessionState = {
      ...fresh(),
      prompts: 1,
      pending: {
        stage: "draft",
        originalPrompt: "add export",
        questions: [],
        draft: SPEC,
        replies: [],
        startedAt: NOW,
      },
    };
    const { supervisor, requests } = fakeSupervisor();
    const skipped = await refinePrompt(options(root, "skip", pending, supervisor));
    assert.equal(skipped.outcome.kind, "pass");
    assert.ok(skipped.outcome.kind === "pass" && skipped.outcome.context?.endsWith("add export"));
    assert.equal(skipped.state.pending, undefined);
    assert.equal(skipped.state.approvedSpec, undefined);

    const cancelled = await refinePrompt(options(root, "cancel", pending, supervisor));
    assert.deepEqual(cancelled.outcome, { kind: "block", message: "Cancelled. Nothing was sent to the agent." });
    assert.equal(cancelled.state.pending, undefined);
    assert.equal(requests.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("go answers a draft only: to questions it is a reply like any other", async () => {
  const root = project();
  try {
    const { supervisor, requests } = fakeSupervisor({ kind: "draft", spec: SPEC });
    const pending: SessionState = {
      ...fresh(),
      prompts: 1,
      pending: {
        stage: "questions",
        originalPrompt: "x",
        questions: ["Which?"],
        draft: "",
        replies: [],
        startedAt: NOW,
      },
    };
    const step = await refinePrompt(options(root, "go", pending, supervisor));
    assert.equal(requests.length, 1);
    assert.equal(step.state.approvedSpec, undefined);
    assert.equal(step.state.pending?.stage, "draft");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Supervisor that fails, answers off its kind or cannot be reached lets the prompt through with a note", async () => {
  const root = project();
  try {
    const cases: [Answer, RegExp][] = [
      [{ status: "timeout", detail: "no answer within 90000 ms", durationMs: 90000 }, /no answer within 90000 ms/],
      [{ kind: "questions", questions: [" "] }, /did not fit its kind/],
      [{ kind: "draft", spec: "  " }, /did not fit its kind/],
    ];
    for (const [answer, note] of cases) {
      const { supervisor } = fakeSupervisor(answer);
      const step = await refinePrompt(options(root, "add export", fresh(), supervisor));
      assert.equal(step.outcome.kind, "pass");
      assert.match(step.outcome.kind === "pass" ? (step.outcome.systemMessage ?? "") : "", note);
      assert.equal(step.state.pending, undefined);
      assert.ok(step.run, "a failed call is still recorded");
    }
    const noKey = await refinePrompt(options(root, "add export", fresh(), { problem: "no API key is saved" }));
    assert.equal(noKey.outcome.kind, "pass");
    assert.match(noKey.outcome.kind === "pass" ? (noKey.outcome.systemMessage ?? "") : "", /no API key is saved/);
    assert.equal(noKey.run, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refinement always ends: the final round must be a draft, or the first prompt goes through", async () => {
  const root = project();
  try {
    const replies = Array.from({ length: MAX_REFINE_ROUNDS - 1 }, (_, i) => `answer ${i}`);
    const pending: SessionState = {
      ...fresh(),
      prompts: 3,
      pending: {
        stage: "questions",
        originalPrompt: "add export",
        questions: ["More?"],
        draft: "",
        replies,
        startedAt: NOW,
      },
    };
    const { supervisor, requests } = fakeSupervisor({ kind: "questions", questions: ["Still more?"] });
    const step = await refinePrompt(options(root, "last answer", pending, supervisor));
    assert.ok(requests[0].input.text.includes("This is the final round"));
    assert.equal(step.outcome.kind, "pass");
    assert.ok(step.outcome.kind === "pass" && step.outcome.context?.endsWith("add export"));
    assert.match(step.outcome.kind === "pass" ? (step.outcome.systemMessage ?? "") : "", /final round/);
    assert.equal(step.state.pending, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refinement nobody answered for a day is dropped, and the prompt is read as a new one", async () => {
  const root = project();
  try {
    const stale: SessionState = {
      ...fresh(),
      prompts: 2,
      pending: {
        stage: "draft",
        originalPrompt: "old",
        questions: [],
        draft: SPEC,
        replies: [],
        startedAt: NOW - PENDING_TTL_MS,
      },
    };
    const { supervisor, requests } = fakeSupervisor();
    const step = await refinePrompt(options(root, "go", stale, supervisor));
    assert.deepEqual(step.outcome, { kind: "pass" });
    assert.equal(step.state.approvedSpec, undefined, "a stale draft is never approved");
    assert.equal(requests.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Supervisor reads the project's written decisions, redacted, with the newest decisions kept", async () => {
  const root = project();
  try {
    mkdirSync(join(root, "docs"));
    mkdirSync(join(root, ".ctrlplane"));
    const token = "ghp_" + "2222".repeat(9);
    writeFileSync(join(root, "CLAUDE.md"), `# Rules\nNever add a dependency. token ${token}`);
    writeFileSync(join(root, "docs", "DECISIONS.md"), `## D-1 old\n${"x".repeat(40_000)}\n## D-9 newest decision`);
    writeFileSync(join(root, ".ctrlplane", "spec.md"), "# Spec: export");
    const { supervisor, requests } = fakeSupervisor({ kind: "passthrough" });
    await refinePrompt(options(root, "add export", fresh(), supervisor));
    const text = requests[0].input.text;
    assert.ok(text.includes("Never add a dependency"));
    assert.ok(text.includes("# Spec: export"));
    assert.ok(text.includes("D-9 newest decision") && !text.includes("D-1 old"));
    assert.ok(!text.includes(token), "a secret in a project file is redacted before it is sent");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("regression: a project file that is a symlink or a folder is never read, so it cannot point outside the project", () => {
  const root = project();
  const outside = project();
  try {
    writeFileSync(join(outside, "credentials.json"), "outside-secret-marker");
    mkdirSync(join(root, "AGENTS.md"));
    let linked = true;
    try {
      symlinkSync(join(outside, "credentials.json"), join(root, "CLAUDE.md"));
    } catch {
      // Windows without Developer Mode cannot create a symlink; the folder case still runs.
      linked = false;
    }
    const sections = projectContextSections(root);
    assert.deepEqual(sections, []);
    assert.ok(!JSON.stringify(sections).includes("outside-secret-marker"), `symlink created: ${linked}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("session state round-trips, only a plain session id names a file, and a damaged file is a fresh session", () => {
  const root = project();
  try {
    assert.ok(isValidSessionId("6f1d-ab_9"));
    for (const bad of ["../x", "a/b", "", "a".repeat(129), "a b", undefined])
      assert.equal(isValidSessionId(bad), false);
    assert.throws(() => writeSessionState(root, { ...fresh(), sessionId: "../escape" }));

    const state: SessionState = { ...fresh("s2"), prompts: 4, approvedSpec: { text: SPEC, approvedAt: NOW } };
    writeSessionState(root, state, NOW);
    assert.deepEqual(readSessionState(root, "s2"), { ...state, pending: undefined, updatedAt: NOW });

    writeFileSync(join(sessionStateDir(root), "s3.json"), "{ not json");
    assert.deepEqual(readSessionState(root, "s3"), fresh("s3"));
    writeFileSync(
      join(sessionStateDir(root), "s4.json"),
      JSON.stringify({ version: 1, sessionId: "other", prompts: 9 }),
    );
    assert.equal(readSessionState(root, "s4").prompts, 0, "a file for another session is not trusted");
    assert.ok(readFileSync(join(sessionStateDir(root), "s2.json"), "utf8").endsWith("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("regression: a secret typed into a prompt is not saved, and the session files are ignored by git", async () => {
  const root = project();
  try {
    const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const { supervisor } = fakeSupervisor({ kind: "questions", questions: ["Which region?"] });
    const step = await refinePrompt(options(root, `task: deploy with token ${token}`, fresh(), supervisor));
    writeSessionState(root, { ...step.state, approvedSpec: { text: `use ${token}`, approvedAt: NOW } }, NOW);

    const file = join(sessionStateDir(root), "s1.json");
    const saved = readFileSync(file, "utf8");
    assert.ok(!saved.includes(token), "the token is redacted before the file is written");
    assert.ok(readSessionState(root, "s1").pending?.originalPrompt.startsWith("deploy with token "));

    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["check-ignore", "-q", file], { cwd: root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("regression: a slash command typed while a refinement waits runs, and the refinement keeps waiting", async () => {
  const root = project();
  try {
    const pending: SessionState = {
      ...fresh(),
      prompts: 1,
      pending: {
        stage: "questions",
        originalPrompt: "add export",
        questions: ["CSV or JSON?"],
        draft: "",
        replies: [],
        startedAt: NOW,
      },
    };
    const { supervisor, requests } = fakeSupervisor();
    const step = await refinePrompt(options(root, "/next", pending, supervisor));
    assert.deepEqual(step.outcome, { kind: "pass" });
    assert.deepEqual(step.state.pending, pending.pending);
    assert.equal(requests.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
