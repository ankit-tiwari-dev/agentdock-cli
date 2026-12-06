import {
  CHECKPOINTS,
  DELEGATION_CANDIDATES,
  PROVIDERS,
  baseUrlProblem,
  buildInput,
  clearCredentials,
  describeKeySource,
  hasCredentials,
  isValidEnvName,
  isValidModel,
  modelFor,
  readCredential,
  readProfile,
  saveCredential,
  supervisorFor,
  supervisorProfilePath,
  writeProfile,
  type BackendOptions,
  type Checkpoint,
  type Provider,
  type RefineMode,
  type SupervisorProfile,
} from "../../../supervisor/src/index.ts";
import { isInteractive, readToEnd, terminalIO, type SetupIO } from "../lib/terminal-io.ts";
import type { CommandResult } from "../lib/result.ts";
import { DEFAULT_MODELS, detectClaudeCli, runSetupWizard } from "../lib/setup-wizard.ts";

const USAGE = [
  "Usage:",
  "  ctrlplane supervisor setup             interactive: finds Claude Code, or connects an API key",
  "  ctrlplane supervisor setup --harness claude --model <model>",
  "  ctrlplane supervisor setup --provider anthropic|openai|gemini|openai-compatible --model <model>",
  "                             [--api-key-stdin | --api-key-env <NAME>] [--base-url <url>]",
  "     common: [--<checkpoint>-model <model>] [--refine first-prompt|task-prefix|off] [--delegable <rule-id,...>]",
  "             [--clear-credentials]",
  "  ctrlplane supervisor setup --off        rules only, no Supervisor",
  "  ctrlplane supervisor status [--check]   --check makes one small Supervisor call",
  "  ctrlplane supervisor off [--clear-credentials]",
  `  checkpoints: ${CHECKPOINTS.join(", ")}`,
].join("\n");

