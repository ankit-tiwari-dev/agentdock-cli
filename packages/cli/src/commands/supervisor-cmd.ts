import {
  CHECKPOINTS,
  DELEGATION_CANDIDATES,
  buildInput,
  isValidModel,
  modelFor,
  readProfile,
  runSupervisor,
  supervisorProfilePath,
  writeProfile,
  type Checkpoint,
  type RefineMode,
  type RunnerOptions,
  type SupervisorProfile,
} from "../../../supervisor/src/index.ts";
import type { CommandResult } from "./result.ts";

const USAGE = [
  "Usage:",
  "  ctrlplane supervisor setup --harness claude --model <model> [--<checkpoint>-model <model>]",
  "                             [--refine first-prompt|task-prefix|off] [--delegable <rule-id,...>]",
  "  ctrlplane supervisor setup --off        rules only, no Supervisor",
  "  ctrlplane supervisor status [--check]   --check makes one small Supervisor call",
  "  ctrlplane supervisor off",
  `  checkpoints: ${CHECKPOINTS.join(", ")}`,
].join("\n");

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function usage(problem: string): CommandResult {
  return { output: `${problem}\n${USAGE}`, exitCode: 2 };
}

function describe(profile: SupervisorProfile): string {
  if (!profile.enabled) return "Supervisor: off (deterministic rules only).";
  const overrides = CHECKPOINTS.filter((c) => profile.models[c]).map((c) => `${c}=${profile.models[c]}`);
  return [
    `Supervisor: on, through ${profile.harness} with model ${profile.model}${overrides.length ? ` (${overrides.join(", ")})` : ""}.`,
    `Prompt refining: ${profile.refine}.`,
    `Delegable ask rules: ${profile.delegable.length ? profile.delegable.join(", ") : "none (every ask goes to you)"}.`,
  ].join("\n");
}

function setup(args: string[], home?: string): CommandResult {
  const previous = readProfile(home);
  const base = previous.state === "ok" ? previous.profile : undefined;
  if (args.includes("--off")) {
    const profile: SupervisorProfile = {
      version: 1,
      enabled: false,
      harness: "claude",
      model: base?.model ?? "opus",
      models: base?.models ?? {},
      refine: base?.refine ?? "first-prompt",
      delegable: base?.delegable ?? [],
      configuredAt: Date.now(),
    };
    return { output: `${describe(profile)}\nSaved to ${writeProfile(profile, home)}.`, exitCode: 0 };
  }
  const harness = flag(args, "--harness") ?? "claude";
  if (harness !== "claude") return usage(`Unknown harness '${harness}': only claude (Claude Code) is supported.`);
  const model = flag(args, "--model") ?? base?.model;
  if (!isValidModel(model)) return usage("Choose a model with --model, such as opus or sonnet.");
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
    harness: "claude",
    model,
    models,
    refine,
    delegable,
    configuredAt: Date.now(),
  };
  return { output: `${describe(profile)}\nSaved to ${writeProfile(profile, home)}.`, exitCode: 0 };
}

async function check(profile: SupervisorProfile, runner: RunnerOptions): Promise<CommandResult> {
  const result = await runSupervisor(
    {
      checkpoint: "judge",
      model: modelFor(profile, "judge"),
      systemPrompt: "You check that a supervisor connection works. Answer exactly as the schema says.",
      input: buildInput([{ title: "Request", body: "Reply with ok set to true.", maxBytes: 200 }]),
      schema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      budgetMs: 90_000,
    },
    runner,
  );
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
  options: { home?: string; runner?: RunnerOptions } = {},
): Promise<CommandResult> {
  if (sub === "setup") return setup(args, options.home);
  if (sub === "off") {
    const state = readProfile(options.home);
    if (state.state !== "ok") return { output: "No Supervisor is set up; nothing to switch off.", exitCode: 0 };
    const profile = { ...state.profile, enabled: false, configuredAt: Date.now() };
    return { output: `${describe(profile)}\nSaved to ${writeProfile(profile, options.home)}.`, exitCode: 0 };
  }
  if (sub === "status") {
    const state = readProfile(options.home);
    const path = supervisorProfilePath(options.home);
    if (state.state === "missing") return { output: `No Supervisor is set up (${path}).\n${USAGE}`, exitCode: 0 };
    if (state.state === "invalid") return { output: `${path} is not valid: ${state.error}`, exitCode: 1 };
    const text = `${describe(state.profile)}\nSettings: ${path}`;
    if (!args.includes("--check") || !state.profile.enabled) return { output: text, exitCode: 0 };
    const checked = await check(state.profile, { home: options.home, ...options.runner });
    return { output: `${text}\n${checked.output}`, exitCode: checked.exitCode };
  }
  return usage(sub ? `Unknown sub-command '${sub}'.` : "Missing sub-command.");
}
