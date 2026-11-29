import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ctrlplaneHome } from "../../core/src/index.ts";
import type { StorageEngine } from "../../storage/src/index.ts";
import { createNonce, SUPERVISOR_CALL_ENV } from "./nonce.ts";
import type { Checkpoint } from "./profile.ts";
import { validate, type JsonSchema } from "./schema.ts";
import type { SupervisorInput } from "./input.ts";

export interface SupervisorRequest {
  checkpoint: Checkpoint;
  model: string;
  systemPrompt: string;
  input: SupervisorInput;
  schema: JsonSchema;
  /** The whole call, start to answer. On expiry the checkpoint falls back to its safe outcome. */
  budgetMs: number;
}

/** What one harness call produced, before its duration is added. */
export type HarnessReading =
  | { status: "ok"; output: unknown; costUsd?: number }
  | { status: "timeout" | "error" | "invalid"; detail: string; costUsd?: number };

export type SupervisorResult = HarnessReading & { durationMs: number };

export interface RunnerOptions {
  /** The harness CLI; CTRLPLANE_CLAUDE_BIN overrides it for tests. */
  bin?: string;
  /** Arguments before the Supervisor's own, so a test can run a fake harness as `node fake.js`. */
  binArgs?: string[];
  home?: string;
  env?: NodeJS.ProcessEnv;
}

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * The flags that make the Supervisor read-only and non-recursive, each checked against a real `claude`: no built-in
 * tools, no MCP servers (the account's claude.ai connectors included), no user, project or local settings, so no
 * hooks, and no saved session. `--bare` is not used: it skips hooks but also the developer's login.
 */
export function supervisorArgs(request: Pick<SupervisorRequest, "model" | "systemPrompt" | "schema">): string[] {
  return [
    "-p",
    "--model",
    request.model,
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(request.schema),
    "--tools",
    "",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--settings",
    JSON.stringify({ disableAllHooks: true }),
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    "--max-turns",
    "2",
    "--system-prompt",
    request.systemPrompt,
  ];
}

/** Reads `claude -p --output-format json`: the schema-checked answer is in `structured_output`. */
export function readHarnessOutput(stdout: string, schema: JsonSchema): HarnessReading {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return { status: "invalid", detail: "the harness did not print JSON" };
  }
  const costUsd = typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : undefined;
  if (parsed.is_error === true || parsed.subtype !== "success")
    return { status: "error", detail: `the harness reported ${String(parsed.subtype ?? "an error")}`, costUsd };
  const problem = validate(schema, parsed.structured_output);
  if (problem) return { status: "invalid", detail: `the answer does not match its schema: ${problem}`, costUsd };
  return { status: "ok", output: parsed.structured_output, costUsd };
}

/**
 * Asks the Supervisor once. Never throws: every failure is a result, so each checkpoint decides its own safe
 * fallback. Runs from an empty temp folder, so no project instructions load, with a nonce only this call holds.
 */
export function runSupervisor(request: SupervisorRequest, options: RunnerOptions = {}): Promise<SupervisorResult> {
  const env = options.env ?? process.env;
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  let nonce: ReturnType<typeof createNonce> | undefined;
  let cwd: string | undefined;
  const cleanup = () => {
    nonce?.release();
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  };
  try {
    nonce = createNonce(request.budgetMs + 30_000, options.home ?? ctrlplaneHome(env));
    cwd = mkdtempSync(join(tmpdir(), "ctrlplane-supervisor-"));
  } catch (err) {
    cleanup();
    return Promise.resolve({
      status: "error",
      detail: `could not prepare the call: ${(err as Error).message}`,
      durationMs: 0,
    });
  }
  const token = nonce.token;
  const workDir = cwd;
  return new Promise((resolve) => {
    const child = execFile(
      options.bin ?? env.CTRLPLANE_CLAUDE_BIN ?? "claude",
      [...(options.binArgs ?? []), ...supervisorArgs(request)],
      {
        cwd: workDir,
        timeout: request.budgetMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        encoding: "utf8",
        env: { ...env, [SUPERVISOR_CALL_ENV]: token },
      },
      (err, stdout) => {
        cleanup();
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
          if (e.killed || e.signal === "SIGTERM")
            return resolve({
              status: "timeout",
              detail: `no answer within ${request.budgetMs} ms`,
              durationMs: elapsed(),
            });
          const detail =
            e.code === "ENOENT" ? "the harness CLI was not found" : `the harness failed: ${e.message.split("\n")[0]}`;
          return resolve({ status: "error", detail, durationMs: elapsed() });
        }
        resolve({ ...readHarnessOutput(stdout, request.schema), durationMs: elapsed() });
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(request.input.text);
  });
}

/** One audit row per call, whatever its outcome, through the store's redaction (D-25). */
export function recordRun(
  storage: StorageEngine,
  request: SupervisorRequest,
  result: SupervisorResult,
  meta: { sessionId?: string; eventId?: string; verdict?: string; reason?: string } = {},
): void {
  storage.addSupervisorRun({
    sessionId: meta.sessionId,
    eventId: meta.eventId,
    checkpoint: request.checkpoint,
    model: request.model,
    status: result.status,
    verdict: meta.verdict,
    reason: meta.reason ?? (result.status === "ok" ? undefined : result.detail),
    output: result.status === "ok" ? result.output : undefined,
    inputSha256: request.input.sha256,
    inputBytes: request.input.bytes,
    costUsd: result.costUsd,
    durationMs: result.durationMs,
  });
}
