import { createHash } from "node:crypto";
import { redactSecrets } from "../../storage/src/index.ts";

export interface InputSection {
  title: string;
  body: string;
  /** Bytes this section may take after redaction. */
  maxBytes: number;
}

export interface SupervisorInput {
  text: string;
  bytes: number;
  sha256: string;
  /** Sections that were cut to fit, so a checkpoint can say its view was partial. */
  truncated: string[];
}

export const MAX_INPUT_BYTES = 120_000;

/** `text` cut to at most `max` UTF-8 bytes without splitting a character. */
function cutBytes(text: string, max: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= max) return text;
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Everything the Supervisor sees is built here, from data AgentDock chose: it has no tools, so it reads nothing
 * else. Each section is redacted before it is measured, so the caps apply to exactly what is sent.
 */
export function buildInput(sections: readonly InputSection[], maxTotal = MAX_INPUT_BYTES): SupervisorInput {
  const truncated: string[] = [];
  const parts: string[] = [];
  let used = 0;
  for (const section of sections) {
    const header = `## ${section.title}\n`;
    const clean = redactSecrets(section.body).sanitized;
    const room = Math.max(0, Math.min(section.maxBytes, maxTotal - used - Buffer.byteLength(header) - 64));
    let body = clean;
    if (Buffer.byteLength(clean) > room) {
      body = `${cutBytes(clean, room)}\n[cut: ${Buffer.byteLength(clean) - room} more bytes not shown]`;
      truncated.push(section.title);
    }
    const part = `${header}${body}\n`;
    parts.push(part);
    used += Buffer.byteLength(part);
  }
  const text = parts.join("\n");
  return {
    text,
    bytes: Buffer.byteLength(text),
    sha256: createHash("sha256").update(text).digest("hex"),
    truncated,
  };
}
