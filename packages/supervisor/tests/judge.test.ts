import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DELEGATION_CANDIDATES,
  filterQuestions,
  judgeToolCall,
  readAgentQuestions,
  readVerdictCache,
  type JudgeOptions,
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
  models: { judge: "sonnet" },
  refine: "first-prompt",
  delegable: [...DELEGATION_CANDIDATES],
  configuredAt: 1,
};

/** A Supervisor that answers with the queued outputs, keeping every request it was sent. */
function fake(...outputs: (unknown | SupervisorResult)[]) {
  const requests: SupervisorRequest[] = [];
  return {
    requests,
    supervisor: {
      call: async (request: SupervisorRequest): Promise<SupervisorResult> => {
        requests.push(request);
        const next = outputs.shift();
        if (next && typeof next === "object" && "status" in (next as object)) return next as SupervisorResult;
        return { status: "ok", output: next, durationMs: 1 };
      },
    },
  };
}

function withProject<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "ctrlplane-judge-"));
  return fn(root).finally(() => rmSync(root, { recursive: true, force: true }));
}

function options(root: string, over: Partial<JudgeOptions>): JudgeOptions {
  return {
    toolName: "Bash",
    toolInput: { command: "npm install zod" },
    ruleIds: ["RULE-ASK-ADD-DEPENDENCY"],
    ruleReason: "Adding a dependency is a design decision.",
    projectRoot: root,
    profile: PROFILE,
    supervisor: fake().supervisor,
    sessionId: "sess-1",
    ...over,
  };
}

test("the judge decides a delegable ask through combine, and a human-only ask never reaches the model", () =>
  withProject(async (root) => {
    const f = fake({ verdict: "ALLOW", reason: "zod is the validator D-12 names" });
    const allowed = await judgeToolCall(options(root, { supervisor: f.supervisor }));
    assert.equal(allowed.decision, "ALLOW");
    assert.match(allowed.reason, /D-12/);
    assert.equal(f.requests[0].checkpoint, "judge");
    assert.equal(f.requests[0].model, "sonnet");
    assert.equal(f.requests[0].budgetMs, 40_000);
    assert.match(f.requests[0].input.text, /npm install zod/);

    const mixed = fake({ verdict: "ALLOW", reason: "x" });
    const step = await judgeToolCall(
      options(root, { ruleIds: ["RULE-ASK-ADD-DEPENDENCY", "RULE-ASK-SUDO"], supervisor: mixed.supervisor }),
    );
    assert.equal(step.decision, "REQUIRE_MANUAL_APPROVAL");
    assert.equal(mixed.requests.length, 0, "no model call for a call with a human-only ask");

    const narrowed = fake({ verdict: "ALLOW", reason: "x" });
    const off = await judgeToolCall(
      options(root, { profile: { ...PROFILE, delegable: [] }, supervisor: narrowed.supervisor }),
    );
    assert.equal(off.decision, "REQUIRE_MANUAL_APPROVAL");
    assert.equal(narrowed.requests.length, 0);
  }));

test("a DENY is kept, an ASK and every failure stay an ask", () =>
  withProject(async (root) => {
    const cases: [unknown, string][] = [
      [{ verdict: "DENY", reason: "D-15: no npm dependency in backend/" }, "DENY"],
      [{ verdict: "ASK", reason: "a product choice" }, "REQUIRE_MANUAL_APPROVAL"],
      [{ status: "timeout", detail: "no answer in 40 s", durationMs: 40_000 }, "REQUIRE_MANUAL_APPROVAL"],
    ];
    for (const [i, [output, decision]] of cases.entries()) {
      const step = await judgeToolCall(
        options(root, { supervisor: fake(output).supervisor, toolInput: { command: `npm install pkg${i}` } }),
      );
      assert.equal(step.decision, decision, JSON.stringify(output));
    }
    const noKey = await judgeToolCall(options(root, { supervisor: { problem: "no key saved" } }));
    assert.deepEqual([noKey.decision, noKey.reason], ["REQUIRE_MANUAL_APPROVAL", "no key saved"]);
  }));

