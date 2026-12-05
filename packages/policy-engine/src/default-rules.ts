import { supervisorCredentialsPath, supervisorProfilePath, type PolicyRule } from "../../core/src/index.ts";
import { isSensitiveFile, isTestFile } from "../../git-analyzer/src/index.ts";
import { matchesAnyGlob } from "./glob.ts";
import {
  argv,
  argvVariants,
  comparablePath,
  ctrlplaneHome,
  cwdPerSubCommand,
  gitSubcommand,
  isCatastrophicDelete,
  isDiskWipe,
  isForceCheckout,
  isForceClean,
  isForcePush,
  isHardReset,
  isInside,
  readsSensitiveFile,
  isFileOrItsTemp,
  shellReachesFile,
  shellTouchesProtected,
  stopsDaemon,
  type ShellPathPolicy,
} from "./command-checks.ts";
import { isDynamicWord, normalizeProgram } from "./shell.ts";
import { readFileSync } from "node:fs";
import { CTRLPLANE_DIR, daemonLockPath } from "../../core/src/index.ts";

/** The running daemon's PID from its lock file, or undefined; read only when a command kills a literal PID. */
function daemonPid(projectRoot: string): number | undefined {
  try {
    const pid = (JSON.parse(readFileSync(daemonLockPath(projectRoot), "utf8")) as { pid?: unknown } | null)?.pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Freezes an object graph so code loaded later (a custom rules module) cannot rewrite it. */
export function deepFreeze<T>(value: T): T {
  if (value !== null && (typeof value === "object" || typeof value === "function") && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value as object)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
  }
  return value;
}

export const AGENT_HOOK_CONFIG_FILES: readonly string[] = Object.freeze([
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".codex/hooks.json",
  ".codex/config.toml",
  ".cursor/hooks.json",
  ".opencode/opencode.json",
  ".opencode/plugins/ctrlplane.mjs",
  ".gemini/settings.json",
]);

/** The folders holding those files: deleting or moving one removes the hooks inside it. */
const AGENT_HOOK_DIRS: readonly string[] = Object.freeze([
  ...new Set(
    AGENT_HOOK_CONFIG_FILES.flatMap((f) =>
      f
        .split("/")
        .slice(0, -1)
        .map((_, i, a) => a.slice(0, i + 1).join("/")),
    ),
  ),
]);

const HOOK_CONFIG_PATHS = [...AGENT_HOOK_CONFIG_FILES, ...AGENT_HOOK_DIRS];

/**
 * Whether an agent may run a `ctrlplane` command: always (`"safe"`), never (`offSwitch: "all"`), or not
 * with some sub-commands. `matchInProse: false` keeps a command out of the raw-text match on prose, so a
 * commit message or doc that names it stays allowed; run as a command, or named in the code argument of
 * an interpreter one-liner (`node -e`, `python -c`, ...), it is still caught.
 */
export type CommandSafety =
  | "safe"
  | { offSwitch: "all" | readonly string[]; matchInProse?: false }
  | { safeOnly: readonly string[]; matchInProse?: false };

/**
 * Every `ctrlplane` command, with the sub-commands an agent must never run on itself: they stop, pause,
 * weaken or uninstall supervision (`init` can rewrite the hooks), write what the next session is told
 * (`handoff`, `memory add`) or treats as approved (`spec approve`), or choose who supervises (`supervisor`, all but
 * `status`, D-25). Both off-switch checks below are built from this table, and
 * `packages/cli/tests/command-safety.test.ts` fails when `cli.ts` has a command this table does not list.
 */
export const CLI_COMMAND_SAFETY: Readonly<Record<string, CommandSafety>> = {
  init: { offSwitch: "all", matchInProse: false },
  stop: { offSwitch: "all" },
  pause: { offSwitch: "all" },
  uninstall: { offSwitch: "all" },
  policies: { offSwitch: ["disable", "off", "observe", "set"] },
  memory: { offSwitch: ["add", "rm"] },
  spec: { offSwitch: ["approve"], matchInProse: false },
  supervisor: { safeOnly: ["status"] },
  handoff: { safeOnly: ["show"], matchInProse: false },
  resume: "safe",
  "check-design": "safe",
  context: "safe",
  capabilities: "safe",
  start: "safe",
  status: "safe",
  "daemon-run": "safe",
  verify: "safe",
  explain: "safe",
  audit: "safe",
  coach: "safe",
  backtrace: "safe",
  commit: "safe",
  cost: "safe",
  hook: "safe",
  help: "safe",
};

function offSwitchPattern(inCode: boolean): string {
  const alternatives = Object.entries(CLI_COMMAND_SAFETY).flatMap(([name, safety]) => {
    if (safety === "safe" || (!inCode && safety.matchInProse === false)) return [];
    if ("offSwitch" in safety) {
      return [safety.offSwitch === "all" ? name : String.raw`${name}\s+(?:${safety.offSwitch.join("|")})`];
    }
    return [String.raw`${name}(?!\s+(?:${safety.safeOnly.join("|")})\b)`];
  });
  return `(?:${alternatives.join("|")})\\b`;
}

// Raw-text match, kept for an off-switch typed inside another program's string
// (`node -e "execSync('ctrlplane stop')"`), where the shell parser cannot see the words; the code
// argument of an interpreter one-liner also gets the `matchInProse: false` commands.
function offSwitchRegExp(inCode: boolean): RegExp {
  const verbs = offSwitchPattern(inCode);
  return new RegExp(String.raw`\bctrlplane(?:\.cmd|\.ps1)?\s+${verbs}|\bbin\.ts["']?\s+${verbs}`, "i");
}
const SUPERVISOR_OFF_SWITCH = offSwitchRegExp(false);
const SUPERVISOR_OFF_SWITCH_IN_CODE = offSwitchRegExp(true);

// The option that starts the code argument, per interpreter; shells, `eval` and PowerShell `-Command`
// are absent because `shell.ts` already splits their scripts into commands that are checked as words.
const INTERPRETER_CODE_FLAGS: readonly (readonly [RegExp, RegExp])[] = [
  [/^(?:node|nodejs|bun|tsx)$/, /^(?:-[ep]+|--eval|--print)(?:=|$)/],
  [/^(?:python[\d.]*|py|pypy[\d.]*)$/, /^-[a-zA-Z]*c/],
  [/^perl$/, /^-[a-zA-Z]*[eE]/],
  [/^ruby$/, /^-[a-zA-Z]*e/],
  [/^php$/, /^-[a-zA-Z]*r/],
  [/^deno$/, /^eval$/],
];

/** The words of an interpreter one-liner from its code option on (`node -e <code>`); null for any other command. */
function interpreterCode(words: string[]): string | null {
  const entry = INTERPRETER_CODE_FLAGS.find(([program]) => program.test(words[0] ?? ""));
  if (!entry) return null;
  const at = words.findIndex((w, i) => i > 0 && entry[1].test(w));
  return at === -1 ? null : words.slice(at).join(" ");
}

/** True when the shell runs the word as written: no expansion, substitution, glob or brace expansion. */
function isLiteralWord(word: string): boolean {
  return !/[$`*?[]|\{[^}]*(?:,|\.\.)[^}]*\}/.test(word);
}

/** True when `words` (the command after `ctrlplane`, options removed) is an off-switch in CLI_COMMAND_SAFETY. */
function isOffSwitch(words: string[]): boolean {
  const [a, b] = words.map((w) => w.toLowerCase());
  if (a === undefined) return false;
  // The shell picks the real command at run time, so a computed word could be any off-switch.
  if (!isLiteralWord(a)) return true;
  const safety = Object.hasOwn(CLI_COMMAND_SAFETY, a) ? CLI_COMMAND_SAFETY[a] : undefined;
  if (safety === undefined || safety === "safe") return false;
  if (b !== undefined && !isLiteralWord(b)) return true;
  if ("offSwitch" in safety) return safety.offSwitch === "all" || (b !== undefined && safety.offSwitch.includes(b));
  return b === undefined || !safety.safeOnly.includes(b);
}

const CLI_PACKAGE = /@ctrlplane\/cli(?:@[\w.-]+)?$/i;
const CLI_SCRIPT = /(?:^|[\\/])bin\.[jt]s$/i;

/**
 * Looks at the words as the shell will run them (quotes and escapes removed, wrappers peeled),
 * so `ctrl''plane "pause"`, `ctrlplane pa\use` and `npx ctrlplane --verbose stop` all match. A
 * command name the shell computes at run time (`c=ctrlplane; $c pause`) followed by an
 * off-switch verb is treated as the CLI too.
 */
export function isSupervisorOffSwitch(sub: string): boolean {
  if (SUPERVISOR_OFF_SWITCH.test(sub)) return true;
  for (const words of argvVariants(sub)) {
    const code = interpreterCode(words);
    if (code !== null && SUPERVISOR_OFF_SWITCH_IN_CODE.test(code)) return true;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const isCli =
        normalizeProgram(w) === "ctrlplane" ||
        CLI_PACKAGE.test(w) ||
        CLI_SCRIPT.test(w) ||
        (i === 0 && isDynamicWord(w));
      if (!isCli) continue;
      if (isOffSwitch(words.slice(i + 1).filter((x) => !x.startsWith("-")))) return true;
    }
  }
  return false;
}

export interface SafetyRuleOptions {
  /** Further files agents may never write, e.g. the configured custom rules module (absolute paths). */
  protectedFiles?: string[];
}

/**
 * Builds the always-on and default safety rules. Each call returns fresh rule objects, so the
 * engine for a project is never built from objects a custom rules module could have reached.
 */
export function createSafetyRules(options: SafetyRuleOptions = {}): PolicyRule[] {
  const protectedFiles = [...(options.protectedFiles ?? [])];

  const hookConfigPolicy: ShellPathPolicy = {
    isProtected: (p) => matchesAnyGlob(p, HOOK_CONFIG_PATHS),
    samples: HOOK_CONFIG_PATHS,
  };

  const isProtectedFile = (p: string, root: string) =>
    protectedFiles.some((f) => comparablePath(p, root) === comparablePath(f, root));

  return [
    {
      id: "RULE-BLOCK-AGENT-SELF-TAMPER",
      name: "Prevent Agent Self-Tampering",
      description: "Blocks agents from editing their own hook configuration or switching the supervisor off.",
      event: "PreToolUse",
      category: "integrity",
      alwaysOn: true,
      targetTools: ["Edit", "Write", "Bash"],
      filePatterns: [...AGENT_HOOK_CONFIG_FILES],
      action: "DENY",
      message: "Security Violation: Agents cannot edit or disable their own supervision hooks.",
      check: (ctx) => {
        for (const sub of ctx.subCommands) {
          if (isSupervisorOffSwitch(sub)) {
            return {
              message: `Security Violation: Agents cannot stop, pause, re-install or reconfigure their own supervisor, or write its memory, handoffs or spec approval (Triggered by command: '${sub}')`,
            };
          }
        }
        const sub = shellTouchesProtected(ctx.subCommands, ctx.projectRoot, hookConfigPolicy);
        if (sub) {
          return {
            message: `Security Violation: Agents cannot edit or disable their own supervision hooks. (Triggered by command: '${sub}')`,
          };
        }
        const stop = stopsDaemon(ctx.subCommands, () => daemonPid(ctx.projectRoot));
        if (stop === "daemon") {
          return {
            message: `Security Violation: Agents cannot stop the AgentDock daemon. Stop the process you mean by its own name or PID. (Triggered by command: '${ctx.subCommands.join(" ; ")}')`,
          };
        }
        if (stop === "every-node") {
          return {
            action: "REQUIRE_MANUAL_APPROVAL",
            message: `This stops every Node process, including the AgentDock daemon and the developer's editor tools. Ask the developer, or stop the process you mean by its own name or PID. (Triggered by command: '${ctx.subCommands.join(" ; ")}')`,
          };
        }
        return null;
      },
    },

    {
      id: "RULE-BLOCK-CTRLPLANE-MUTATION",
      name: "Protect Control Plane Files",
      description:
        "Blocks agents from modifying supervisor state, specs, user-level config, custom rules or Git internals.",
      event: "PreToolUse",
      category: "integrity",
      alwaysOn: true,
      targetTools: ["Edit", "Write", "Bash"],
      filePatterns: [".ctrlplane/**", ".git/**"],
      action: "DENY",
      message:
        "Access Denied: AI agents are strictly forbidden from modifying control plane configuration or Git internals.",
      check: (ctx) => {
        const home = ctrlplaneHome();
        const root = ctx.projectRoot;
        const hit = ctx.filePaths.find((p) => isInside(p, home, root) || isProtectedFile(p, root));
        if (hit)
          return {
            message: `Access Denied: AI agents cannot modify the user-level control plane config or custom rules. (Target file: '${hit}')`,
          };
        const policy: ShellPathPolicy = {
          isProtected: (p) =>
            matchesAnyGlob(p, [CTRLPLANE_DIR, `${CTRLPLANE_DIR}/**`, ".git", ".git/**"]) ||
            isInside(p, home, root) ||
            isProtectedFile(p, root),
          samples: [CTRLPLANE_DIR, ".git", home, ...protectedFiles],
        };
        const sub = shellTouchesProtected(ctx.subCommands, root, policy);
        if (sub) {
          return {
            message: `Access Denied: AI agents are strictly forbidden from modifying control plane configuration or Git internals. (Triggered by command: '${sub}')`,
          };
        }
        return null;
      },
    },

    {
      id: "RULE-BLOCK-DESTRUCTIVE-SHELL",
      name: "Block Destructive Shell Commands",
      description:
        "Blocks recursive deletes of root/home/outside-project paths, force pushes, hard resets, forced checkouts, forced cleans and disk wipes.",
      event: "PreToolUse",
      category: "destructive",
      targetTools: ["Bash"],
      action: "DENY",
      message: "Destructive command blocked by safety policy. Use targeted, non-destructive operations.",
      check: (ctx) => {
        const cwds = cwdPerSubCommand(ctx.subCommands);
        for (let i = 0; i < ctx.subCommands.length; i++) {
          const sub = ctx.subCommands[i];
          let what: string | null = null;
          if (isCatastrophicDelete(sub, ctx.projectRoot, cwds[i]))
            what = "recursive delete outside the project or of a protected location";
          else if (isForcePush(sub)) what = "force push (use --force-with-lease if you must rewrite your own branch)";
          else if (isHardReset(sub)) what = "git reset --hard discards uncommitted work";
          else if (isForceCheckout(sub)) what = "a forced checkout discards uncommitted work";
          else if (isForceClean(sub)) what = "git clean -fd deletes untracked files";
          else if (isDiskWipe(sub)) what = "disk format or raw device write";
          if (what) {
            return {
              message: `Destructive command blocked by safety policy: ${what}. Use targeted, non-destructive operations. (Triggered by command: '${sub}')`,
            };
          }
        }
        return null;
      },
    },

    {
      id: "RULE-BLOCK-SUPERVISOR-CREDENTIALS",
      name: "Protect the Supervisor's API key",
      description:
        "The developer's Supervisor API key lives only in $CTRLPLANE_HOME/credentials.json, or in the environment variable their profile names (D-27). Agents may not read, copy or search that file, or print that variable.",
      event: "PreToolUse",
      category: "secrets",
      alwaysOn: true,
      action: "DENY",
      message: "Access Denied: the Supervisor's API key belongs to the developer; agents may not read or copy it.",
      check: (ctx) => {
        const file = supervisorCredentialsPath();
        const root = ctx.projectRoot;
        const searches = ctx.canonicalVerb === "file_list";
        const hit = ctx.filePaths.find((p) => isFileOrItsTemp(p, file, root) || (searches && isInside(file, p, root)));
        if (hit)
          return {
            message: `Access Denied: the Supervisor's API key belongs to the developer; agents may not read or copy it. (Target: '${hit}')`,
          };
        const sub = shellReachesFile(ctx.subCommands, root, file);
        if (sub)
          return {
            message: `Access Denied: the Supervisor's API key belongs to the developer; agents may not read or copy it. (Triggered by command: '${sub}')`,
          };
        const name = supervisorKeyEnv();
        const named =
          name && ctx.subCommands.find((s) => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(s));
        return named
          ? {
              message: `Access Denied: ${name} holds the Supervisor's API key; agents may not print or pass it on. (Triggered by command: '${named}')`,
            }
          : null;
      },
    },

    {
      id: "RULE-BLOCK-SECRET-READS",
      name: "Block Secret File Access",
      description:
        "Blocks reading or writing .env files, private keys and credential stores. Example env files stay readable.",
      event: "PreToolUse",
      category: "secrets",
      targetTools: ["Read", "Edit", "Write", "Grep", "Bash"],
      action: "DENY",
      message: "Security Policy: Reading private credentials, environment secrets, or private keys is prohibited.",
      check: (ctx) => {
        for (const p of ctx.filePaths) {
          if (isSensitiveFile(p)) {
            return {
              message: `Security Policy: Reading private credentials, environment secrets, or private keys is prohibited. (Target file: '${p}')`,
            };
          }
        }
        for (const sub of ctx.subCommands) {
          const file = readsSensitiveFile(sub);
          if (file) {
            return {
              message: `Security Policy: Reading private credentials, environment secrets, or private keys is prohibited. (Triggered by command: '${sub}')`,
            };
          }
        }
        return null;
      },
    },

    {
      id: "RULE-PROTECT-EXISTING-TESTS",
      name: "Anti-Test-Gaming Guard",
      description:
        "Asks the developer before an agent edits or deletes an existing test file. New test files are fine.",
      event: "PreToolUse",
      category: "integrity",
      targetTools: ["Edit", "Write", "Bash"],
      params: { extraTestGlobs: [] as string[] },
      action: "REQUIRE_MANUAL_APPROVAL",
      message:
        "Anti-Test-Gaming Policy: Modification of existing test suites requires explicit developer approval. Coding agents must fix bugs in source code, not weaken test assertions.",
      check: (ctx, params) => {
        const extra = Array.isArray(params.extraTestGlobs) ? (params.extraTestGlobs as string[]) : [];
        const isTest = (p: string) => isTestFile(p) || (extra.length > 0 && matchesAnyGlob(p, extra));
        for (const p of ctx.filePaths) {
          if (isTest(p) && ctx.isExistingFile(p)) {
            return {
              message: `Anti-Test-Gaming Policy: Modification of existing test suites requires explicit developer approval. Coding agents must fix bugs in source code, not weaken test assertions. (Target file: '${p}')`,
            };
          }
        }
        for (const sub of ctx.subCommands) {
          const t = argv(sub);
          const g = gitSubcommand(sub);
          const operands =
            g && (g.verb === "rm" || g.verb === "mv") ? g.args : t[0] === "rm" || t[0] === "mv" ? t.slice(1) : null;
          if (operands && operands.some((a) => !a.startsWith("-") && isTest(a))) {
            return {
              message: `Anti-Test-Gaming Policy: Deleting or moving existing tests requires explicit developer approval. (Triggered by command: '${sub}')`,
            };
          }
        }
        return null;
      },
    },
  ];
}

export const DEFAULT_SAFETY_RULES: readonly PolicyRule[] = deepFreeze(createSafetyRules());

/** The environment variable the Supervisor profile names as its API key, if any; read as data, never trusted further. */
function supervisorKeyEnv(): string | null {
  try {
    const profile = JSON.parse(readFileSync(supervisorProfilePath(), "utf8")) as { api?: { keyEnv?: unknown } };
    const name = profile.api?.keyEnv;
    return typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ? name : null;
  } catch {
    return null;
  }
}
