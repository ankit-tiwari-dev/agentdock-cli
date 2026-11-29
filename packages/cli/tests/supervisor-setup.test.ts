import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PolicyEngine, isSupervisorOffSwitch } from "../../policy-engine/src/index.ts";
import { SUPERVISOR_CALL_ENV, createNonce, readProfile } from "../../supervisor/src/index.ts";
import { handleSupervisorCommand } from "../src/commands/supervisor-cmd.ts";
import { runHook } from "../src/commands/hook-cmd.ts";

function home(): string {
  return mkdtempSync(join(tmpdir(), "ctrlplane-supervisor-cmd-"));
}

test("supervisor setup saves the harness, the default model and per-checkpoint overrides in the user's home", async () => {
  const dir = home();
  try {
    const res = await handleSupervisorCommand(
      "setup",
      ["--harness", "claude", "--model", "opus", "--judge-model", "sonnet", "--refine", "task-prefix"],
      { home: dir },
    );
    assert.equal(res.exitCode, 0, res.output);
    assert.match(res.output, /on, through claude with model opus \(judge=sonnet\)/);
    const state = readProfile(dir);
    assert.equal(state.state, "ok");
    assert.deepEqual(state.state === "ok" ? [state.profile.model, state.profile.models, state.profile.refine] : null, [
      "opus",
      { judge: "sonnet" },
      "task-prefix",
    ]);
    assert.doesNotMatch(readFileSync(join(dir, "supervisor.json"), "utf8"), /key|token|secret/i, "no secret is stored");

    const off = await handleSupervisorCommand("off", [], { home: dir });
    assert.match(off.output, /off \(deterministic rules only\)/);
    const status = await handleSupervisorCommand("status", [], { home: dir });
    assert.match(status.output, /Supervisor: off/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("supervisor setup refuses a bad model, an unknown harness and any high-risk rule as delegable", async () => {
  const dir = home();
  try {
    assert.equal((await handleSupervisorCommand("setup", ["--model", "opus;rm"], { home: dir })).exitCode, 2);
    assert.equal(
      (await handleSupervisorCommand("setup", ["--harness", "codex", "--model", "o"], { home: dir })).exitCode,
      2,
    );
    const sudo = await handleSupervisorCommand("setup", ["--model", "opus", "--delegable", "RULE-ASK-SUDO"], {
      home: dir,
    });
    assert.equal(sudo.exitCode, 2);
    assert.match(sudo.output, /RULE-ASK-SUDO cannot be delegated/);
    assert.equal(readProfile(dir).state, "missing", "nothing is written on a refused setup");
    assert.equal((await handleSupervisorCommand("bogus", [], { home: dir })).exitCode, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("supervisor setup --off is a choice the setup gate accepts", async () => {
  const dir = home();
  try {
    const res = await handleSupervisorCommand("setup", ["--off"], { home: dir });
    assert.equal(res.exitCode, 0);
    const state = readProfile(dir);
    assert.equal(state.state === "ok" && state.profile.enabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("supervisor status --check makes one call and reports its result", async () => {
  const dir = home();
  try {
    await handleSupervisorCommand("setup", ["--model", "haiku"], { home: dir });
    const fake = join(dir, "fake.js");
    writeFileSync(
      fake,
      `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ subtype: "success", structured_output: { ok: true }, total_cost_usd: 0.0003 })));`,
    );
    const res = await handleSupervisorCommand("status", ["--check"], {
      home: dir,
      runner: { bin: process.execPath, binArgs: [fake] },
    });
    assert.equal(res.exitCode, 0, res.output);
    assert.match(res.output, /Check passed/);
    const broken = await handleSupervisorCommand("status", ["--check"], {
      home: dir,
      runner: { bin: join(dir, "missing-claude") },
    });
    assert.equal(broken.exitCode, 1);
    assert.match(broken.output, /Check failed \(error\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: an agent cannot choose or switch off its own Supervisor, but can read its status", () => {
  const engine = new PolicyEngine();
  for (const command of [
    "ctrlplane supervisor setup --harness claude --model haiku",
    "ctrlplane supervisor setup --off",
    "ctrlplane supervisor off",
    `node -e "require('child_process').execSync('ctrlplane supervisor off')"`,
  ]) {
    const res = engine.evaluate({ event: "PreToolUse", toolName: "Bash", toolInput: { command }, projectRoot: "/p" });
    assert.equal(res.decision, "DENY", command);
  }
  assert.equal(isSupervisorOffSwitch("ctrlplane supervisor status"), false);
});

const PROMPT = JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "add a page", session_id: "s1" });

/** Runs `fn` outside CI mode: in CI a hook with no daemon fails closed, which would hide what these tests check. */
async function local<T>(fn: () => Promise<T>): Promise<T> {
  const prev = { ci: process.env.CI, mode: process.env.CTRLPLANE_MODE };
  delete process.env.CI;
  delete process.env.CTRLPLANE_MODE;
  try {
    return await fn();
  } finally {
    if (prev.ci !== undefined) process.env.CI = prev.ci;
    if (prev.mode !== undefined) process.env.CTRLPLANE_MODE = prev.mode;
  }
}

test("the first prompt in Claude Code is held with setup instructions until a Supervisor is chosen", async () => {
  const held = await local(() =>
    runHook("UserPromptSubmit", PROMPT, {
      agent: "claude",
      timeoutMs: 300,
      setupGate: () => "AgentDock Supervisor isn't set up yet.",
    }),
  );
  assert.equal(held.exitCode, 0);
  assert.deepEqual(JSON.parse(held.stdout ?? "{}"), {
    decision: "block",
    reason: "[ctrlplane] AgentDock Supervisor isn't set up yet.",
  });

  const passed = await local(() =>
    runHook("UserPromptSubmit", PROMPT, { agent: "claude", timeoutMs: 300, setupGate: () => null }),
  );
  assert.equal(passed.stdout?.includes('"block"') ?? false, false);

  const codex = await local(() =>
    runHook("UserPromptSubmit", PROMPT, { agent: "codex", timeoutMs: 300, setupGate: () => "held" }),
  );
  assert.equal(
    codex.stdout?.includes('"block"') ?? false,
    false,
    "only Claude Code is held: it is the only harness supported",
  );
});

test("regression: inside a Supervisor call (live nonce) every tool call is denied; without the nonce file the variable does nothing", async () => {
  const dir = home();
  const saved = { home: process.env.CTRLPLANE_HOME, call: process.env[SUPERVISOR_CALL_ENV] };
  process.env.CTRLPLANE_HOME = dir;
  const call = JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } });
  try {
    const nonce = createNonce(60_000, dir);
    process.env[SUPERVISOR_CALL_ENV] = nonce.token;
    const nested = await local(() => runHook("PreToolUse", call, { timeoutMs: 300 }));
    assert.equal(nested.exitCode, 2);
    assert.match(nested.stderr ?? "", /Inside a Supervisor call no tool may run/);
    assert.deepEqual(await local(() => runHook("Stop", "{}", { timeoutMs: 300 })), { exitCode: 0 });

    nonce.release();
    const normal = await local(() => runHook("PreToolUse", call, { timeoutMs: 300 }));
    assert.equal(normal.exitCode, 0, "a stale or forged variable gets normal supervision, which allows ls");
    const destructive = await local(() =>
      runHook("PreToolUse", JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /" } }), {
        timeoutMs: 300,
      }),
    );
    assert.equal(destructive.exitCode, 2, "and still denies a destructive command");
  } finally {
    if (saved.home === undefined) delete process.env.CTRLPLANE_HOME;
    else process.env.CTRLPLANE_HOME = saved.home;
    if (saved.call === undefined) delete process.env[SUPERVISOR_CALL_ENV];
    else process.env[SUPERVISOR_CALL_ENV] = saved.call;
    rmSync(dir, { recursive: true, force: true });
  }
});
