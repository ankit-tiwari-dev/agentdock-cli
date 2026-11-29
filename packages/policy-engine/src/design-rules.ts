import type { PolicyAction, PolicyRule, RuleContext } from "../../core/src/index.ts";
import { matchesAnyGlob } from "./glob.ts";

export type DesignRuleKind = "protect-path" | "forbid-import" | "forbid-pattern";

/** A project decision written as a check: which files it covers and what a change to them may not do. */
export interface DesignRule {
  id: string;
  /** The decision it protects, such as `D-15`. */
  decision: string;
  kind: DesignRuleKind;
  files: string[];
  /** forbid-import: the modules new code may import; an entry ending in `*` is a prefix. */
  allow?: string[];
  /** forbid-pattern: a regular expression no added line may match. */
  pattern?: string;
  /** What the hook does on a hit. */
  action: Extract<PolicyAction, "DENY" | "REQUIRE_MANUAL_APPROVAL">;
  message: string;
}

export interface AddedLine {
  line?: number;
  text: string;
}

export interface DesignViolation {
  ruleId: string;
  decision: string;
  file: string;
  line?: number;
  detail?: string;
  message: string;
}

const KINDS: DesignRuleKind[] = ["protect-path", "forbid-import", "forbid-pattern"];
const ACTIONS = ["DENY", "REQUIRE_MANUAL_APPROVAL"];
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DECISION = /^[A-Za-z]+-\d+$/;
const FILE_VERBS = new Set(["file_write", "file_edit"]);

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v.trim() !== "");
}

/**
 * The `designRules` list of one config file. Any malformed entry throws: a rule that silently did
 * nothing would look like a decision that is guarded when it is not.
 */
