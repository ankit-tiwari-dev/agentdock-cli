import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCredential, readProfile, saveCredential, supervisorCredentialsPath } from "../../supervisor/src/index.ts";
import { handleSupervisorCommand } from "../src/commands/supervisor-cmd.ts";
import { detectClaudeCli } from "../src/commands/setup-wizard.ts";
import type { SetupIO } from "../src/terminal-io.ts";

// Built at run time so the repo holds no token-shaped literal for the secret scan to flag.
const KEY = "sk-ant-" + "api03-" + "Wz4".repeat(20);

function home(): string {
  return mkdtempSync(join(tmpdir(), "ctrlplane-wizard-"));
}

/** Answers the wizard's questions in order and records what it was asked. */
function scripted(answers: string[]): SetupIO & { asked: string[]; said: string[] } {
  const queue = [...answers];
  const asked: string[] = [];
  const said: string[] = [];
  const next = (q: string) => {
    asked.push(q);
    const a = queue.shift();
    if (a === undefined) throw new Error(`unexpected question: ${q}`);
    return Promise.resolve(a);
  };
  return {
    asked,
    said,
    say: (t) => said.push(t),
    ask: next,
    secret: next,
    choose: (q, choices) =>
      next(q).then((a) => {
        assert.ok(
          choices.some((c) => c.value === a),
          `answer '${a}' is one of: ${choices.map((c) => c.value).join(", ")}`,
        );
        return a;
      }),
  };
}

