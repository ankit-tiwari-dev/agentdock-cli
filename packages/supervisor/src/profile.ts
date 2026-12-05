import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ctrlplaneHome, supervisorProfilePath } from "../../core/src/index.ts";

export { supervisorProfilePath };

/** The four moments the Supervisor is asked (D-25). */
export type Checkpoint = "refiner" | "judge" | "questions" | "verifier";
export const CHECKPOINTS: readonly Checkpoint[] = ["refiner", "judge", "questions", "verifier"];

export type RefineMode = "first-prompt" | "task-prefix" | "off";
const REFINE_MODES: readonly RefineMode[] = ["first-prompt", "task-prefix", "off"];

/** How the Supervisor is reached: the developer's own harness CLI, or a provider's API with their own key (D-27). */
export type Backend = "claude-cli" | "api";
export type Provider = "anthropic" | "openai" | "gemini" | "openai-compatible";
export const PROVIDERS: readonly Provider[] = ["anthropic", "openai", "gemini", "openai-compatible"];

export interface ApiSettings {
  provider: Provider;
  /** openai-compatible only: the server's base URL, such as http://127.0.0.1:11434/v1. */
  baseUrl?: string;
  /** Read the key from this environment variable instead of credentials.json; the agent's own commands see it too. */
  keyEnv?: string;
}

/**
 * Who supervises, chosen by the developer in their own terminal. It lives only in the user's home, never in a
 * repo, and holds no secret: a key, when one is used, is in credentials.json or the environment.
 */
export interface SupervisorProfile {
  version: 1;
  /** false: rules only (Layer 1); the developer chose not to run a Supervisor. */
  enabled: boolean;
  backend: Backend;
  harness: "claude";
  api?: ApiSettings;
  /** The default model for every checkpoint. */
  model: string;
  models: Partial<Record<Checkpoint, string>>;
  refine: RefineMode;
  /** Rule ids the Supervisor may decide instead of asking the developer; only ever a subset of DELEGATION_CANDIDATES. */
  delegable: string[];
  configuredAt: number;
}

export type ProfileState =
  { state: "missing" } | { state: "invalid"; error: string } | { state: "ok"; profile: SupervisorProfile };

// A model name may hold a provider path (`openai/gpt-oss-20b`) but nothing a shell or a URL would read specially.
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

export function isValidModel(model: unknown): model is string {
  return typeof model === "string" && MODEL.test(model) && !model.includes("..");
}

export function isValidEnvName(name: unknown): name is string {
  return typeof name === "string" && ENV_NAME.test(name);
}

/** `https` for any host, plain `http` only on this machine, and no user, password, query or fragment. */
export function baseUrlProblem(raw: unknown): string | null {
  if (typeof raw !== "string") return "the base URL is missing";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "the base URL is not a URL";
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname)))
    return "the base URL must use https, or plain http only for 127.0.0.1, [::1] or localhost";
  if (url.username || url.password || url.search || url.hash)
    return "the base URL may not hold a user, password, query string or fragment";
  return null;
}

function parseApi(raw: unknown): ApiSettings {
  if (!raw || typeof raw !== "object") throw new Error("supervisor.json: api must be an object for the api backend.");
  const a = raw as Record<string, unknown>;
  if (!PROVIDERS.includes(a.provider as Provider))
    throw new Error(`supervisor.json: api.provider must be one of ${PROVIDERS.join(", ")}.`);
  const api: ApiSettings = { provider: a.provider as Provider };
  if (a.provider === "openai-compatible") {
    const problem = baseUrlProblem(a.baseUrl);
    if (problem) throw new Error(`supervisor.json: api.baseUrl: ${problem}.`);
    let base = String(a.baseUrl);
    while (base.endsWith("/")) base = base.slice(0, -1);
    api.baseUrl = base;
  } else if (a.baseUrl !== undefined) throw new Error("supervisor.json: api.baseUrl is only for openai-compatible.");
  if (a.keyEnv !== undefined) {
    if (!isValidEnvName(a.keyEnv)) throw new Error("supervisor.json: api.keyEnv must be an environment variable name.");
    api.keyEnv = a.keyEnv;
  }
  return api;
}

/** Every field is checked: a profile read wrongly would choose who supervises. */
export function parseProfile(raw: unknown): SupervisorProfile {
  if (!raw || typeof raw !== "object") throw new Error("supervisor.json must be a JSON object.");
  const p = raw as Record<string, unknown>;
  if (p.version !== 1) throw new Error("supervisor.json: version must be 1.");
  if (typeof p.enabled !== "boolean") throw new Error("supervisor.json: enabled must be true or false.");
  // A profile from before D-27 has no backend: it is the harness CLI.
  const backend = p.backend ?? "claude-cli";
  if (backend !== "claude-cli" && backend !== "api")
    throw new Error('supervisor.json: backend must be "claude-cli" or "api".');
  if ((p.harness ?? "claude") !== "claude") throw new Error('supervisor.json: harness must be "claude".');
  if (backend !== "api" && p.api !== undefined) throw new Error("supervisor.json: api is only for the api backend.");
  const api = backend === "api" ? parseApi(p.api) : undefined;
  if (!isValidModel(p.model)) throw new Error("supervisor.json: model must be a model name such as opus or sonnet.");
  const models: Partial<Record<Checkpoint, string>> = {};
  if (p.models !== undefined) {
    if (!p.models || typeof p.models !== "object") throw new Error("supervisor.json: models must be an object.");
    for (const [key, value] of Object.entries(p.models)) {
      if (!CHECKPOINTS.includes(key as Checkpoint))
        throw new Error(`supervisor.json: models.${key} is not a checkpoint (${CHECKPOINTS.join(", ")}).`);
      if (!isValidModel(value)) throw new Error(`supervisor.json: models.${key} must be a model name.`);
      models[key as Checkpoint] = value;
    }
  }
  const refine = p.refine ?? "first-prompt";
  if (!REFINE_MODES.includes(refine as RefineMode))
    throw new Error(`supervisor.json: refine must be one of ${REFINE_MODES.join(", ")}.`);
  const delegable = p.delegable ?? [];
  if (!Array.isArray(delegable) || !delegable.every((d) => typeof d === "string"))
    throw new Error("supervisor.json: delegable must be a list of rule ids.");
  if (typeof p.configuredAt !== "number") throw new Error("supervisor.json: configuredAt must be a timestamp.");
  return {
    version: 1,
    enabled: p.enabled,
    backend,
    harness: "claude",
    ...(api ? { api } : {}),
    model: p.model,
    models,
    refine: refine as RefineMode,
    delegable: delegable as string[],
    configuredAt: p.configuredAt,
  };
}

export function readProfile(home: string = ctrlplaneHome()): ProfileState {
  let text: string;
  try {
    text = readFileSync(supervisorProfilePath(home), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "invalid", error: `supervisor.json could not be read: ${(err as Error).message}` };
  }
  try {
    return { state: "ok", profile: parseProfile(JSON.parse(text)) };
  } catch (err) {
    return { state: "invalid", error: (err as Error).message };
  }
}

/** Written through a temp file and a rename, so a hook never reads half a profile. */
export function writeProfile(profile: SupervisorProfile, home: string = ctrlplaneHome()): string {
  const path = supervisorProfilePath(home);
  parseProfile(profile);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(profile, null, 2) + "\n");
  renameSync(temp, path);
  return path;
}

export function modelFor(profile: SupervisorProfile, checkpoint: Checkpoint): string {
  return profile.models[checkpoint] ?? profile.model;
}