export interface SupervisorCommandOptions extends BackendOptions {
  /** The setup questions; defaults to the terminal when there is one. */
  io?: SetupIO;
  interactive?: boolean;
  /** Reads a piped key (`--api-key-stdin`). */
  readStdin?: () => Promise<string>;
  detect?: () => string | null;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function usage(problem: string): CommandResult {
  return { output: `${problem}\n${USAGE}`, exitCode: 2 };
}

function describe(profile: SupervisorProfile, options: SupervisorCommandOptions): string {
  if (!profile.enabled) return "Supervisor: off (deterministic rules only).";
  const overrides = CHECKPOINTS.filter((c) => profile.models[c]).map((c) => `${c}=${profile.models[c]}`);
  const via =
    profile.backend === "api" && profile.api
      ? `the ${profile.api.provider} API${profile.api.baseUrl ? ` at ${profile.api.baseUrl}` : ""}`
      : profile.harness;
  return [
    `Supervisor: on, through ${via} with model ${profile.model}${overrides.length ? ` (${overrides.join(", ")})` : ""}.`,
    `API key: ${describeKeySource(profile, options)}.`,
    `Prompt refining: ${profile.refine}.`,
    `Delegable ask rules: ${profile.delegable.length ? profile.delegable.join(", ") : "none (every ask goes to you)"}.`,
  ].join("\n");
}

function save(profile: SupervisorProfile, options: SupervisorCommandOptions, notes: string[] = []): CommandResult {
  const path = writeProfile(profile, options.home);
  return {
    output: [
      describe(profile, options),
      ...notes,
      `Saved to ${path}.`,
      "Test it with `ctrlplane supervisor status --check`.",
    ].join("\n"),
    exitCode: 0,
  };
}

async function interactiveSetup(options: SupervisorCommandOptions): Promise<CommandResult> {
  const io = options.io ?? terminalIO();
  const result = await runSetupWizard(io, {
    claudePath: (options.detect ?? (() => detectClaudeCli(options.env)))(),
    hasSavedKeys: hasCredentials(options.home),
  });
  if (!result) return { output: "Cancelled. Nothing was saved.", exitCode: 1 };
  const notes: string[] = [];
  if (result.key) notes.push(`Key saved to ${saveCredential(result.key.provider, result.key.value, options.home)}.`);
  if (result.clearCredentials && clearCredentials(options.home)) notes.push("Removed the saved API key.");
  return save(result.profile, options, notes);
}

async function scriptedSetup(args: string[], options: SupervisorCommandOptions): Promise<CommandResult> {
  const previous = readProfile(options.home);
  const base = previous.state === "ok" ? previous.profile : undefined;
  const clear = args.includes("--clear-credentials");
  if (args.includes("--off")) {
    const profile: SupervisorProfile = {
      ...(base ?? {
        version: 1,
        backend: "claude-cli",
        harness: "claude",
        model: "opus",
        models: {},
        refine: "first-prompt",
        delegable: [],
      }),
      enabled: false,
      configuredAt: Date.now(),
    };
    const notes = clear && clearCredentials(options.home) ? ["Removed the saved API key."] : [];
    return save(profile, options, notes);
  }
  const harness = flag(args, "--harness");
  const provider = flag(args, "--provider") as Provider | undefined;
  if (harness && provider) return usage("Choose either --harness or --provider, not both.");
  if (harness && harness !== "claude")
    return usage(`Unknown harness '${harness}': only claude (Claude Code) is supported.`);
  if (provider && !PROVIDERS.includes(provider)) return usage(`Unknown provider '${provider}'.`);
  const backend = provider ? "api" : harness ? "claude-cli" : (base?.backend ?? "claude-cli");
  const apiProvider = provider ?? (backend === "api" ? base?.api?.provider : undefined);

  const model = flag(args, "--model") ?? (backend === (base?.backend ?? "") ? base?.model : undefined);
  if (!isValidModel(model)) {
    const suggestions = DEFAULT_MODELS[apiProvider ?? "claude-cli"];
    return usage(`Choose a model with --model${suggestions.length ? `, such as ${suggestions.join(" or ")}` : ""}.`);
  }
  const models: Partial<Record<Checkpoint, string>> = { ...(base?.models ?? {}) };
  for (const checkpoint of CHECKPOINTS) {
    const value = flag(args, `--${checkpoint}-model`);
    if (value === undefined) continue;
    if (!isValidModel(value)) return usage(`--${checkpoint}-model needs a model name.`);
    models[checkpoint] = value;
  }
  const refine = (flag(args, "--refine") ?? base?.refine ?? "first-prompt") as RefineMode;
  if (!["first-prompt", "task-prefix", "off"].includes(refine)) return usage(`Unknown --refine '${refine}'.`);
  const requested = flag(args, "--delegable");
  const delegable =
    requested === undefined ? (base?.delegable ?? [...DELEGATION_CANDIDATES]) : requested.split(",").filter(Boolean);
  const refused = delegable.filter((id) => !DELEGATION_CANDIDATES.has(id));
  if (refused.length)
    return usage(
      `${refused.join(", ")} cannot be delegated: only reviewed low-risk ask rules can (${DELEGATION_CANDIDATES.size ? [...DELEGATION_CANDIDATES].join(", ") : "none yet"}).`,
    );

  const profile: SupervisorProfile = {
    version: 1,
    enabled: true,
    backend,
    harness: "claude",
    model,
    models,
    refine,
    delegable,
    configuredAt: Date.now(),
  };
  const notes: string[] = [];
  if (backend === "api") {
    if (!apiProvider) return usage("Choose a provider with --provider.");
    const keyEnv = flag(args, "--api-key-env");
    const fromStdin = args.includes("--api-key-stdin");
    if (keyEnv !== undefined && fromStdin) return usage("Choose either --api-key-stdin or --api-key-env, not both.");
    if (keyEnv !== undefined && !isValidEnvName(keyEnv))
      return usage(`'${keyEnv}' is not an environment variable name.`);
    const baseUrl = flag(args, "--base-url") ?? (apiProvider === base?.api?.provider ? base?.api?.baseUrl : undefined);
    if (apiProvider === "openai-compatible") {
      const problem = baseUrlProblem(baseUrl);
      if (problem) return usage(`--base-url: ${problem}.`);
    } else if (flag(args, "--base-url") !== undefined)
      return usage("--base-url is only for --provider openai-compatible.");
    profile.api = {
      provider: apiProvider,
      ...(apiProvider === "openai-compatible" && baseUrl ? { baseUrl: trimTrailingSlashes(baseUrl) } : {}),
      ...(keyEnv ? { keyEnv } : {}),
    };
    if (fromStdin) {
      const key = (await (options.readStdin ?? (() => readToEnd(process.stdin)))()).trim();
      try {
        notes.push(`Key saved to ${saveCredential(apiProvider, key, options.home)}.`);
      } catch (err) {
        return { output: (err as Error).message, exitCode: 2 };
      }
    } else if (!keyEnv && apiProvider !== "openai-compatible" && readCredential(apiProvider, options.home) === null) {
      return usage(
        `No ${apiProvider} key is saved. Pipe it in with --api-key-stdin, or name a variable with --api-key-env (a key is never taken as an argument: the process list would show it).`,
      );
    }
  }
  if (clear && clearCredentials(options.home)) notes.push("Removed the saved API key.");
  return save(profile, options, notes);
}

async function check(profile: SupervisorProfile, options: SupervisorCommandOptions): Promise<CommandResult> {
  const supervisor = supervisorFor(profile, options);
  if ("problem" in supervisor) return { output: `Check failed: ${supervisor.problem}.`, exitCode: 1 };
  const result = await supervisor.call({
    checkpoint: "judge",
    model: modelFor(profile, "judge"),
    systemPrompt: "You check that a supervisor connection works. Answer exactly as the schema says.",
    input: buildInput([{ title: "Request", body: "Reply with ok set to true.", maxBytes: 200 }]),
    schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
    budgetMs: 90_000,
  });
  if (result.status === "ok")
    return {
      output: `Check passed in ${Math.round(result.durationMs / 100) / 10} s${result.costUsd !== undefined ? ` (about $${result.costUsd.toFixed(4)})` : ""}.`,
      exitCode: 0,
    };
  return { output: `Check failed (${result.status}): ${result.detail}`, exitCode: 1 };
}

/** `ctrlplane supervisor`: chooses who supervises. Only `status` is safe for an agent (CLI_COMMAND_SAFETY). */
export async function handleSupervisorCommand(
  sub: string | undefined,
  args: string[],
  options: SupervisorCommandOptions = {},
): Promise<CommandResult> {
  if (sub === "setup") {
    if (args.length > 0) return scriptedSetup(args, options);
    if (options.io || (options.interactive ?? isInteractive())) {
      try {
        return await interactiveSetup(options);
      } catch (err) {
        return { output: (err as Error).message, exitCode: 1 };
      }
    }
    return usage("No terminal to ask in: pass the setup flags.");
  }
  if (sub === "off") {
    const state = readProfile(options.home);
    const notes =
      args.includes("--clear-credentials") && clearCredentials(options.home) ? ["Removed the saved API key."] : [];
    if (state.state !== "ok")
      return { output: ["No Supervisor is set up; nothing to switch off.", ...notes].join("\n"), exitCode: 0 };
    return save({ ...state.profile, enabled: false, configuredAt: Date.now() }, options, notes);
  }
  if (sub === "status") {
    const state = readProfile(options.home);
    const path = supervisorProfilePath(options.home);
    if (state.state === "missing") return { output: `No Supervisor is set up (${path}).\n${USAGE}`, exitCode: 0 };
    if (state.state === "invalid") return { output: `${path} is not valid: ${state.error}`, exitCode: 1 };
    const text = `${describe(state.profile, options)}\nSettings: ${path}`;
    if (!args.includes("--check") || !state.profile.enabled) return { output: text, exitCode: 0 };
    const checked = await check(state.profile, options);
    return { output: `${text}\n${checked.output}`, exitCode: checked.exitCode };
  }
  return usage(sub ? `Unknown sub-command '${sub}'.` : "Missing sub-command.");
}

function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}
