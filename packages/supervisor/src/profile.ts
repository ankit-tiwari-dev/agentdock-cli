import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ctrlplaneHome } from "../../core/src/index.ts";

/** The four moments the Supervisor is asked (D-25). */
export type Checkpoint = "refiner" | "judge" | "questions" | "verifier";
export const CHECKPOINTS: readonly Checkpoint[] = ["refiner", "judge", "questions", "verifier"];

export type RefineMode = "first-prompt" | "task-prefix" | "off";
const REFINE_MODES: readonly RefineMode[] = ["first-prompt", "task-prefix", "off"];

/**
 * Who supervises, chosen by the developer in their own terminal. It lives only in the user's home, never in a
 * repo, and holds no secret: the harness CLI keeps its own login.
 */
export interface SupervisorProfile {
  version: 1;
  /** false: rules only (Layer 1); the developer chose not to run a Supervisor. */
  enabled: boolean;
  harness: "claude";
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

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;

export function supervisorProfilePath(home: string = ctrlplaneHome()): string {
  return join(home, "supervisor.json");
}

export function isValidModel(model: unknown): model is string {
  return typeof model === "string" && MODEL.test(model);
}

/** Every field is checked: a profile read wrongly would choose who supervises. */
export function parseProfile(raw: unknown): SupervisorProfile {
  if (!raw || typeof raw !== "object") throw new Error("supervisor.json must be a JSON object.");
  const p = raw as Record<string, unknown>;
  if (p.version !== 1) throw new Error("supervisor.json: version must be 1.");
  if (typeof p.enabled !== "boolean") throw new Error("supervisor.json: enabled must be true or false.");
  if (p.harness !== "claude") throw new Error('supervisor.json: harness must be "claude".');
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
    harness: "claude",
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
