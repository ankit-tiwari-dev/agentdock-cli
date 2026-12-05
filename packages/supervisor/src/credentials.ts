import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ctrlplaneHome, supervisorCredentialsPath } from "../../core/src/index.ts";
import { PROVIDERS, type Provider } from "./profile.ts";

export { supervisorCredentialsPath };

/**
 * The developer's API keys for an API Supervisor (D-27): only in $CTRLPLANE_HOME, never in a project, `audit.db`,
 * `supervisor.json` or the dashboard. An always-on rule (`RULE-BLOCK-SUPERVISOR-CREDENTIALS`) keeps agents out.
 */
interface CredentialsFile {
  version: 1;
  keys: Partial<Record<Provider, string>>;
}

const MAX_KEY = 512;

function read(home: string): CredentialsFile {
  let text: string;
  try {
    text = readFileSync(supervisorCredentialsPath(home), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, keys: {} };
    throw new Error("credentials.json could not be read", { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // The parser's message can quote the file, which holds a key.
    throw new Error("credentials.json is not valid JSON; run `ctrlplane supervisor setup` again", { cause: err });
  }
  const keys: Partial<Record<Provider, string>> = {};
  const raw = (parsed as { keys?: Record<string, unknown> } | null)?.keys ?? {};
  for (const provider of PROVIDERS) {
    const value = raw[provider];
    if (typeof value === "string" && value) keys[provider] = value;
  }
  return { version: 1, keys };
}

/** Written through a temp file and a rename. On Linux and macOS only the owner can read it; Windows has no mode bits. */
function write(file: CredentialsFile, home: string): void {
  const path = supervisorCredentialsPath(home);
  if (Object.keys(file.keys).length === 0) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  removeLeftoverTemps(home, IN_FLIGHT_MS);
}

/** Why `key` cannot be saved, or null. It is never echoed back. */
export function keyProblem(key: string): string | null {
  if (!key) return "the key is empty";
  if (key.length > MAX_KEY) return `the key is longer than ${MAX_KEY} characters`;
  if (/\s/.test(key)) return "the key holds a space or a line break";
  return null;
}

export function saveCredential(provider: Provider, key: string, home: string = ctrlplaneHome()): string {
  const problem = keyProblem(key);
  if (problem) throw new Error(`Not saved: ${problem}.`);
  const file = read(home);
  file.keys[provider] = key;
  write(file, home);
  return supervisorCredentialsPath(home);
}

export function readCredential(provider: Provider, home: string = ctrlplaneHome()): string | null {
  return read(home).keys[provider] ?? null;
}

export function hasCredentials(home: string = ctrlplaneHome()): boolean {
  try {
    return Object.keys(read(home).keys).length > 0;
  } catch {
    return true;
  }
}

/** A save in another process finishes well within this; a temp file older than it was left by a crash. */
const IN_FLIGHT_MS = 60_000;

/** A temp file a crash left between the write and the rename holds a key too. */
function removeLeftoverTemps(home: string, olderThanMs = 0): void {
  const path = supervisorCredentialsPath(home);
  let names: string[];
  try {
    names = readdirSync(dirname(path));
  } catch {
    return;
  }
  const prefix = `${basename(path)}.`;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
    const full = join(dirname(path), name);
    try {
      if (olderThanMs && Date.now() - statSync(full).mtimeMs < olderThanMs) continue;
      rmSync(full, { force: true });
    } catch {
      // Another process removed or renamed it first.
    }
  }
}

/** Removes one provider's key, or every key; the file goes when it is empty. True when something was removed. */
export function clearCredentials(home: string = ctrlplaneHome(), provider?: Provider): boolean {
  if (!provider) removeLeftoverTemps(home);
  let file: CredentialsFile;
  try {
    file = read(home);
  } catch {
    // An unreadable file is removed whole rather than left holding a key.
    rmSync(supervisorCredentialsPath(home), { force: true });
    return true;
  }
  const before = Object.keys(file.keys).length;
  if (provider) delete file.keys[provider];
  else file.keys = {};
  write(file, home);
  return Object.keys(file.keys).length < before;
}
