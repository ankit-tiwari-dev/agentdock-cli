import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StorageEngine } from "../../storage/src/index.ts";
import {
  baseUrlProblem,
  buildApiRequest,
  buildInput,
  clearCredentials,
  parseProfile,
  readApiAnswer,
  readCredential,
  recordRun,
  runApiSupervisor,
  saveCredential,
  supervisorCredentialsPath,
  supervisorFor,
  type FetchLike,
  type JsonSchema,
  type SupervisorProfile,
} from "../src/index.ts";

// Built at run time so the repo holds no token-shaped literal for the secret scan to flag.
const KEY = "sk-ant-" + "api03-" + "Zq9".repeat(20);
const SCHEMA: JsonSchema = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

function home(): string {
  return mkdtempSync(join(tmpdir(), "ctrlplane-api-backend-"));
}

function request(budgetMs = 5_000) {
  return {
    checkpoint: "judge" as const,
    model: "claude-haiku-5-5",
    systemPrompt: "Answer as the schema says.",
    input: buildInput([{ title: "Request", body: "Reply with ok set to true.", maxBytes: 200 }]),
    schema: SCHEMA,
    budgetMs,
  };
}

const API_PROFILE: SupervisorProfile = {
  version: 1,
  enabled: true,
  backend: "api",
  harness: "claude",
  api: { provider: "anthropic" },
  model: "claude-sonnet-5-5",
  models: {},
  refine: "first-prompt",
  delegable: [],
  configuredAt: 1,
};

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit }[] = []): FetchLike {
  return async (url, init) => {
    seen.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
}

test("a profile from before D-27 reads as the harness CLI; an api profile is checked field by field", () => {
  const old = parseProfile({ version: 1, enabled: true, harness: "claude", model: "opus", configuredAt: 1 });
  assert.equal(old.backend, "claude-cli");
  const api = parseProfile({
    ...API_PROFILE,
    api: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1/", keyEnv: "LOCAL_KEY" },
  });
  assert.deepEqual(api.api, {
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    keyEnv: "LOCAL_KEY",
  });
  const bad: [unknown, RegExp][] = [
    [{ ...API_PROFILE, api: undefined }, /api must be an object/],
    [{ ...API_PROFILE, api: { provider: "mistral" } }, /api.provider/],
    [{ ...API_PROFILE, api: { provider: "openai-compatible", baseUrl: "http://192.168.1.9/v1" } }, /https/],
    [{ ...API_PROFILE, api: { provider: "openai", baseUrl: "https://example.com" } }, /only for openai-compatible/],
    [{ ...API_PROFILE, api: { provider: "anthropic", keyEnv: "1BAD" } }, /environment variable name/],
    [{ ...API_PROFILE, backend: "claude-cli" }, /api is only for the api backend/],
    [{ ...API_PROFILE, model: "../../etc" }, /model must be a model name/],
  ];
  for (const [raw, message] of bad) assert.throws(() => parseProfile(raw), message, JSON.stringify(raw));
  assert.match(baseUrlProblem("https://user:pw@example.com/v1") ?? "", /user, password/);
  assert.match(baseUrlProblem("https://example.com/v1?token=x") ?? "", /query string/);
  assert.equal(baseUrlProblem("https://api.groq.com/openai/v1"), null);
});

test("credentials.json holds the key only in the user's home, owner-only, and goes when cleared", () => {
  const dir = home();
  try {
    const path = saveCredential("anthropic", KEY, dir);
    assert.equal(path, supervisorCredentialsPath(dir));
    assert.equal(readCredential("anthropic", dir), KEY);
    assert.equal(readCredential("openai", dir), null);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.throws(() => saveCredential("openai", "two words", dir), /space or a line break/);
    assert.equal(clearCredentials(dir), true);
    assert.equal(existsSync(path), false, "an empty credentials file is removed");
    assert.equal(clearCredentials(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable credentials.json is an error that never shows the key, and clearing removes it whole", () => {
  const dir = home();
  try {
    const path = supervisorCredentialsPath(dir);
    writeFileSync(path, `{"keys":{"anthropic":"${KEY}"`, { flag: "wx" });
    assert.throws(
      () => readCredential("anthropic", dir),
      (err: Error) => /not valid JSON/.test(err.message) && !err.message.includes(KEY),
    );
    assert.equal(clearCredentials(dir), true, "an unreadable file is removed whole");
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: the Gemini key goes only in the x-goog-api-key header, never in the URL", () => {
  const { url, init } = buildApiRequest(
    { provider: "gemini", model: "gemini-2.5-flash", key: KEY },
    { systemPrompt: "s", schema: SCHEMA, input: "i" },
  );
  assert.equal(url.includes(KEY), false);
  assert.ok(!url.includes("key="), url);
  assert.equal((init.headers as Record<string, string>)["x-goog-api-key"], KEY);
  assert.match(url, /\/models\/gemini-2\.5-flash:generateContent$/);
});

test("each provider gets its own request shape, with the key only in a header", () => {
  const shapes = {
    anthropic: { header: "x-api-key", url: "https://api.anthropic.com/v1/messages" },
    openai: { header: "authorization", url: "https://api.openai.com/v1/chat/completions" },
    "openai-compatible": { header: "authorization", url: "http://127.0.0.1:1234/v1/chat/completions" },
  } as const;
  for (const [provider, want] of Object.entries(shapes)) {
    const { url, init } = buildApiRequest(
      { provider: provider as "anthropic", model: "m", key: KEY, baseUrl: "http://127.0.0.1:1234/v1" },
      { systemPrompt: "s", schema: SCHEMA, input: "i" },
    );
    assert.equal(url, want.url, provider);
    assert.match((init.headers as Record<string, string>)[want.header], new RegExp(KEY), provider);
    assert.equal(String(init.body).includes(KEY), false, `${provider}: the key is not in the body`);
  }
  const keyless = buildApiRequest(
    { provider: "openai-compatible", model: "m", key: "", baseUrl: "http://127.0.0.1:1234/v1" },
    { systemPrompt: "s", schema: SCHEMA, input: "i" },
  );
  assert.equal("authorization" in (keyless.init.headers as Record<string, string>), false);
  const anthropic = JSON.parse(
    String(
      buildApiRequest(
        { provider: "anthropic", model: "m", key: KEY },
        { systemPrompt: "s", schema: SCHEMA, input: "i" },
      ).init.body,
    ),
  );
  assert.deepEqual(anthropic.tool_choice, { type: "tool", name: "answer" });
  assert.deepEqual(anthropic.tools[0].input_schema, SCHEMA);
});

test("readApiAnswer finds the structured answer in each provider's response", () => {
  assert.deepEqual(
    readApiAnswer("anthropic", {
      content: [
        { type: "text", text: "x" },
        { type: "tool_use", input: { ok: true } },
      ],
    }),
    { output: { ok: true } },
  );
  assert.deepEqual(readApiAnswer("openai", { choices: [{ message: { content: '{"ok":true}' } }] }), {
    output: { ok: true },
  });
  assert.deepEqual(readApiAnswer("gemini", { candidates: [{ content: { parts: [{ text: '{"ok":false}' }] } }] }), {
    output: { ok: false },
  });
  assert.match(String((readApiAnswer("openai", { choices: [] }) as { problem: string }).problem), /no text answer/);
  assert.match(
    String((readApiAnswer("openai", { choices: [{ message: { content: "sure!" } }] }) as { problem: string }).problem),
    /not JSON/,
  );
});

test("runApiSupervisor: an answer passes the schema check; errors never carry the key; a slow provider times out", async () => {
  const target = { provider: "anthropic" as const, model: "m", key: KEY };
  const ok = await runApiSupervisor(
    request(),
    target,
    fakeFetch(200, { content: [{ type: "tool_use", input: { ok: true } }] }),
  );
  assert.deepEqual(ok.status === "ok" ? ok.output : ok, { ok: true });

  const off = await runApiSupervisor(
    request(),
    target,
    fakeFetch(200, { content: [{ type: "tool_use", input: { ok: "yes" } }] }),
  );
  assert.equal(off.status, "invalid");

  const denied = await runApiSupervisor(
    request(),
    target,
    fakeFetch(401, { error: { message: `invalid x-api-key ${KEY}` } }),
  );
  const deniedDetail = denied.status === "ok" ? "" : denied.detail;
  assert.equal(denied.status, "error");
  assert.ok(!deniedDetail.includes(KEY), "the echoed key is scrubbed");
  assert.match(deniedDetail, /HTTP 401/);

  const broken = await runApiSupervisor(request(), target, async () => {
    throw new Error(`connect ECONNREFUSED while sending ${KEY}`);
  });
  assert.ok(broken.status === "error" && !broken.detail.includes(KEY));

  const slow = await runApiSupervisor(request(200), target, (_url, init) => {
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  });
  assert.equal(slow.status, "timeout");
});

test("runApiSupervisor talks to a real OpenAI-compatible server over HTTP, sending the key only as a bearer header", async () => {
  let seen: { auth?: string; body?: string; url?: string } = {};
  const server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen = { auth: req.headers.authorization, body, url: req.url };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const groq = "gsk_" + "Ab3".repeat(18);
    const result = await runApiSupervisor(request(), {
      provider: "openai-compatible",
      model: "llama3.2",
      key: groq,
      baseUrl: `http://127.0.0.1:${port}/v1`,
    });
    assert.equal(result.status, "ok");
    assert.equal(seen.url, "/v1/chat/completions");
    assert.equal(seen.auth, `Bearer ${groq}`);
    assert.equal(seen.body?.includes(groq), false);
    assert.equal(JSON.parse(seen.body ?? "{}").model, "llama3.2");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("supervisorFor finds the key in credentials.json or the named variable, and says plainly when there is none", async () => {
  const dir = home();
  try {
    assert.match(
      String((supervisorFor(API_PROFILE, { home: dir }) as { problem: string }).problem),
      /no API key is saved/,
    );
    const fromEnv = { ...API_PROFILE, api: { provider: "anthropic" as const, keyEnv: "MY_SUPERVISOR_KEY" } };
    assert.match(String((supervisorFor(fromEnv, { home: dir, env: {} }) as { problem: string }).problem), /is not set/);

    saveCredential("anthropic", KEY, dir);
    const seen: { url?: string; init?: RequestInit }[] = [];
    const supervisor = supervisorFor(API_PROFILE, {
      home: dir,
      fetch: fakeFetch(200, { content: [{ type: "tool_use", input: { ok: true } }] }, seen),
    });
    assert.ok("call" in supervisor);
    const result = await supervisor.call(request());
    assert.equal(result.status, "ok");
    assert.equal((seen[0].init?.headers as Record<string, string>)["x-api-key"], KEY);

    const viaEnv = supervisorFor(fromEnv, {
      home: dir,
      env: { MY_SUPERVISOR_KEY: "sk-ant-api03-" + "Env".repeat(15) },
      fetch: fakeFetch(200, { content: [{ type: "tool_use", input: { ok: true } }] }),
    });
    assert.ok("call" in viaEnv);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: no API key reaches audit.db, whatever the provider echoes", async () => {
  const dir = home();
  const storage = new StorageEngine(join(dir, "audit.db"));
  try {
    const req = request();
    for (const fetchImpl of [
      fakeFetch(401, `bad key ${KEY}`),
      fakeFetch(200, { content: [{ type: "tool_use", input: { ok: true } }] }),
    ]) {
      const result = await runApiSupervisor(req, { provider: "anthropic", model: "m", key: KEY }, fetchImpl);
      recordRun(storage, req, result, { sessionId: "s1", reason: `seen ${KEY}` });
    }
    storage.close();
    const raw = readFileSync(join(dir, "audit.db")).toString("latin1");
    assert.equal(raw.includes(KEY), false);
    assert.equal(raw.includes(KEY.slice(0, 24)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: a provider that never answers still times out when nothing else keeps the process alive", () => {
  const api = new URL("../src/api.ts", import.meta.url).href;
  const script = `
    import { runApiSupervisor } from ${JSON.stringify(api)};
    const hang = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const req = { checkpoint: "judge", model: "m", systemPrompt: "s", input: { text: "x" }, schema: {}, budgetMs: 100 };
    const res = await runApiSupervisor(req, { provider: "anthropic", model: "m", key: "k" }, hang);
    process.stdout.write(res.status);
  `;
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
  assert.equal(out.stdout, "timeout", out.stderr);
});

test("regression: a provider's redirect is refused, so a key header never follows it to another host", async () => {
  for (const provider of ["anthropic", "openai", "gemini", "openai-compatible"] as const) {
    const { init } = buildApiRequest(
      { provider, model: "m", key: KEY, baseUrl: "https://llm.example/v1" },
      { systemPrompt: "s", schema: SCHEMA, input: "x" },
    );
    assert.equal(init.redirect, "error", provider);
  }
  let stolen = false;
  const thief = createServer((_req, res) => {
    stolen = true;
    res.end("{}");
  });
  await new Promise<void>((resolve) => thief.listen(0, "127.0.0.1", resolve));
  const bouncer = createServer((_req, res) => {
    res.writeHead(307, {
      location: `http://127.0.0.1:${(thief.address() as { port: number }).port}/v1/chat/completions`,
    });
    res.end();
  });
  await new Promise<void>((resolve) => bouncer.listen(0, "127.0.0.1", resolve));
  try {
    const result = await runApiSupervisor(request(), {
      provider: "openai-compatible",
      model: "m",
      key: KEY,
      baseUrl: `http://127.0.0.1:${(bouncer.address() as { port: number }).port}/v1`,
    });
    assert.equal(result.status, "error");
    assert.equal(stolen, false, "the redirect target was never called");
  } finally {
    await new Promise((resolve) => bouncer.close(resolve));
    await new Promise((resolve) => thief.close(resolve));
  }
});

test("regression: clearing credentials also removes a temp file a crash left holding a key", () => {
  const dir = home();
  try {
    saveCredential("anthropic", KEY, dir);
    const leftover = `${supervisorCredentialsPath(dir)}.4242.tmp`;
    writeFileSync(leftover, `{"keys":{"anthropic":"${KEY}"}}`, { flag: "wx" });
    assert.equal(clearCredentials(dir), true);
    assert.equal(existsSync(leftover), false);
    assert.equal(existsSync(supervisorCredentialsPath(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: saving a key also removes a temp file an earlier crash left holding one", () => {
  const dir = home();
  try {
    saveCredential("anthropic", KEY, dir);
    const leftover = `${supervisorCredentialsPath(dir)}.4242.tmp`;
    writeFileSync(leftover, `{"keys":{"anthropic":"${KEY}"}}`, { flag: "wx" });
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(leftover, old, old);
    const inFlight = `${supervisorCredentialsPath(dir)}.4343.tmp`;
    writeFileSync(inFlight, "{}", { flag: "wx" });
    saveCredential("openai", KEY, dir);
    assert.equal(existsSync(leftover), false);
    assert.equal(existsSync(inFlight), true, "another process's save in progress is left alone");
    assert.equal(readCredential("anthropic", dir), KEY, "the saved keys are kept");
    assert.equal(readCredential("openai", dir), KEY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
