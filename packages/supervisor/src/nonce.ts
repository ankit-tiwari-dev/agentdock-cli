import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ctrlplaneHome } from "../../core/src/index.ts";

/** Set on every Supervisor process; a hook that sees it with a live nonce file runs the strict nested mode. */
export const SUPERVISOR_CALL_ENV = "CTRLPLANE_SUPERVISOR_CALL";

const TOKEN = /^[0-9a-f]{32}$/;
const PREFIX = "supervisor-";

function runDir(home: string): string {
  return join(home, "run");
}

export interface SupervisorNonce {
  token: string;
  release: () => void;
}

/**
 * A nonce lives only for one Supervisor call. Unlike the old CTRLPLANE_NESTED, the variable alone proves
 * nothing: a hook trusts it only when the matching file exists in the user's home and has not expired.
 */
export function createNonce(ttlMs: number, home: string = ctrlplaneHome(), now = Date.now()): SupervisorNonce {
  const dir = runDir(home);
  mkdirSync(dir, { recursive: true });
  sweepExpired(dir, now);
  const token = randomBytes(16).toString("hex");
  const file = join(dir, PREFIX + token);
  writeFileSync(file, String(now + ttlMs), { flag: "wx" });
  return { token, release: () => rmSync(file, { force: true }) };
}

export function isLiveNonce(token: string | undefined, home: string = ctrlplaneHome(), now = Date.now()): boolean {
  if (!token || !TOKEN.test(token)) return false;
  try {
    const expires = Number(readFileSync(join(runDir(home), PREFIX + token), "utf8"));
    return Number.isFinite(expires) && expires > now;
  } catch {
    return false;
  }
}

/** True inside a Supervisor call: the hook then denies every tool call and never asks a Supervisor itself. */
export function isNestedSupervisorCall(env: NodeJS.ProcessEnv = process.env, now = Date.now()): boolean {
  const token = env[SUPERVISOR_CALL_ENV];
  if (!token) return false;
  try {
    return isLiveNonce(token, ctrlplaneHome(env), now);
  } catch {
    return false;
  }
}

function sweepExpired(dir: string, now: number): void {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(PREFIX)) continue;
    if (!isLiveNonce(name.slice(PREFIX.length), join(dir, ".."), now)) rmSync(join(dir, name), { force: true });
  }
}
