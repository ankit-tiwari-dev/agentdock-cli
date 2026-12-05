import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { specPath } from "../../core/src/index.ts";
import type { InputSection } from "./input.ts";

/** What the Supervisor reads about a project: the files where its decisions are written down. */
export const PROJECT_FILES: readonly { path: string; title: string; maxBytes: number; keep: "head" | "tail" }[] = [
  { path: "CLAUDE.md", title: "Project rules (CLAUDE.md)", maxBytes: 12_000, keep: "head" },
  { path: "AGENTS.md", title: "Project rules (AGENTS.md)", maxBytes: 8_000, keep: "head" },
  { path: "CONSTRAINTS.md", title: "Quality bar (CONSTRAINTS.md)", maxBytes: 8_000, keep: "head" },
  { path: "docs/ARCHITECTURE.md", title: "Architecture (docs/ARCHITECTURE.md)", maxBytes: 12_000, keep: "head" },
  // Decision records grow at the end, so the newest decisions are the ones kept.
  {
    path: "docs/DECISIONS.md",
    title: "Decision records, newest last (docs/DECISIONS.md)",
    maxBytes: 30_000,
    keep: "tail",
  },
];

const READ_LIMIT = 256 * 1024;

/** Refuse a symlink at open where the OS can; never wait on a FIFO an agent left in place of a file. */
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * A regular file inside the project, at most `READ_LIMIT` bytes read. A symlink is never followed: an agent could
 * point one at a file outside the project, such as the developer's credentials. The file is opened first and read
 * only through that handle, which must be the same regular file the path names, so swapping the path for a link
 * after the check changes nothing.
 */
function readRegularFile(full: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(full, OPEN_FLAGS);
    const opened = fstatSync(fd);
    const named = lstatSync(full);
    if (!opened.isFile() || !named.isFile() || opened.ino !== named.ino || opened.dev !== named.dev) return null;
    const buf = Buffer.alloc(Math.min(opened.size, READ_LIMIT));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function keepTail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return `[older text not shown]\n${buf.subarray(start).toString("utf8")}`;
}

/** The project's written decisions as input sections, the approved spec first; missing files are left out. */
export function projectContextSections(projectRoot: string): InputSection[] {
  const sections: InputSection[] = [];
  const spec = readRegularFile(specPath(projectRoot));
  if (spec !== null && spec.trim())
    sections.push({ title: "Current spec (.ctrlplane/spec.md)", body: spec, maxBytes: 8_000 });
  for (const file of PROJECT_FILES) {
    const text = readRegularFile(join(projectRoot, file.path));
    if (text === null || !text.trim()) continue;
    sections.push({
      title: file.title,
      // The marker keepTail adds must fit too, or buildInput would cut the newest text instead.
      body: file.keep === "tail" ? keepTail(text, file.maxBytes - 64) : text,
      maxBytes: file.maxBytes,
    });
  }
  return sections;
}