test("the wizard offers the detected Claude Code first, and switching to it can remove a saved key", async () => {
  const dir = home();
  try {
    saveCredential("anthropic", KEY, dir);
    const io = scripted(["claude-cli", "sonnet", "yes"]);
    const res = await handleSupervisorCommand("setup", [], { home: dir, io, detect: () => "/usr/local/bin/claude" });
    assert.equal(res.exitCode, 0, res.output);
    assert.match(io.asked[0], /I detected Claude Code installed on your PC.*no API key needed.*API key instead/);
    const state = readProfile(dir);
    assert.equal(state.state === "ok" && state.profile.backend, "claude-cli");
    assert.equal(state.state === "ok" && state.profile.model, "sonnet");
    assert.deepEqual(
      state.state === "ok" && [...state.profile.delegable].sort(),
      ["RULE-ASK-ADD-DEPENDENCY", "RULE-GIT-STAGE-ALL"],
      "the wizard delegates the two reviewed low-risk asks by default",
    );
    assert.equal(existsSync(supervisorCredentialsPath(dir)), false, "the saved key is removed");
    assert.match(res.output, /Removed the saved API key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without Claude Code the wizard goes to an API key, saves it to credentials.json by default, and never prints it", async () => {
  const dir = home();
  try {
    const io = scripted(["api", "anthropic", "file", KEY, "claude-opus-5-5"]);
    const res = await handleSupervisorCommand("setup", [], { home: dir, io, detect: () => null });
    assert.equal(res.exitCode, 0, res.output);
    assert.match(io.asked[0], /Claude Code was not found/);
    assert.match(io.asked[2], /Where should the key come from/);
    assert.equal(readCredential("anthropic", dir), KEY);
    const profileText = readFileSync(join(dir, "supervisor.json"), "utf8");
    assert.equal(profileText.includes(KEY), false, "the profile holds no key");
    assert.equal(res.output.includes(KEY), false, "the output never shows the key");
    assert.match(res.output, /API key: credentials.json \(saved\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the environment-variable key source is an explicit opt-in that stores nothing", async () => {
  const dir = home();
  try {
    const io = scripted(["api", "openai-compatible", "http://127.0.0.1:11434/v1", "env", "LOCAL_LLM_KEY", "llama3.2"]);
    const res = await handleSupervisorCommand("setup", [], { home: dir, io, detect: () => null, env: {} });
    assert.equal(res.exitCode, 0, res.output);
    const state = readProfile(dir);
    assert.deepEqual(state.state === "ok" && state.profile.api, {
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      keyEnv: "LOCAL_LLM_KEY",
    });
    assert.equal(existsSync(supervisorCredentialsPath(dir)), false);
    assert.match(res.output, /LOCAL_LLM_KEY environment variable \(not set\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripted setup takes a piped key, refuses a key-less provider and a public plain-http server", async () => {
  const dir = home();
  try {
    const piped = await handleSupervisorCommand(
      "setup",
      ["--provider", "anthropic", "--model", "claude-haiku-5-5", "--api-key-stdin"],
      { home: dir, readStdin: async () => `${KEY}\n` },
    );
    assert.equal(piped.exitCode, 0, piped.output);
    assert.equal(readCredential("anthropic", dir), KEY);
    assert.equal(piped.output.includes(KEY), false);

    const noKey = await handleSupervisorCommand("setup", ["--provider", "openai", "--model", "gpt-5"], { home: dir });
    assert.equal(noKey.exitCode, 2);
    assert.match(noKey.output, /No openai key is saved.*--api-key-stdin.*--api-key-env/);

    const plain = await handleSupervisorCommand(
      "setup",
      ["--provider", "openai-compatible", "--model", "m", "--base-url", "http://example.com/v1"],
      { home: dir },
    );
    assert.equal(plain.exitCode, 2);
    assert.match(plain.output, /https/);

    assert.equal(
      (
        await handleSupervisorCommand("setup", ["--harness", "claude", "--provider", "openai", "--model", "m"], {
          home: dir,
        })
      ).exitCode,
      2,
    );
    const back = await handleSupervisorCommand(
      "setup",
      ["--harness", "claude", "--model", "opus", "--clear-credentials"],
      {
        home: dir,
      },
    );
    assert.equal(back.exitCode, 0, back.output);
    assert.equal(existsSync(supervisorCredentialsPath(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("off --clear-credentials removes the key; setup with no flags and no terminal asks for flags", async () => {
  const dir = home();
  try {
    saveCredential("gemini", "AIza" + "Sy0Aa".repeat(7), dir);
    await handleSupervisorCommand("setup", ["--provider", "gemini", "--model", "gemini-2.5-flash"], { home: dir });
    const off = await handleSupervisorCommand("off", ["--clear-credentials"], { home: dir });
    assert.match(off.output, /off \(deterministic rules only\)[\s\S]*Removed the saved API key/);
    assert.equal(existsSync(supervisorCredentialsPath(dir)), false);
    const noTty = await handleSupervisorCommand("setup", [], { home: dir, interactive: false });
    assert.equal(noTty.exitCode, 2);
    assert.match(noTty.output, /No terminal to ask in/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status --check works on the api backend and never prints the key", async () => {
  const dir = home();
  try {
    await handleSupervisorCommand(
      "setup",
      ["--provider", "anthropic", "--model", "claude-haiku-5-5", "--api-key-stdin"],
      {
        home: dir,
        readStdin: async () => KEY,
      },
    );
    let sentKey: string | undefined;
    const ok = await handleSupervisorCommand("status", ["--check"], {
      home: dir,
      fetch: async (_url, init) => {
        sentKey = (init.headers as Record<string, string>)["x-api-key"];
        return new Response(JSON.stringify({ content: [{ type: "tool_use", input: { ok: true } }] }));
      },
    });
    assert.equal(ok.exitCode, 0, ok.output);
    assert.match(ok.output, /through the anthropic API[\s\S]*Check passed/);
    assert.equal(sentKey, KEY);
    assert.equal(ok.output.includes(KEY), false);

    const rejected = await handleSupervisorCommand("status", ["--check"], {
      home: dir,
      fetch: async () => new Response(`{"error":"invalid key ${KEY}"}`, { status: 401 }),
    });
    assert.equal(rejected.exitCode, 1);
    assert.match(rejected.output, /Check failed \(error\): HTTP 401/);
    assert.equal(rejected.output.includes(KEY), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detectClaudeCli finds the harness on PATH without running it", () => {
  const dir = home();
  try {
    const name = process.platform === "win32" ? "claude.exe" : "claude";
    assert.equal(detectClaudeCli({ PATH: dir }), null);
    writeFileSync(join(dir, name), "");
    assert.equal(detectClaudeCli({ PATH: dir }), join(dir, name));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
