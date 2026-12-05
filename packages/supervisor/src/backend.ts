import { ctrlplaneHome } from "../../core/src/index.ts";
import { runApiSupervisor, type FetchLike } from "./api.ts";
import { readCredential } from "./credentials.ts";
import type { SupervisorProfile } from "./profile.ts";
import { runSupervisor, type RunnerOptions, type SupervisorRequest, type SupervisorResult } from "./runner.ts";

export type SupervisorCall = (request: SupervisorRequest) => Promise<SupervisorResult>;

export interface BackendOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  runner?: RunnerOptions;
  fetch?: FetchLike;
}

/** Where the profile's key comes from, said without the key. */
export function describeKeySource(profile: SupervisorProfile, options: BackendOptions = {}): string {
  if (profile.backend !== "api" || !profile.api) return "none (the harness CLI keeps its own login)";
  const api = profile.api;
  if (api.keyEnv)
    return `the ${api.keyEnv} environment variable (${(options.env ?? process.env)[api.keyEnv] ? "set" : "not set"})`;
  let saved: boolean;
  try {
    saved = readCredential(api.provider, options.home ?? ctrlplaneHome()) !== null;
  } catch {
    return "credentials.json (unreadable: run `ctrlplane supervisor setup` again)";
  }
  if (saved) return "credentials.json (saved)";
  return api.provider === "openai-compatible" ? "none (the server needs no key)" : "credentials.json (missing)";
}

/**
 * The one way to ask the Supervisor a profile names: the harness CLI, or the provider's API with the developer's key.
 * A problem (no key) comes back instead of a call, so each checkpoint falls back to its safe outcome.
 */
export function supervisorFor(
  profile: SupervisorProfile,
  options: BackendOptions = {},
): { call: SupervisorCall } | { problem: string } {
  const home = options.home ?? ctrlplaneHome(options.env);
  if (profile.backend === "claude-cli") {
    return { call: (request) => runSupervisor(request, { home, env: options.env, ...options.runner }) };
  }
  const api = profile.api;
  if (!api) return { problem: "the profile names the api backend but no provider" };
  let key: string | null;
  try {
    key = api.keyEnv ? ((options.env ?? process.env)[api.keyEnv] ?? null) : readCredential(api.provider, home);
  } catch (err) {
    return { problem: (err as Error).message };
  }
  if (!key && api.provider !== "openai-compatible")
    return {
      problem: api.keyEnv
        ? `${api.keyEnv} is not set in this environment`
        : "no API key is saved; run `ctrlplane supervisor setup`",
    };
  return {
    call: (request) =>
      runApiSupervisor(
        request,
        { provider: api.provider, model: request.model, key: key ?? "", baseUrl: api.baseUrl },
        options.fetch,
      ),
  };
}
