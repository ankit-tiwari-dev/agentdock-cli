import { redactSecrets } from "../../storage/src/index.ts";
import type { Provider } from "./profile.ts";
import type { HarnessReading, SupervisorRequest, SupervisorResult } from "./runner.ts";
import { validate, type JsonSchema } from "./schema.ts";

/** Where and how one API call goes. The key is passed in, never read from here, and never logged. */
export interface ApiTarget {
  provider: Provider;
  model: string;
  /** Empty only for an openai-compatible server that needs none (a local model). */
  key: string;
  baseUrl?: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const MAX_TOKENS = 4096;
const MAX_ERROR_TEXT = 300;

function schemaHint(schema: JsonSchema): string {
  return `Answer with one JSON object, and nothing else, that matches this JSON Schema:\n${JSON.stringify(schema)}`;
}

/**
 * The HTTP request for one Supervisor call. The key goes only in a header (Gemini's `x-goog-api-key` included),
 * never in the URL, so it cannot reach a URL in a log or an error.
 */
export function buildApiRequest(
  target: ApiTarget,
  request: Pick<SupervisorRequest, "systemPrompt" | "schema"> & { input: string },
): { url: string; init: RequestInit } {
  const json = (headers: Record<string, string>, body: unknown): RequestInit => ({
    method: "POST",
    // fetch keeps x-api-key and x-goog-api-key on a redirect to another host, so a redirect is refused.
    redirect: "error",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  switch (target.provider) {
    case "anthropic":
      return {
        url: "https://api.anthropic.com/v1/messages",
        init: json(
          { "x-api-key": target.key, "anthropic-version": "2023-06-01" },
          {
            model: target.model,
            max_tokens: MAX_TOKENS,
            system: request.systemPrompt,
            messages: [{ role: "user", content: request.input }],
            tools: [{ name: "answer", description: "Give the answer.", input_schema: request.schema }],
            tool_choice: { type: "tool", name: "answer" },
          },
        ),
      };
    case "openai":
      return {
        url: "https://api.openai.com/v1/chat/completions",
        init: json(
          { authorization: `Bearer ${target.key}` },
          {
            model: target.model,
            messages: [
              { role: "system", content: request.systemPrompt },
              { role: "user", content: request.input },
            ],
            response_format: { type: "json_schema", json_schema: { name: "answer", schema: request.schema } },
          },
        ),
      };
    case "gemini":
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(target.model)}:generateContent`,
        init: json(
          { "x-goog-api-key": target.key },
          {
            systemInstruction: { parts: [{ text: `${request.systemPrompt}\n\n${schemaHint(request.schema)}` }] },
            contents: [{ role: "user", parts: [{ text: request.input }] }],
            generationConfig: { responseMimeType: "application/json", maxOutputTokens: MAX_TOKENS },
          },
        ),
      };
    case "openai-compatible":
      return {
        url: `${target.baseUrl}/chat/completions`,
        init: json(target.key ? { authorization: `Bearer ${target.key}` } : {}, {
          model: target.model,
          messages: [
            { role: "system", content: `${request.systemPrompt}\n\n${schemaHint(request.schema)}` },
            { role: "user", content: request.input },
          ],
          response_format: { type: "json_object" },
        }),
      };
  }
}

/** The value at `path` in parsed JSON (object keys and array indexes), or undefined. */
function at(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const step of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string | number, unknown>)[step];
  }
  return current;
}

/** The structured answer in a provider's response body, or why there is none. */
export function readApiAnswer(provider: Provider, body: unknown): { output: unknown } | { problem: string } {
  const parse = (text: unknown): { output: unknown } | { problem: string } => {
    if (typeof text !== "string") return { problem: "the response held no text answer" };
    try {
      return { output: JSON.parse(text) };
    } catch {
      return { problem: "the answer was not JSON" };
    }
  };
  if (provider === "anthropic") {
    const content = at(body, "content");
    const block = Array.isArray(content) ? content.find((c) => at(c, "type") === "tool_use") : undefined;
    return block ? { output: at(block, "input") } : { problem: "the response held no answer" };
  }
  if (provider === "gemini") return parse(at(body, "candidates", 0, "content", "parts", 0, "text"));
  return parse(at(body, "choices", 0, "message", "content"));
}

/** `text` with the key and anything key-shaped removed, cut short: a provider's error may echo what it was sent. */
export function scrub(text: string, key: string): string {
  const withoutKey = key ? text.split(key).join("[REDACTED_SECRET:API_KEY]") : text;
  const clean = redactSecrets(withoutKey).sanitized;
  return clean.length > MAX_ERROR_TEXT ? `${clean.slice(0, MAX_ERROR_TEXT)}…` : clean;
}

/**
 * One Supervisor call over a provider's API. It never throws, and its result goes through the same schema check,
 * budget and `combine()` as the harness CLI's (D-27).
 */
export async function runApiSupervisor(
  request: SupervisorRequest,
  target: ApiTarget,
  fetchImpl: FetchLike = fetch,
): Promise<SupervisorResult> {
  const started = Date.now();
  const done = (reading: HarnessReading): SupervisorResult => ({ ...reading, durationMs: Date.now() - started });
  const { url, init } = buildApiRequest(target, { ...request, input: request.input.text });
  // A plain timer, not AbortSignal.timeout(): that one does not keep the process alive while it waits.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new DOMException("timed out", "TimeoutError")), request.budgetMs);
  try {
    return await ask(fetchImpl, url, init, abort.signal, request, target, done);
  } finally {
    clearTimeout(timer);
  }
}

async function ask(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  request: SupervisorRequest,
  target: ApiTarget,
  done: (reading: HarnessReading) => SupervisorResult,
): Promise<SupervisorResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal });
  } catch (err) {
    const e = err as Error;
    if (e.name === "TimeoutError" || e.name === "AbortError")
      return done({ status: "timeout", detail: `no answer within ${request.budgetMs} ms` });
    return done({ status: "error", detail: `the request failed: ${scrub(e.message, target.key)}` });
  }
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    const e = err as Error;
    if (e.name === "TimeoutError" || e.name === "AbortError")
      return done({ status: "timeout", detail: `no answer within ${request.budgetMs} ms` });
    return done({ status: "error", detail: "the response could not be read" });
  }
  if (!response.ok) return done({ status: "error", detail: `HTTP ${response.status}: ${scrub(text, target.key)}` });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return done({ status: "invalid", detail: "the provider did not answer with JSON" });
  }
  const answer = readApiAnswer(target.provider, body);
  if ("problem" in answer) return done({ status: "invalid", detail: answer.problem });
  const problem = validate(request.schema, answer.output);
  if (problem) return done({ status: "invalid", detail: `the answer does not match its schema: ${problem}` });
  return done({ status: "ok", output: answer.output });
}