test("the same call in the same session is judged once; the cache never outranks the current profile", () =>
  withProject(async (root) => {
    const f = fake({ verdict: "ALLOW", reason: "fine" });
    await judgeToolCall(options(root, { supervisor: f.supervisor }));
    const again = await judgeToolCall(
      options(root, { supervisor: f.supervisor, toolInput: { command: "npm install zod" } }),
    );
    assert.deepEqual([again.decision, again.cached, f.requests.length], ["ALLOW", true, 1]);
    assert.equal(readVerdictCache(root, "sess-1").length, 1);

    const revoked = await judgeToolCall(options(root, { profile: { ...PROFILE, delegable: [] } }));
    assert.equal(revoked.decision, "REQUIRE_MANUAL_APPROVAL");
    const otherSession = fake({ verdict: "DENY", reason: "no" });
    await judgeToolCall(options(root, { sessionId: "sess-2", supervisor: otherSession.supervisor }));
    assert.equal(otherSession.requests.length, 1, "each session has its own cache");
  }));

test("regression: an ALLOW for staging everything is not reused after new files appear", () =>
  withProject(async (root) => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "a.ts"), "export {};\n");
    const stage = { toolInput: { command: "git add -A" }, ruleIds: ["RULE-GIT-STAGE-ALL"] };
    const f = fake({ verdict: "ALLOW", reason: "only a.ts" }, { verdict: "DENY", reason: ".env holds secrets" });
    assert.equal((await judgeToolCall(options(root, { ...stage, supervisor: f.supervisor }))).decision, "ALLOW");
    assert.match(f.requests[0].input.text, /\?\? a\.ts/);

    writeFileSync(join(root, ".env"), "TOKEN=x\n");
    const after = await judgeToolCall(options(root, { ...stage, supervisor: f.supervisor }));
    assert.deepEqual([after.decision, after.cached, f.requests.length], ["DENY", false, 2]);
  }));

const QUESTIONS = {
  questions: [
    {
      question: "Which validator?",
      header: "Validator",
      multiSelect: false,
      options: [{ label: "zod" }, { label: "valibot" }],
    },
    { question: "Where do tests go?", header: "Tests", options: [{ label: "tests/" }, { label: "src/__tests__" }] },
  ],
};

test("only single-select questions without preset answers can be filtered", () => {
  assert.equal(readAgentQuestions(QUESTIONS)?.length, 2);
  const multi = { questions: [{ ...QUESTIONS.questions[0], multiSelect: true }] };
  assert.equal(readAgentQuestions(multi), null);
  assert.equal(readAgentQuestions({ ...QUESTIONS, answers: {} }), null);
  assert.equal(readAgentQuestions({ questions: [QUESTIONS.questions[0], QUESTIONS.questions[0]] }), null);
  assert.equal(readAgentQuestions({ questions: [{ question: "x", options: [{ label: "only" }] }] }), null);
  assert.equal(readAgentQuestions({}), null);
});

test("the question filter answers all or nothing, and only with each question's own options", () =>
  withProject(async (root) => {
    const run = (output: unknown) =>
      filterQuestions({
        toolInput: QUESTIONS,
        projectRoot: root,
        profile: PROFILE,
        supervisor: fake(output).supervisor,
      });
    const full = await run({
      kind: "answer",
      answers: [
        { index: 0, label: "zod", source: "D-12" },
        { index: 1, label: "tests/", source: "CLAUDE.md" },
      ],
      why: "",
    });
    assert.deepEqual(full.answers, { "Which validator?": "zod", "Where do tests go?": "tests/" });
    assert.match(full.note ?? "", /Which validator\? → zod \(D-12\)/);

    const partial = await run({ kind: "answer", answers: [{ index: 0, label: "zod", source: "D-12" }], why: "" });
    const invented = await run({
      kind: "answer",
      answers: [
        { index: 0, label: "yup", source: "D-12" },
        { index: 1, label: "tests/", source: "CLAUDE.md" },
      ],
      why: "",
    });
    const twice = await run({
      kind: "answer",
      answers: [
        { index: 0, label: "zod", source: "D-12" },
        { index: 0, label: "zod", source: "D-12" },
      ],
      why: "",
    });
    const passed = await run({ kind: "pass", answers: [], why: "a product choice" });
    for (const step of [partial, invented, twice, passed]) assert.equal(step.answers, undefined);
    assert.equal(passed.run?.verdict, "pass");
  }));
