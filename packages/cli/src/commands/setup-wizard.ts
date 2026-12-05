import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  DELEGATION_CANDIDATES,
  baseUrlProblem,
  isValidEnvName,
  isValidModel,
  keyProblem,
  type Provider,
  type SupervisorProfile,
} from "../../../supervisor/src/index.ts";
import type { SetupIO } from "../terminal-io.ts";

/** Suggestions only: any model name the backend accepts can be typed instead. */
export const DEFAULT_MODELS: Readonly<Record<"claude-cli" | Provider, readonly string[]>> = {
  "claude-cli": ["opus", "sonnet", "haiku"],
  anthropic: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  openai: ["gpt-5", "gpt-5-mini"],
  gemini: ["gemini-2.5-pro", "gemini-2.5-flash"],
  "openai-compatible": [],
};

const PROVIDER_LABELS: Record<Provider, string> = {
  anthropic: "Anthropic (Claude)",
  openai: "OpenAI",
  gemini: "Google Gemini",
  "openai-compatible": "OpenAI-compatible server (Ollama, LM Studio, Groq, OpenRouter, ...)",
};

/** The harness CLI on PATH, found without running it, or null. */
export function detectClaudeCli(env: NodeJS.ProcessEnv = process.env): string | null {
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const path = join(dir, name);
      try {
        if (existsSync(path) && statSync(path).isFile()) return path;
      } catch {
        // An unreadable PATH entry is skipped.
      }
    }
  }
  return null;
}

export interface WizardResult {
  profile: SupervisorProfile;
  /** A key to save in credentials.json; never shown again. */
  key?: { provider: Provider; value: string };
  clearCredentials: boolean;
}

async function chooseModel(io: SetupIO, suggestions: readonly string[]): Promise<string> {
  const pick = suggestions.length
    ? await io.choose("Which model should supervise?", [
        ...suggestions.map((m) => ({ label: m, value: m })),
        { label: "Type another model name", value: "" },
      ])
    : "";
  if (pick) return pick;
  for (let attempt = 0; attempt < 3; attempt++) {
    const typed = await io.ask("Model name: ");
    if (isValidModel(typed)) return typed;
    io.say("That is not a model name (letters, digits, '.', '_', ':', '/', '-').");
  }
  throw new Error("No model chosen. Nothing was saved.");
}

/**
 * The interactive `ctrlplane supervisor setup`: it offers Claude Code when it is installed (no key needed), an API
 * key otherwise or on request, or rules only. The returned profile is not saved yet.
 */
export async function runSetupWizard(
  io: SetupIO,
  context: { claudePath: string | null; hasSavedKeys: boolean; now?: number },
): Promise<WizardResult | null> {
  const base = {
    version: 1 as const,
    harness: "claude" as const,
    models: {},
    refine: "first-prompt" as const,
    delegable: [...DELEGATION_CANDIDATES],
    configuredAt: context.now ?? Date.now(),
  };
  const way = context.claudePath
    ? await io.choose(
        `I detected Claude Code installed on your PC (${context.claudePath}). Do you want to use it (no API key needed), or connect with an API key instead?`,
        [
          { label: "Use Claude Code (no API key needed)", value: "claude-cli" },
          { label: "Connect with an API key", value: "api" },
          { label: "Rules only, no Supervisor", value: "off" },
        ],
      )
    : await io.choose("Claude Code was not found on your PATH. How should the Supervisor run?", [
        { label: "Connect with an API key", value: "api" },
        { label: "Rules only, no Supervisor", value: "off" },
      ]);

  if (way === "off") {
    return { profile: { ...base, enabled: false, backend: "claude-cli", model: "opus" }, clearCredentials: false };
  }

  if (way === "claude-cli") {
    const model = await chooseModel(io, DEFAULT_MODELS["claude-cli"]);
    const clear =
      context.hasSavedKeys &&
      (await io.choose("An API key is still saved in credentials.json. Remove it?", [
        { label: "Yes, remove the saved key", value: "yes" },
        { label: "No, keep it", value: "no" },
      ])) === "yes";
    return { profile: { ...base, enabled: true, backend: "claude-cli", model }, clearCredentials: clear };
  }

  const provider = (await io.choose(
    "Which provider?",
    (Object.keys(PROVIDER_LABELS) as Provider[]).map((p) => ({ label: PROVIDER_LABELS[p], value: p })),
  )) as Provider;
  let baseUrl: string | undefined;
  if (provider === "openai-compatible") {
    for (let attempt = 0; attempt < 3 && !baseUrl; attempt++) {
      const typed = await io.ask("Base URL (for example http://127.0.0.1:11434/v1): ");
      const problem = baseUrlProblem(typed);
      if (problem) io.say(`Not used: ${problem}.`);
      else baseUrl = typed.replace(/\/+$/, "");
    }
    if (!baseUrl) throw new Error("No base URL given. Nothing was saved.");
  }

  const source = await io.choose("Where should the key come from?", [
    {
      label: "Save it in $CTRLPLANE_HOME/credentials.json (default: coding agents are never given it)",
      value: "file",
    },
    {
      label: "Read it from an environment variable (opt-in: the agent's own commands can see that variable too)",
      value: "env",
    },
    ...(provider === "openai-compatible" ? [{ label: "No key (the server needs none)", value: "none" }] : []),
  ]);
  let key: WizardResult["key"];
  let keyEnv: string | undefined;
  if (source === "file") {
    const value = await io.secret("Paste the API key (typing is hidden): ");
    const problem = keyProblem(value);
    if (problem) throw new Error(`Not saved: ${problem}.`);
    key = { provider, value };
  } else if (source === "env") {
    const name = await io.ask("Environment variable name: ");
    if (!isValidEnvName(name)) throw new Error("That is not an environment variable name. Nothing was saved.");
    keyEnv = name;
  }

  const model = await chooseModel(io, DEFAULT_MODELS[provider]);
  return {
    profile: {
      ...base,
      enabled: true,
      backend: "api",
      api: { provider, ...(baseUrl ? { baseUrl } : {}), ...(keyEnv ? { keyEnv } : {}) },
      model,
    },
    key,
    clearCredentials: false,
  };
}