export function parseDesignRules(raw: unknown, source: string): DesignRule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${source}: designRules must be a list.`);
  const seen = new Set<string>();
  return raw.map((entry, i) => {
    const where = `${source}: designRules[${i}]`;
    if (!entry || typeof entry !== "object") throw new Error(`${where} must be an object.`);
    const r = entry as Record<string, unknown>;
    if (typeof r.id !== "string" || !ID.test(r.id))
      throw new Error(`${where}: id must be letters, digits, '.', '_' or '-' (at most 64).`);
    if (seen.has(r.id)) throw new Error(`${where}: id '${r.id}' is used twice.`);
    seen.add(r.id);
    if (typeof r.decision !== "string" || !DECISION.test(r.decision))
      throw new Error(`${where} (${r.id}): decision must name a decision, such as "D-15".`);
    if (typeof r.kind !== "string" || !KINDS.includes(r.kind as DesignRuleKind))
      throw new Error(`${where} (${r.id}): kind must be one of ${KINDS.join(", ")}.`);
    if (!isStringList(r.files)) throw new Error(`${where} (${r.id}): files must be a non-empty list of globs.`);
    if (typeof r.message !== "string" || r.message.trim() === "")
      throw new Error(`${where} (${r.id}): message must say what the decision rules out.`);
    if (r.action !== undefined && !ACTIONS.includes(r.action as string))
      throw new Error(`${where} (${r.id}): action must be DENY or REQUIRE_MANUAL_APPROVAL.`);
    const rule: DesignRule = {
      id: r.id,
      decision: r.decision,
      kind: r.kind as DesignRuleKind,
      files: r.files,
      action:
        (r.action as DesignRule["action"] | undefined) ??
        (r.kind === "protect-path" ? "REQUIRE_MANUAL_APPROVAL" : "DENY"),
      message: r.message,
    };
    if (rule.kind === "forbid-import") {
      if (!isStringList(r.allow)) throw new Error(`${where} (${r.id}): forbid-import needs an allow list.`);
      rule.allow = r.allow;
    }
    if (rule.kind === "forbid-pattern") {
      if (typeof r.pattern !== "string" || r.pattern === "")
        throw new Error(`${where} (${r.id}): forbid-pattern needs a pattern.`);
      try {
        new RegExp(r.pattern);
      } catch (err) {
        throw new Error(`${where} (${r.id}): pattern is not a valid regular expression: ${(err as Error).message}`, {
          cause: err,
        });
      }
      rule.pattern = r.pattern;
    }
    return rule;
  });
}

const IMPORT_FORMS = [
  /\bfrom\s*["']([^"'\n]+)["']/g,
  /^[+\s]*import\s*["']([^"'\n]+)["']/g,
  /\bimport\s*\(\s*["']([^"'\n]+)["']/g,
  /\brequire\s*\(\s*["']([^"'\n]+)["']/g,
];

/** The module names a line of JavaScript or TypeScript imports, in any of the static, dynamic or CommonJS forms. */
export function importSpecifiers(line: string): string[] {
  const found: string[] = [];
  for (const form of IMPORT_FORMS) {
    for (const m of line.matchAll(form)) found.push(m[1]);
  }
  return found;
}

function isAllowed(specifier: string, allow: string[]): boolean {
  return allow.some((a) => (a.endsWith("*") ? specifier.startsWith(a.slice(0, -1)) : specifier === a));
}

function violation(rule: DesignRule, file: string, line?: number, detail?: string): DesignViolation {
  return { ruleId: rule.id, decision: rule.decision, file, line, detail, message: rule.message };
}

/**
 * What a change to `file` breaks under `rule`. `added` is the new text the change brings; a protect-path
 * rule is broken by any change to a covered file, a deletion included.
 */
export function checkDesignRule(rule: DesignRule, file: string, added: AddedLine[]): DesignViolation[] {
  if (!matchesAnyGlob(file, rule.files)) return [];
  if (rule.kind === "protect-path") return [violation(rule, file)];
  const out: DesignViolation[] = [];
  const pattern = rule.kind === "forbid-pattern" ? new RegExp(rule.pattern!) : null;
  for (const { line, text } of added) {
    if (pattern) {
      if (pattern.test(text)) out.push(violation(rule, file, line, text.trim()));
      continue;
    }
    for (const spec of importSpecifiers(text)) {
      if (!isAllowed(spec, rule.allow!)) out.push(violation(rule, file, line, `imports "${spec}"`));
    }
  }
  return out;
}

/** `breaks D-15 (no-npm-in-backend): the backend imports no npm package`, plus where. */
export function describeViolation(v: DesignViolation): string {
  const where = v.line === undefined ? v.file : `${v.file}:${v.line}`;
  return `breaks ${v.decision} (${v.ruleId}): ${v.message} [${where}${v.detail ? `, ${v.detail}` : ""}]`;
}

/** The policy rule id a design rule runs under, kept apart from the built-in ids. */
function designPolicyId(rule: DesignRule): string {
  return `DESIGN-${rule.id}`;
}

/** Each design rule as a PreToolUse rule, so a file write that breaks a decision is stopped while the agent works. */
export function designRulesToPolicyRules(rules: readonly DesignRule[]): PolicyRule[] {
  return rules.map((rule) => ({
    id: designPolicyId(rule),
    name: `${rule.decision}: ${rule.message}`,
    description: `Design rule '${rule.id}' (${rule.kind}) on ${rule.files.join(", ")}.`,
    event: "PreToolUse",
    category: "design",
    action: rule.action,
    message: `This change breaks ${rule.decision}: ${rule.message}. Follow the decision, or ask the developer to change it.`,
    check: (ctx: RuleContext) => {
      if (!FILE_VERBS.has(ctx.canonicalVerb)) return null;
      const added = (ctx.content ?? "").split("\n").map((text) => ({ text }));
      for (const file of ctx.filePaths) {
        const [hit] = checkDesignRule(rule, file, added);
        if (hit) return { message: `This change ${describeViolation(hit)}` };
      }
      return null;
    },
  }));
}

/** The decisions the rules cite that `decisionsText` (a DECISIONS.md) has no heading for. */
export function missingDecisions(rules: readonly DesignRule[], decisionsText: string): string[] {
  const missing = new Set<string>();
  for (const r of rules) {
    const heading = new RegExp(`^#+\\s*${r.decision}\\b`, "m");
    if (!heading.test(decisionsText)) missing.add(r.decision);
  }
  return [...missing];
}
