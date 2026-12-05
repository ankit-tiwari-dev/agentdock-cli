import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_STOP_BLOCKS,
  answerTurnQuestion,
  explanationMessage,
  snapshotTree,
  mayAskQuestion,
  stopStateFor,
  turnWork,
  verifyTurn,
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
  models: { verifier: "sonnet" },
  refine: "first-prompt",
  delegable: [],
  configuredAt: 1,
};

function fake(...outputs: unknown[]) {
  const requests: SupervisorRequest[] = [];
  return {
    requests,
    supervisor: {
      call: async (request: SupervisorRequest): Promise<SupervisorResult> => {
        requests.push(request);
        const next = outputs.shift();
        if (next && typeof next === "object" && "status" in next) return next as SupervisorResult;
        return { status: "ok", output: next, durationMs: 1 };
      },
    },
  };
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "ctrlplane-verify-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  git("add", "a.ts");
  git("commit", "-q", "-m", "base");
  return root;
}

test("the work is the diff since the session began, new files included; secrets files are never sent", () => {
  const root = repo();
  try {
    assert.equal(turnWork(root, undefined), null, "no base, no verification");
    const base = snapshotTree(root);
    assert.match(base ?? "", /^[0-9a-f]{40}$/);
    const clean = turnWork(root, base);
    assert.deepEqual([clean?.diff, clean?.newFiles], ["", []]);

    writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
    writeFileSync(join(root, ".env"), "TOKEN=secret-value\n");
    mkdirSync(join(root, ".ctrlplane"));
    writeFileSync(join(root, ".ctrlplane", "x.json"), "{}");
    const work = turnWork(root, base);
    assert.match(work?.diff ?? "", /\+export const a = 2;/);
    assert.match(work?.diff ?? "", /b\.ts[\s\S]*\+export const b = 1;/);
    assert.deepEqual(work?.newFiles, ["changed .env (not sent: may hold secrets)"]);
    assert.equal(work?.diff.includes("secret-value"), false);
    assert.equal(work?.diff.includes(".ctrlplane"), false);
    assert.notEqual(work?.hash, clean?.hash);

    // A commit inside the session is still part of its work.
    execFileSync("git", ["add", "a.ts"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "work"], { cwd: root });
    assert.match(turnWork(root, base)?.diff ?? "", /\+export const a = 2;/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the stop block count starts again with each developer prompt", () => {
  const state: SessionState = { version: 1, sessionId: "s", prompts: 3, updatedAt: 0 };
  assert.deepEqual(stopStateFor(state), { prompt: 3, blocks: 0 });
  const blocked = { ...state, stop: { prompt: 3, blocks: MAX_STOP_BLOCKS, verifiedHash: "h" } };
  assert.equal(stopStateFor(blocked).blocks, MAX_STOP_BLOCKS);
  assert.deepEqual(stopStateFor({ ...blocked, prompts: 4 }), { prompt: 4, blocks: 0 });
});

test("the question check calls the model only for a reply that asks something, and needs a source", async () => {
  assert.equal(mayAskQuestion("Done: the export works."), false);
  assert.equal(mayAskQuestion("Should the export use CSV or JSON?"), true);
  const root = mkdtempSync(join(tmpdir(), "ctrlplane-verify-"));
  try {
    const opts = { projectRoot: root, profile: PROFILE };
    const none = fake();
    assert.deepEqual(await answerTurnQuestion({ ...opts, message: "All done.", supervisor: none.supervisor }), {});
    assert.equal(none.requests.length, 0);

    const answered = await answerTurnQuestion({
      ...opts,
      message: "Use zod or yup?",
      supervisor: fake({ kind: "answer", answer: "Use zod.", source: "D-12", why: "" }).supervisor,
    });
    assert.deepEqual(answered.answer, { text: "Use zod.", source: "D-12" });
    assert.equal(answered.run?.request.budgetMs, 20_000);

    const unsourced = await answerTurnQuestion({
      ...opts,
      message: "Use zod or yup?",
      supervisor: fake({ kind: "answer", answer: "Use zod.", source: " ", why: "" }).supervisor,
    });
    assert.equal(unsourced.answer, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the verifier reads the spec and the work; a drift with nothing to fix counts as complete", async () => {
  const root = repo();
  try {
    const work = { hash: "h", diff: "+export const a = 2;", newFiles: [] };
    const f = fake({
      verdict: "drifted",
      issues: ["Remove the JSON export: out of scope."],
      explanation: "Added CSV.",
      checkByHand: [],
    });
    const drifted = await verifyTurn({
      work,
      projectRoot: root,
      profile: PROFILE,
      supervisor: f.supervisor,
      approvedSpec: "## Goal\nCSV",
    });
    assert.equal("verdict" in drifted && drifted.verdict, "drifted");
    assert.equal(f.requests[0].model, "sonnet");
    assert.equal(f.requests[0].budgetMs, 80_000);
    assert.match(f.requests[0].input.text, /## Goal\nCSV[\s\S]*\+export const a = 2;/);

    const empty = await verifyTurn({
      work,
      projectRoot: root,
      profile: PROFILE,
      supervisor: fake({ verdict: "drifted", issues: [" "], explanation: "x", checkByHand: [] }).supervisor,
    });
    assert.equal("verdict" in empty && empty.verdict, "complete");

    const failed = await verifyTurn({
      work,
      projectRoot: root,
      profile: PROFILE,
      supervisor: fake({ status: "timeout", detail: "no answer in 80 s", durationMs: 1 }).supervisor,
    });
    assert.equal("failed" in failed && failed.failed, "no answer in 80 s");

    const message = explanationMessage({ explanation: "Added CSV.", checkByHand: ["Large files"] }, ["Still JSON"]);
    assert.match(message, /Added CSV\.\n\nCheck by hand:\n- Large files\n\n.*after 2 tries:\n- Still JSON/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("regression: changes the developer made before the session are not counted as the agent's work", () => {
  const root = repo();
  try {
    writeFileSync(join(root, "a.ts"), "export const a = 9; // the developer's own work in progress\n");
    writeFileSync(join(root, "notes.md"), "the developer's notes\n");
    const base = snapshotTree(root);
    assert.match(base ?? "", /^[0-9a-f]{40}$/);
    assert.deepEqual(turnWork(root, base)?.diff, "", "nothing has changed since the session began");

    writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
    const work = turnWork(root, base);
    assert.match(work?.diff ?? "", /\+export const b = 1;/);
    assert.equal(work?.diff.includes("a = 9"), false);
    assert.equal(work?.diff.includes("notes.md"), false);
    assert.equal(
      execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).includes("A "),
      false,
      "the real index is untouched",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("regression: requests made after the spec was approved widen its scope for the verifier", async () => {
  const root = repo();
  try {
    const f = fake({ verdict: "complete", issues: [], explanation: "x", checkByHand: [] });
    await verifyTurn({
      work: { hash: "h", diff: "+x", newFiles: [] },
      projectRoot: root,
      profile: PROFILE,
      supervisor: f.supervisor,
      approvedSpec: "## Goal\nCSV export",
      laterPrompts: 2,
    });
    assert.match(f.requests[0].input.text, /sent 2 more prompts/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
