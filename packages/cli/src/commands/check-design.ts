import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileDiffPath, parseUnifiedDiff } from "../../../git-analyzer/src/index.ts";
import {
  checkDesignRule,
  describeViolation,
  missingDecisions,
  parseDesignRules,
  type AddedLine,
  type DesignRule,
  type DesignViolation,
} from "../../../policy-engine/src/index.ts";
import type { CommandResult } from "../lib/result.ts";

const PROJECT_POLICY = ".ctrlplane/policies.json";
const DECISIONS = "docs/DECISIONS.md";

/** Thrown when the check cannot run; the command then exits 2 so CI fails closed. */
class CannotCheck extends Error {}

/** No shell, and the `-c` flags and `--no-ext-diff`/`--no-textconv` stop the repo's own config from starting a program. */
function git(root: string, args: string[]): string {
  try {
    return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.quotepath=off", ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "").trim();
    throw new CannotCheck(`git ${args[0]} failed${stderr ? `: ${stderr.split("\n")[0]}` : ""}`, { cause: err });
  }
}

/** The design rules as the base commit has them, so a branch cannot drop the rule it breaks. */
function rulesAt(root: string, base: string): DesignRule[] {
  let text: string;
  try {
    text = execFileSync("git", ["show", `${base}:${PROJECT_POLICY}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new CannotCheck(`${base}:${PROJECT_POLICY} is not valid JSON: ${(err as Error).message}`, { cause: err });
  }
  try {
    return parseDesignRules((parsed as { designRules?: unknown } | null)?.designRules, `${base}:${PROJECT_POLICY}`);
  } catch (err) {
    throw new CannotCheck((err as Error).message, { cause: err });
  }
}

/** Ids of base rules the working tree's policy file no longer has, to point the reviewer at them. */
function droppedRules(root: string, rules: DesignRule[]): string[] {
  const file = join(root, PROJECT_POLICY);
  if (!existsSync(file)) return rules.map((r) => r.id);
  try {
    const now = parseDesignRules(
      (JSON.parse(readFileSync(file, "utf8")) as { designRules?: unknown }).designRules,
      file,
    );
    return rules.filter((r) => !now.some((n) => JSON.stringify(n) === JSON.stringify(r))).map((r) => r.id);
  } catch {
    return rules.map((r) => r.id);
  }
}

export function checkDesign(root: string, base: string): { violations: DesignViolation[]; notes: string[] } {
  git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  const rules = rulesAt(root, base);
  const notes: string[] = [];
  if (rules.length === 0) return { violations: [], notes: [`No design rules in ${base}:${PROJECT_POLICY}.`] };

  const mergeBase = git(root, ["merge-base", base, "HEAD"]).trim();
  // Against the working tree, so uncommitted changes count too.
  const diff = git(root, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", mergeBase]);
  const violations: DesignViolation[] = [];
  for (const file of parseUnifiedDiff(diff)) {
    const path = fileDiffPath(file);
    const added: AddedLine[] = file.hunks.flatMap((h) =>
      h.lines.filter((l) => l.type === "add").map((l) => ({ line: l.newLineNumber, text: l.content })),
    );
    for (const rule of rules) violations.push(...checkDesignRule(rule, path, added));
  }
  // `git diff` leaves out new files nobody has added yet; every line of one is new.
  for (const path of git(root, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean)) {
    let text: string;
    try {
      text = readFileSync(join(root, path), "utf8");
    } catch {
      continue;
    }
    const added = text.split("\n").map((line, i) => ({ line: i + 1, text: line }));
    for (const rule of rules) violations.push(...checkDesignRule(rule, path, added));
  }

  const dropped = droppedRules(root, rules);
  if (dropped.length)
    notes.push(
      `This branch removes or changes design rules ${dropped.join(", ")}; they were checked as ${base} has them.`,
    );
  const decisionsFile = join(root, DECISIONS);
  if (existsSync(decisionsFile)) {
    const missing = missingDecisions(rules, readFileSync(decisionsFile, "utf8"));
    if (missing.length) notes.push(`${DECISIONS} has no entry for ${missing.join(", ")}.`);
  }
  return { violations, notes };
}

/**
 * `ctrlplane check-design [--base <ref>]`: exit 0 when the branch keeps every design rule, 1 when it breaks
 * one, 2 when it cannot check (no git, an unknown base, a malformed rule), so a CI job fails closed.
 */
export function handleCheckDesignCommand(args: string[], projectPath = process.cwd()): CommandResult {
  const i = args.indexOf("--base");
  const base = i === -1 ? "origin/main" : args[i + 1];
  if (!base || base.startsWith("-")) return { output: "Usage: ctrlplane check-design [--base <ref>]", exitCode: 2 };
  let result: ReturnType<typeof checkDesign>;
  try {
    result = checkDesign(resolve(projectPath), base);
  } catch (err) {
    if (!(err instanceof CannotCheck)) throw err;
    return { output: `check-design could not run: ${err.message}`, exitCode: 2 };
  }
  const lines = [...result.notes];
  if (result.violations.length === 0) {
    lines.push("No design rule is broken.");
    return { output: lines.join("\n"), exitCode: 0 };
  }
  lines.push(`${result.violations.length} design rule violation(s) against ${base}:`);
  for (const v of result.violations) lines.push(`  ${describeViolation(v)}`);
  lines.push("Change the code to keep the decision, or have the developer change the decision and its rule.");
  return { output: lines.join("\n"), exitCode: 1 };
}
