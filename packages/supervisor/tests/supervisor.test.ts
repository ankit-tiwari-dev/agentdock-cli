import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PolicyAction } from "../../core/src/index.ts";
import { BUILTIN_RULES } from "../../policy-engine/src/index.ts";
import { StorageEngine } from "../../storage/src/index.ts";
import {
  DELEGATION_CANDIDATES,
  SUPERVISOR_CALL_ENV,
  buildInput,
  combine,
  createNonce,
  isLiveNonce,
  isNestedSupervisorCall,
  modelFor,
  parseProfile,
  readHarnessOutput,
  readProfile,
  recordRun,
  runSupervisor,
  setupGateMessage,
  supervisorArgs,
  validate,
  writeProfile,
  type JsonSchema,
  type SupervisorProfile,
  type SupervisorVerdict,
} from "../src/index.ts";

function home(): string {
  return mkdtempSync(join(tmpdir(), "ctrlplane-supervisor-home-"));
}

const PROFILE: SupervisorProfile = {
  version: 1,
  enabled: true,
  backend: "claude-cli",
  harness: "claude",
  model: "opus",
  models: { judge: "sonnet" },
  refine: "first-prompt",
  delegable: [],
  configuredAt: 1,
};

// Built at run time so the repo holds no token-shaped literal for the secret scan to flag.
const FAKE_TOKEN = "ghp_" + "1111".repeat(9);

const VERDICT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["ALLOW", "DENY", "ASK"] },
    reason: { type: "string", maxLength: 50 },
  },
  required: ["verdict", "reason"],
  additionalProperties: false,
};

test("a profile round-trips, and modelFor uses the per-checkpoint override before the default", () => {
  const dir = home();
  try {
    assert.deepEqual(readProfile(dir), { state: "missing" });
    writeProfile(PROFILE, dir);
    const state = readProfile(dir);
    assert.equal(state.state, "ok");
    if (state.state !== "ok") return;
    assert.equal(modelFor(state.profile, "judge"), "sonnet");
    assert.equal(modelFor(state.profile, "verifier"), "opus");
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.endsWith(".tmp")),
      [],
      "no temp file is left behind",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed profile is reported, never half-read", () => {
  const bad: [unknown, RegExp][] = [
    [null, /JSON object/],
    [{ ...PROFILE, version: 2 }, /version/],
    [{ ...PROFILE, harness: "codex" }, /harness/],
    [{ ...PROFILE, model: "opus; rm -rf /" }, /model/],
    [{ ...PROFILE, models: { planner: "opus" } }, /not a checkpoint/],
    [{ ...PROFILE, refine: "always" }, /refine/],
    [{ ...PROFILE, delegable: "RULE-ASK-SUDO" }, /delegable/],
  ];
  for (const [raw, message] of bad) assert.throws(() => parseProfile(raw), message, JSON.stringify(raw));
  const dir = home();
  try {
    writeFileSync(join(dir, "supervisor.json"), "{not json");
    assert.equal(readProfile(dir).state, "invalid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: combine never changes a Layer-1 ALLOW or DENY, and only a delegable ask can become ALLOW", () => {
  const actions: PolicyAction[] = ["ALLOW", "DENY", "INSTRUCT", "REQUIRE_MANUAL_APPROVAL"];
  const verdicts: (SupervisorVerdict | undefined)[] = ["ALLOW", "DENY", "ASK", undefined];
  for (const layer1 of actions) {
    for (const layer2 of verdicts) {
      for (const ruleId of [undefined, "RULE-ASK-SUDO", "DESIGN-five-pages"]) {
        const out = combine(layer1, ruleId, layer2, { delegable: ruleId ? [ruleId] : [] });
        if (layer1 !== "REQUIRE_MANUAL_APPROVAL") assert.equal(out, layer1, `${layer1}/${layer2}`);
        else if (layer2 === "DENY") assert.equal(out, "DENY");
        else assert.equal(out, "REQUIRE_MANUAL_APPROVAL", `${ruleId} is not a delegation candidate`);
      }
    }
  }
});

test("only the two reviewed ask rules are delegable; every other ask stays human-only, even when a profile lists it", () => {
  assert.deepEqual([...DELEGATION_CANDIDATES].sort(), ["RULE-ASK-ADD-DEPENDENCY", "RULE-GIT-STAGE-ALL"]);
  const asks = BUILTIN_RULES.filter((r) => r.action === "REQUIRE_MANUAL_APPROVAL").map((r) => r.id);
  assert.ok(asks.includes("RULE-ASK-SUDO") && asks.includes("RULE-PKG-PUBLISH"));
  for (const id of DELEGATION_CANDIDATES) assert.ok(asks.includes(id), `${id} is an ask rule in the catalog`);
  for (const id of asks.filter((a) => !DELEGATION_CANDIDATES.has(a))) {
    assert.equal(DELEGATION_CANDIDATES.has(id), false, id);
    assert.equal(combine("REQUIRE_MANUAL_APPROVAL", id, "ALLOW", { delegable: [id] }), "REQUIRE_MANUAL_APPROVAL", id);
  }
});

test("regression: a call that also matched a human-only ask is never allowed by the Supervisor", () => {
  const profile = { delegable: [...DELEGATION_CANDIDATES] };
  assert.equal(combine("REQUIRE_MANUAL_APPROVAL", ["RULE-ASK-ADD-DEPENDENCY"], "ALLOW", profile), "ALLOW");
  assert.equal(
    combine("REQUIRE_MANUAL_APPROVAL", ["RULE-ASK-ADD-DEPENDENCY", "RULE-ASK-SUDO"], "ALLOW", profile),
    "REQUIRE_MANUAL_APPROVAL",
  );
  assert.equal(combine("REQUIRE_MANUAL_APPROVAL", [], "ALLOW", profile), "REQUIRE_MANUAL_APPROVAL");
  assert.equal(
    combine("REQUIRE_MANUAL_APPROVAL", ["RULE-GIT-STAGE-ALL"], "ALLOW", { delegable: ["RULE-ASK-ADD-DEPENDENCY"] }),
    "REQUIRE_MANUAL_APPROVAL",
    "the profile narrows the list",
  );
});

test("a nonce is live only while its file exists and has not expired; the variable alone proves nothing", () => {
  const dir = home();
  const env = { CTRLPLANE_HOME: dir } as NodeJS.ProcessEnv;
  try {
    const nonce = createNonce(60_000, dir);
    assert.equal(isLiveNonce(nonce.token, dir), true);
    assert.equal(isNestedSupervisorCall({ ...env, [SUPERVISOR_CALL_ENV]: nonce.token }), true);
    assert.equal(isNestedSupervisorCall({ ...env, [SUPERVISOR_CALL_ENV]: "0".repeat(32) }), false, "no such nonce");
    assert.equal(isNestedSupervisorCall({ ...env, [SUPERVISOR_CALL_ENV]: "../../etc/passwd" }), false);
    assert.equal(isLiveNonce(nonce.token, dir, Date.now() + 120_000), false, "expired");
    nonce.release();
    assert.equal(isLiveNonce(nonce.token, dir), false, "released");
    assert.equal(isNestedSupervisorCall(env), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validate checks types, enums, lengths and refuses unknown keys", () => {
  assert.equal(validate(VERDICT_SCHEMA, { verdict: "ALLOW", reason: "fine" }), null);
  assert.match(validate(VERDICT_SCHEMA, { verdict: "MAYBE", reason: "x" }) ?? "", /must be one of/);
  assert.match(validate(VERDICT_SCHEMA, { verdict: "ALLOW" }) ?? "", /reason is missing/);
  assert.match(validate(VERDICT_SCHEMA, { verdict: "ALLOW", reason: "x", extra: 1 }) ?? "", /not allowed/);
  assert.match(validate(VERDICT_SCHEMA, { verdict: "ALLOW", reason: "x".repeat(51) }) ?? "", /longer than 50/);
  assert.match(validate({ type: "array", items: { type: "integer" }, maxItems: 2 }, [1, 2.5]) ?? "", /whole number/);
  assert.match(validate(VERDICT_SCHEMA, []) ?? "", /must be an object/);
});

test("buildInput redacts before it measures, caps each section, and never splits a character", () => {
  const input = buildInput([
    { title: "Diff", body: `token=${FAKE_TOKEN}\n`, maxBytes: 1000 },
    { title: "Big", body: "é".repeat(500), maxBytes: 101 },
  ]);
  assert.ok(!input.text.includes(FAKE_TOKEN), "the secret is redacted");
  assert.deepEqual(input.truncated, ["Big"]);
  assert.ok(!input.text.includes("�"), "no broken character");
  assert.match(input.sha256, /^[0-9a-f]{64}$/);
  assert.equal(input.bytes, Buffer.byteLength(input.text));
});

test("regression: the Supervisor runs with no tools, no MCP servers, no settings and no hooks", () => {
  const args = supervisorArgs({ model: "opus", systemPrompt: "p", schema: VERDICT_SCHEMA });
  const value = (name: string) => args[args.indexOf(name) + 1];
  assert.equal(value("--tools"), "");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(value("--setting-sources"), "");
  assert.deepEqual(JSON.parse(value("--settings")), { disableAllHooks: true });
  assert.equal(value("--permission-mode"), "dontAsk");
  assert.ok(args.includes("--no-session-persistence"));
  assert.ok(!args.includes("--bare"), "--bare would drop the developer's login");
});

test("readHarnessOutput takes structured_output and refuses errors and answers off the schema", () => {
  const ok = readHarnessOutput(
    JSON.stringify({
      subtype: "success",
      is_error: false,
      structured_output: { verdict: "DENY", reason: "x" },
      total_cost_usd: 0.01,
    }),
    VERDICT_SCHEMA,
  );
  assert.deepEqual(ok, { status: "ok", output: { verdict: "DENY", reason: "x" }, costUsd: 0.01 });
  assert.equal(readHarnessOutput("not json", VERDICT_SCHEMA).status, "invalid");
  assert.equal(
    readHarnessOutput(JSON.stringify({ subtype: "error_max_turns", is_error: true }), VERDICT_SCHEMA).status,
    "error",
  );
  assert.equal(
    readHarnessOutput(JSON.stringify({ subtype: "success", structured_output: { verdict: "OK" } }), VERDICT_SCHEMA)
      .status,
    "invalid",
  );
});

/** A fake harness: prints what `mode` says, and records its env and cwd so the test can check the isolation. */
function fakeHarness(dir: string, mode: "ok" | "sleep" | "bad"): string {
  const script = join(dir, "fake-claude.js");
  writeFileSync(
    script,
    `const fs = require("fs");
let input = ""; process.stdin.on("data", (d) => (input += d)); process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(join(dir, "seen.json"))}, JSON.stringify({ cwd: process.cwd(), nonce: process.env.${SUPERVISOR_CALL_ENV}, input, args: process.argv.slice(2) }));
  if (${JSON.stringify(mode)} === "sleep") return setTimeout(() => {}, 60000);
  const out = ${JSON.stringify(mode)} === "ok" ? { verdict: "ASK", reason: "needs a human" } : { verdict: "LATER" };
  process.stdout.write(JSON.stringify({ subtype: "success", is_error: false, structured_output: out, total_cost_usd: 0.002 }));
});`,
  );
  return script;
}

function request(budgetMs = 20_000) {
  return {
    checkpoint: "judge" as const,
    model: "sonnet",
    systemPrompt: "judge",
    input: buildInput([{ title: "Call", body: "git push origin main", maxBytes: 500 }]),
    schema: VERDICT_SCHEMA,
    budgetMs,
  };
}

test("runSupervisor: an answer comes back from an empty temp folder, with a live nonce that is gone afterwards", async () => {
  const dir = home();
  try {
    const script = fakeHarness(dir, "ok");
    const result = await runSupervisor(request(), { bin: process.execPath, binArgs: [script], home: dir });
    assert.equal(result.status, "ok");
    assert.deepEqual(result.status === "ok" ? result.output : null, { verdict: "ASK", reason: "needs a human" });
    const seen = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(join(dir, "seen.json"), "utf8")));
    assert.match(seen.cwd, /ctrlplane-supervisor-/);
    assert.equal(existsSync(seen.cwd), false, "the temp folder is removed");
    assert.match(seen.nonce, /^[0-9a-f]{32}$/);
    assert.equal(isLiveNonce(seen.nonce, dir), false, "the nonce is released");
    assert.match(seen.input, /git push origin main/, "the input goes in on stdin");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runSupervisor reports a timeout, an answer off the schema and a missing harness, and never throws", async () => {
  const dir = home();
  try {
    const slow = await runSupervisor(request(500), {
      bin: process.execPath,
      binArgs: [fakeHarness(dir, "sleep")],
      home: dir,
    });
    assert.equal(slow.status, "timeout");
    const bad = await runSupervisor(request(), {
      bin: process.execPath,
      binArgs: [fakeHarness(dir, "bad")],
      home: dir,
    });
    assert.equal(bad.status, "invalid");
    const missing = await runSupervisor(request(), { bin: join(dir, "no-such-claude"), home: dir });
    assert.equal(missing.status, "error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recordRun stores one redacted row per call, with the input's hash and size but not the input", () => {
  const storage = new StorageEngine(":memory:");
  try {
    const req = request();
    recordRun(storage, req, { status: "timeout", detail: `slow ${FAKE_TOKEN}`, durationMs: 1234 }, { sessionId: "s1" });
    const [row] = storage.listSupervisorRuns({ sessionId: "s1" });
    assert.equal(row.status, "timeout");
    assert.equal(row.checkpoint, "judge");
    assert.equal(row.inputSha256, req.input.sha256);
    assert.ok(!row.reason?.includes(FAKE_TOKEN), "the reason is redacted");
    assert.equal(JSON.stringify(row).includes("git push origin main"), false, "the input itself is not stored");
  } finally {
    storage.close();
  }
});

test("the setup gate holds a prompt until a Supervisor is chosen or turned off, and never in CI", () => {
  const dir = home();
  try {
    assert.match(setupGateMessage({ ci: false, home: dir }) ?? "", /isn't set up yet.*ctrlplane supervisor setup/);
    assert.equal(setupGateMessage({ ci: true, home: dir }), null);
    writeFileSync(join(dir, "supervisor.json"), "{broken");
    assert.match(setupGateMessage({ ci: false, home: dir }) ?? "", /settings are broken/);
    writeProfile({ ...PROFILE, enabled: false }, dir);
    assert.equal(setupGateMessage({ ci: false, home: dir }), null, "rules only is a choice too");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: runner.ts is the only shipped file that starts the harness CLI", () => {
  const root = join(import.meta.dirname, "..", "..");
  const starters: string[] = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const path = join(entry.parentPath, entry.name);
    if (!/[\\/]src[\\/]/.test(path)) continue;
    const text = readFileSync(path, "utf8");
    if (/CTRLPLANE_CLAUDE_BIN|["']--json-schema["']|execFile\(\s*["']claude["']|spawn\(\s*["']claude["']/.test(text))
      starters.push(
        path
          .slice(root.length + 1)
          .split("\\")
          .join("/"),
      );
  }
  assert.deepEqual(starters, ["supervisor/src/runner.ts"]);
});
