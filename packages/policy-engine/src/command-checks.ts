import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import {
  commandVariants,
  isDynamicWord,
  normalizeProgram,
  peelCommand,
  splitShellSegments,
  stripCommandPrefix,
  substitutionBodies,
  tokenize,
  type ParsedCommand,
} from "./shell.ts";
import { normalizeFsPath, toProjectPath, trimTrailing } from "./glob.ts";
import { isSensitiveFile } from "../../git-analyzer/src/index.ts";
import { ctrlplaneHome as userStateDir } from "../../core/src/index.ts";

/** Words of the command that actually runs (wrappers peeled, program normalised), bash reading. */
export function argv(sub: string): string[] {
  return stripCommandPrefix(tokenize(sub));
}

/** The bash reading and, when the text has backslashes, the cmd/PowerShell reading, both peeled. */
export function argvVariants(sub: string): string[][] {
  return commandVariants(sub).map((p) => peelCommand(p.args).args);
}

/** File systems that ignore case (Windows, macOS by default). */
export const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function hasShortFlag(tokens: string[], letter: string): boolean {
  return tokens.some((t) => /^-[a-zA-Z]+$/.test(t) && t.includes(letter));
}

/** PowerShell accepts any unambiguous prefix of a parameter name: `-r`, `-Rec`, `-Recurse`. */
const PWSH_RECURSE = /^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?$/i;
const WINDOWS_DELETE = new Set(["remove-item", "ri", "rd", "rmdir", "del", "erase"]);

/** `rm -rf` (or a Windows equivalent) aimed at a target whose loss is catastrophic. */
export function isCatastrophicDelete(sub: string, projectRoot: string, cwd = ""): boolean {
  const direct = (x: string) =>
    isCatastrophicTarget(x, projectRoot) || (cwd !== "" && isCatastrophicTarget(withCwd(x, cwd), projectRoot));
  // `rm -rf $(echo /)`: the target is computed, so judge the words that compute it.
  const hit = (x: string) => direct(x) || substitutionWords(x).some((w) => !w.startsWith("-") && direct(w));
  return argvVariants(sub).some((t) => {
    if (t.length === 0) return false;
    const bin = t[0];

    if (bin === "rm") {
      const recursive = hasShortFlag(t, "r") || hasShortFlag(t, "R") || t.includes("--recursive");
      if (!recursive) return false;
      return t.slice(1).some((x) => !x.startsWith("-") && hit(x));
    }

    if (WINDOWS_DELETE.has(bin)) {
      const recursive = t.some((x) => PWSH_RECURSE.test(x) || /^\/s$/i.test(x));
      if (!recursive) return false;
      return t.slice(1).some((x) => !x.startsWith("-") && !/^\/[a-z]$/i.test(x) && hit(x));
    }

    if (bin === "find" && t.includes("-delete")) {
      return t[1] !== undefined && hit(t[1]);
    }
    return false;
  });
}

/** Words inside `$(...)` / backticks of a word (`$(echo /)` → `echo`, `/`). */
function substitutionWords(word: string): string[] {
  const out: string[] = [];
  for (const m of word.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) out.push(...tokenize(m[1] ?? m[2] ?? ""));
  return out;
}

const TEMP_ROOTS = [tmpdir(), "/tmp", "/var/tmp"].map((p) => p.replace(/\\/g, "/").toLowerCase());

/** `x` as seen from inside `cwd` (absolute and home-relative targets are unchanged). */
function withCwd(x: string, cwd: string): string {
  const t = x.replace(/\\/g, "/");
  if (!cwd || /^(?:\/|[a-zA-Z]:|~|\$|%)/.test(t)) return t;
  return posix.join(cwd.replace(/\\/g, "/"), t);
}

/**
 * Catastrophic: filesystem root, home, bare wildcards, the project root itself, its `.git`,
 * a parent directory, or an absolute path outside both the project and the temp directory.
 */
export function isCatastrophicTarget(target: string, projectRoot: string): boolean {
  const x = trimTrailing(posix.normalize(target.replace(/\\/g, "/") || "."), "/") || "/";
  if (["/", "/*", "~", "~/*", "*", ".", "./*", "$HOME", "${HOME}", "%USERPROFILE%"].includes(x)) return true;
  if (x.startsWith("~") || x.startsWith("$HOME") || x.startsWith("${HOME}") || x.startsWith("%USERPROFILE%"))
    return true;
  if (x === ".." || x.startsWith("../") || x.includes("/../")) return true;
  const g = CASE_INSENSITIVE_FS ? x.toLowerCase() : x;
  if (g === ".git" || g.startsWith(".git/") || g.endsWith("/.git")) return true;

  if (x.startsWith("/") || /^[a-zA-Z]:/.test(x)) {
    const abs = toPosixAbsolute(x).toLowerCase();
    const root = toPosixAbsolute(resolve(projectRoot).replace(/\\/g, "/")).toLowerCase();
    if (abs === root) return true;
    if (abs.startsWith(root + "/")) return false;
    if (TEMP_ROOTS.some((tmp) => abs.startsWith(toPosixAbsolute(tmp) + "/"))) return false;
    return true;
  }
  return false;
}

/** `C:/x` and git-bash `/c/x` compare equal. */
function toPosixAbsolute(p: string): string {
  const m = p.match(/^([a-zA-Z]):(\/.*)?$/);
  if (m) return `/${m[1].toLowerCase()}${m[2] ?? ""}`;
  return p;
}

/** A force push that can overwrite someone else's commits. `--force-with-lease` is the safe form. */
export function isForcePush(sub: string): boolean {
  const t = argv(sub);
  if (t[0] !== "git") return false;
  const pushAt = t.indexOf("push");
  if (pushAt === -1) return false;
  const rest = t.slice(pushAt + 1);
  if (rest.some((x) => x === "--force" || x === "--mirror" || x === "--delete" || x === "-d")) return true;
  // Short flags bundled with `f` (`-uf`). Letters-only plus a separate `f` check, because
  // `/^-[a-zA-Z]*f[a-zA-Z]*$/` backtracks quadratically on a long run of letters.
  if (rest.some((x) => /^-[a-zA-Z]+$/.test(x) && x.includes("f"))) return true;
  return rest.some((x) => !x.startsWith("-") && x.startsWith("+") && x.length > 1);
}

const JS_GLOBAL_FLAGS = new Set(["-g", "--global", "--location=global"]);
// For pip and uv these install outside the project; for npm `--prefix` is a project folder instead.
const PY_GLOBAL_FLAGS = new Set(["--user", "--system", "--root", "--target", "--prefix"]);
// Flags whose next word is a file, not a package: `pip install -r requirements.txt`, `-c constraints.txt`, `-e .`.
const FILE_VALUE_FLAGS = new Set(["-r", "--requirement", "-c", "--constraint", "-e", "--editable"]);
// npm, pnpm, yarn and bun flags whose next word names the project folder or workspace, not a package.
const JS_FOLDER_FLAGS = new Set(["--prefix", "-C", "--dir", "--cwd", "--filter", "-F"]);
const JS_ADD_VERBS: Record<string, readonly string[]> = {
  npm: ["install", "i", "in", "add"],
  pnpm: ["install", "i", "in", "add"],
  bun: ["install", "i", "in", "add"],
  yarn: ["add"],
};

/** The packages named after `at`: words that are not flags, a flag's file, or a local path. */
function namedPackages(t: string[], at: number, valueFlags: ReadonlySet<string> = FILE_VALUE_FLAGS): string[] {
  const names: string[] = [];
  for (let i = at; i < t.length; i++) {
    const word = t[i];
    if (valueFlags.has(word)) {
      i++;
      continue;
    }
    if (word.startsWith("-") || word === "." || /^(\.{1,2}[\\/]|[\\/~]|[A-Za-z]:[\\/]|file:)/.test(word)) continue;
    names.push(word);
  }
  return names;
}

/**
 * The packages a command adds to the project, or none: `npm install zod`, `pip install requests`, `cargo add
 * serde`. Restoring what the lockfile already lists (`npm install`, `npm ci`, `pip install -r`) adds nothing, and
 * a global install is the job of RULE-PKG-GLOBAL-INSTALL.
 */
export function addedDependencies(sub: string): string[] {
  for (const variant of argvVariants(sub)) {
    const t = variant[0] === "corepack" ? variant.slice(1) : variant;
    const js = jsAddedDependencies(t);
    if (js) {
      if (js.length) return js;
      continue;
    }
    if (t.some((w) => PY_GLOBAL_FLAGS.has(w))) continue;
    const [bin, verb, third] = t;
    let at = -1;
    if (["pip", "pip3"].includes(bin) && verb === "install") at = 2;
    else if (
      /^python(3(\.\d+)?)?$/.test(bin ?? "") &&
      verb === "-m" &&
      ["pip", "pip3"].includes(third) &&
      t[3] === "install"
    )
      at = 4;
    else if (bin === "uv" && verb === "pip" && third === "install") at = 3;
    else if (["uv", "poetry", "cargo"].includes(bin) && verb === "add") at = 2;
    else if (bin === "go" && verb === "get") at = 2;
    else if (bin === "composer" && verb === "require") at = 2;
    else if (bin === "dotnet" && verb === "add" && third === "package") at = 3;
    if (at === -1) continue;
    const names = namedPackages(t, at);
    if (names.length) return names;
  }
  return [];
}

/** For npm, pnpm, yarn and bun: the packages added, with the verb found after any leading flags; null for other tools. */
function jsAddedDependencies(t: string[]): string[] | null {
  const verbs = JS_ADD_VERBS[t[0] ?? ""];
  if (!verbs) return null;
  if (t.some((w) => JS_GLOBAL_FLAGS.has(w))) return [];
  for (let i = 1; i < t.length; i++) {
    if (JS_FOLDER_FLAGS.has(t[i])) i++;
    else if (!t[i].startsWith("-"))
      return verbs.includes(t[i]) ? namedPackages(t, i + 1, new Set([...FILE_VALUE_FLAGS, ...JS_FOLDER_FLAGS])) : [];
  }
  return [];
}

export function gitSubcommand(sub: string): { verb: string; args: string[] } | null {
  const t = argv(sub);
  if (t[0] !== "git") return null;
  let i = 1;
  while (i < t.length && t[i].startsWith("-")) {
    if (t[i] === "-C" || t[i] === "-c") i += 2;
    else i++;
  }
  if (i >= t.length) return null;
  return { verb: t[i], args: t.slice(i + 1) };
}

/**
 * Whether the command points git at another hooks folder, which skips the project's hooks as `--no-verify` does:
 * `git config [scope] core.hooksPath <dir>`, `--unset` or `set`, or `git -c core.hooksPath=<dir> ...`.
 * Reading the setting stays allowed.
 */
export function setsHooksPath(sub: string): boolean {
  const t = argv(sub);
  if (t[0] !== "git") return false;
  for (let i = 1; i < t.length && t[i].startsWith("-"); i++) {
    const opt = t[i].toLowerCase();
    const value =
      opt === "-c" || opt === "--config-env"
        ? (t[i + 1] ?? "").toLowerCase()
        : opt.replace(/^(?:-c|--config-env=)/, "");
    if (value.startsWith("core.hookspath=")) return true;
    if (opt === "-c" || opt === "--config-env") i++;
  }
  const g = gitSubcommand(sub);
  if (!g || g.verb !== "config") return false;
  const args = g.args.map((a) => a.toLowerCase());
  const key = args.indexOf("core.hookspath");
  if (key === -1) return false;
  if (args[0] === "set" || args[0] === "unset") return true;
  if (args.some((a) => /^--(?:unset|unset-all|replace-all|add|edit)$/.test(a))) return true;
  if (args[0] === "get" || args.some((a) => a.startsWith("--get"))) return false;
  return key < args.length - 1;
}

// ---------------------------------------------------------------------------
// Stopping the AgentDock daemon

/** Text that names the daemon or its lock file. */
const DAEMON_MARK = /daemon-run|ctrlplane|daemon\.lock/i;
const NODE_NAME = /^\^?node(?:js)?(?:\.exe)?\*?\$?$/i;
const NODE_IN_GET_PROCESS = /\b(?:get-process|gps)\b[^|;]*\bnode(?:js)?\b/i;

interface KillStage {
  /** Process names or patterns the stage targets. */
  names: string[];
  /** Literal process IDs it targets. */
  pids: number[];
  /** Kills whatever an earlier pipeline stage hands it (`xargs kill`, a bare `Stop-Process`). */
  piped: boolean;
}

function valueAfter(words: string[], flag: RegExp): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) if (flag.test(words[i]) && words[i + 1] !== undefined) out.push(words[++i]);
  return out;
}

const PKILL_VALUE_OPTS = new Set(["-g", "-G", "-P", "-s", "-t", "-u", "-U", "-F", "--signal", "--pidfile"]);

/** What a process-killing command targets; null when the words are not one. */
function killStage(words: string[]): KillStage | null {
  let w = words;
  if (normalizeProgram(w[0] ?? "") === "xargs") {
    const at = w.findIndex((x, i) => i > 0 && !x.startsWith("-"));
    if (at === -1) return null;
    const inner = killStage(w.slice(at));
    return inner && { ...inner, piped: true };
  }
  const prog = normalizeProgram(w[0] ?? "");
  w = w.slice(1);
  const numbers = (xs: string[]) => xs.filter((x) => /^\d+$/.test(x)).map(Number);
  switch (prog) {
    case "kill": {
      // Signal 0 and the signal list only probe; they stop nothing.
      if (w.some((x) => x === "-0" || x === "-l" || x === "-L") || /(?:^|\s)-s\s+0\b/.test(w.join(" "))) return null;
      const name = valueAfter(w, /^-(?:name|processname)$/i);
      if (name.length) return { names: name, pids: [], piped: false };
      return { names: [], pids: numbers(w), piped: w.every((x) => x.startsWith("-")) };
    }
    case "pkill":
    case "killall": {
      const names: string[] = [];
      for (let i = 0; i < w.length; i++) {
        if (PKILL_VALUE_OPTS.has(w[i])) i++;
        else if (!w[i].startsWith("-")) names.push(w[i]);
      }
      return { names, pids: [], piped: false };
    }
    case "taskkill":
      return {
        names: [
          ...valueAfter(w, /^[/-]im$/i),
          // A filter is one word like "IMAGENAME eq node.exe"; its name is the last part.
          ...valueAfter(w, /^[/-]fi$/i).map((f) => f.trim().split(/\s+/).pop() ?? ""),
        ],
        pids: numbers(valueAfter(w, /^[/-]pid$/i)),
        piped: false,
      };
    case "stop-process":
    case "spps": {
      const names = valueAfter(w, /^-(?:name|processname|n)$/i);
      const pids = numbers([...valueAfter(w, /^-id$/i), ...w.filter((x, i) => i === 0 && /^\d+$/.test(x))]);
      return { names, pids, piped: names.length === 0 && pids.length === 0 };
    }
    default:
      return null;
  }
}

/**
 * Whether the command stops the AgentDock daemon: `"daemon"` when it targets the daemon itself (by its
 * `daemon-run` command line, its lock file or its PID), `"every-node"` when it kills every Node process and so
 * the daemon too, null otherwise. `daemonPid` is read only when a literal PID needs checking.
 */
export function stopsDaemon(
  subCommands: string[],
  daemonPid: () => number | undefined,
): "daemon" | "every-node" | null {
  const whole = subCommands.join(" ; ");
  let everyNode = false;
  for (const sub of subCommands) {
    for (const words of argvVariants(sub)) {
      const stage = killStage(words);
      if (!stage) continue;
      if (DAEMON_MARK.test(sub) || (stage.piped && DAEMON_MARK.test(whole))) return "daemon";
      if (stage.pids.length && stage.pids.includes(daemonPid() ?? -1)) return "daemon";
      const names = stage.names;
      if (names.some((n) => NODE_NAME.test(n)) || (stage.piped && NODE_IN_GET_PROCESS.test(whole))) everyNode = true;
    }
  }
  return everyNode ? "every-node" : null;
}

export function isHardReset(sub: string): boolean {
  const g = gitSubcommand(sub);
  return !!g && g.verb === "reset" && g.args.includes("--hard");
}

/** `git checkout -f` / `git switch --discard-changes` throw away uncommitted work like `reset --hard`. */
export function isForceCheckout(sub: string): boolean {
  const g = gitSubcommand(sub);
  if (!g || (g.verb !== "checkout" && g.verb !== "switch")) return false;
  const dashDash = g.args.indexOf("--");
  const opts = dashDash === -1 ? g.args : g.args.slice(0, dashDash);
  return opts.some((a) => a === "--force" || a === "--discard-changes" || (/^-[a-zA-Z]+$/.test(a) && a.includes("f")));
}

export function isForceClean(sub: string): boolean {
  const g = gitSubcommand(sub);
  if (!g || g.verb !== "clean") return false;
  const flags = g.args.filter((a) => a.startsWith("-")).join("");
  return flags.includes("f") && (flags.includes("d") || flags.includes("x") || flags.includes("X"));
}

export function isDiskWipe(sub: string): boolean {
  // After `dd`, the text up to `of=` is either empty or starts with a non-space. Same matches as
  // `dd\s+.*\bof=`, but the space run can only be split one way, so a long run of spaces stays linear.
  return /^\s*(?:sudo\s+)?(?:mkfs(?:\.\w+)?|format\s+[a-z]:|diskpart|dd\s+(?:\S.*)?\bof=\/dev\/)/i.test(sub);
}

const READERS = new Set([
  "cat",
  "less",
  "more",
  "head",
  "tail",
  "type",
  "get-content",
  "gc",
  "bat",
  "nl",
  "strings",
  "base64",
  "xxd",
  "od",
  "grep",
  "rg",
  "awk",
  "sed",
  "cp",
  "scp",
  "rsync",
  "source",
  ".",
  "open",
  "tar",
  "zip",
  "7z",
  "gzip",
  "bzip2",
  "xz",
  "zstd",
  "jq",
  "yq",
  "sort",
  "uniq",
  "cut",
  "diff",
  "cmp",
  "tac",
  "rev",
  "paste",
  "select-string",
  "sls",
  "copy-item",
  "cpi",
  "copy",
]);

/** Names the sensitive-file check knows, used to test what a shell glob such as `.e*` could expand to. */
const SENSITIVE_SAMPLES = [
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "server.pem",
  "server.key",
  "cert.p12",
  "cert.pfx",
  ".npmrc",
  ".netrc",
  ".pgpass",
];

function hasGlob(s: string): boolean {
  return /[*?[]/.test(s);
}

/**
 * Anchored regex for a shell glob, with the shell's dotfile rule: a `*` or `?` at the start of a
 * path segment does not match a leading `.`.
 */
export function shellGlobRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    const segStart = i === 0 || glob[i - 1] === "/";
    if (c === "*") re += segStart ? "(?!\\.)[^/]*" : "[^/]*";
    else if (c === "?") re += segStart ? "[^/.]" : "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end === -1) re += "\\[";
      else {
        re += `[${glob
          .slice(i + 1, end)
          .replace(/^!/, "^")
          .replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

function globMayMatchSecret(arg: string): boolean {
  const p = arg.replace(/\\/g, "/");
  const slash = p.lastIndexOf("/");
  const dir = p.slice(0, slash + 1);
  const base = p.slice(slash + 1);
  if (!hasGlob(base) || hasGlob(dir) || !/[^*?[\]]/.test(base)) return false;
  const re = shellGlobRegExp(base);
  return SENSITIVE_SAMPLES.some((s) => re.test(s) && isSensitiveFile(dir + s));
}

/** A shell command that reads or copies a secrets file. */
export function readsSensitiveFile(sub: string): string | null {
  for (const parsed of commandVariants(sub)) {
    const redirectIn = parsed.redirects.find((r) => r.op === "<" && r.target);
    if (redirectIn && (isSensitiveFile(redirectIn.target) || globMayMatchSecret(redirectIn.target)))
      return redirectIn.target;

    const t = peelCommand(parsed.args).args;
    if (t.length === 0) continue;
    const bin = t[0];

    if (bin === "git") {
      const g = gitSubcommand(sub);
      if (g && (g.verb === "show" || g.verb === "cat-file")) {
        for (const a of g.args) {
          const colon = a.indexOf(":");
          if (colon > -1 && !a.startsWith("-") && isSensitiveFile(a.slice(colon + 1))) return a;
        }
      }
      continue;
    }
    if (bin === "dd") {
      const input = t.find((a) => a.startsWith("if="));
      if (input && isSensitiveFile(input.slice(3))) return input.slice(3);
      continue;
    }
    if (!READERS.has(bin)) continue;
    for (const arg of t.slice(1)) {
      if (arg.startsWith("-")) continue;
      if (isSensitiveFile(arg) || globMayMatchSecret(arg)) return arg;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Writes, deletes and moves

const ALWAYS_WRITES = new Set([
  "rm",
  "rmdir",
  "unlink",
  "mv",
  "cp",
  "ln",
  "link",
  "touch",
  "truncate",
  "tee",
  "chmod",
  "chown",
  "chgrp",
  "chattr",
  "shred",
  "install",
  "rsync",
  "set-content",
  "add-content",
  "out-file",
  "clear-content",
  "clc",
  "tee-object",
  "remove-item",
  "ri",
  "del",
  "erase",
  "rd",
  "move-item",
  "mi",
  "move",
  "copy-item",
  "cpi",
  "copy",
  "new-item",
  "ni",
  "rename-item",
  "rni",
  "ren",
  "rename",
  "xcopy",
  "robocopy",
  "mklink",
  "set-itemproperty",
]);

const GIT_WRITE_VERBS = new Set(["rm", "mv", "checkout", "restore", "clean"]);

/** Interpreter one-liners: the code string follows one of these flags. */
const INLINE_CODE_FLAGS: Record<string, string[]> = {
  node: ["-e", "--eval", "-p", "--print"],
  bun: ["-e", "--eval", "-p", "--print"],
  deno: ["eval"],
  python: ["-c"],
  python3: ["-c"],
  py: ["-c"],
  perl: ["-e", "-E"],
  ruby: ["-e"],
  php: ["-r"],
};

const INLINE_WRITE_API =
  /write|append|unlink|rmdir|rmtree|\brm\b|rmSync|remove|rename|copy|move|truncate|chmod|symlink|replace|outputFile|open\s*\([^)]*['"][wax+]/i;

function isWriteRedirect(op: string, target: string): boolean {
  if (!op.includes(">")) return false;
  if (op.endsWith(">&") && /^(?:\d+|-)$/.test(target)) return false; // 2>&1 duplicates a descriptor
  return true;
}

/**
 * Paths a shell command writes, deletes, moves or re-permissions (operands of write verbs and
 * redirect targets), or null when it does not write at all. An empty list means "writes, but
 * the target is not visible" (for example `rm` reading its operands from stdin).
 */
export function shellWriteTargets(sub: string): string[] | null {
  let writes = false;
  const targets = new Set<string>();
  const add = (xs: string[]) => {
    writes = true;
    for (const x of xs) if (x) targets.add(x);
  };

  for (const parsed of commandVariants(sub)) {
    for (const r of parsed.redirects) if (isWriteRedirect(r.op, r.target)) add([r.target]);

    const t = peelCommand(parsed.args).args;
    if (t.length === 0) continue;
    const bin = t[0];
    const operands = t.slice(1).filter((a) => !a.startsWith("-"));

    if (ALWAYS_WRITES.has(bin)) add(operands);
    else if (bin === "sed" && t.some((a) => /^-[^-]*i/.test(a) || /^--in-place(?:=|$)/.test(a))) add(operands);
    else if ((bin === "perl" || bin === "ruby") && t.some((a) => /^-[a-zA-Z]*i/.test(a))) add(operands);
    else if (bin === "dd") add(t.filter((a) => a.startsWith("of=")).map((a) => a.slice(3)));
    else if (bin === "find" && t.includes("-delete")) {
      const roots: string[] = [];
      for (let i = 1; i < t.length && !t[i].startsWith("-") && t[i] !== "(" && t[i] !== "!"; i++) roots.push(t[i]);
      add(roots.length > 0 ? roots : ["."]);
    } else if (bin === "git") {
      const g = gitSubcommand(sub);
      if (g && GIT_WRITE_VERBS.has(g.verb)) add(g.args.filter((a) => !a.startsWith("-")));
    } else if (INLINE_CODE_FLAGS[bin]) {
      const flags = INLINE_CODE_FLAGS[bin];
      const at = t.findIndex((a, i) => i > 0 && flags.includes(a));
      const code = at > -1 ? t[at + 1] : undefined;
      if (code && INLINE_WRITE_API.test(code)) {
        const literals = [...code.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => m[2]);
        if (literals.length > 0) add(literals);
      }
    }
  }
  return writes ? [...targets] : null;
}

/** Target of `cd X`, `pushd X`, `Set-Location X` (`~` when bare), or null when `sub` is not a cd. */
export function cdTarget(sub: string): string | null {
  const t = argv(sub);
  if (!["cd", "pushd", "chdir", "set-location", "sl"].includes(t[0] ?? "")) return null;
  const args = t.slice(1).filter((a) => !a.startsWith("-") && !/^\/d$/i.test(a));
  return args[0] ?? "~";
}

/** A standalone `NAME=value` / `export NAME=value`, so a later `$NAME/x` can be resolved. */
export function shellAssignment(sub: string): { name: string; value: string } | null {
  const t = tokenize(sub);
  const words = t[0] === "export" || t[0] === "local" || t[0] === "declare" ? t.slice(1) : t;
  if (words.length !== 1) return null;
  const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(words[0]);
  return m ? { name: m[1], value: m[2] } : null;
}

/** Where user-level supervisor config lives (`CTRLPLANE_HOME`, default `~/.ctrlplane`), forward slashes. */
export function ctrlplaneHome(): string {
  let dir: string;
  try {
    dir = userStateDir();
  } catch {
    // A relative CTRLPLANE_HOME is never read, so the default folder is the one left to protect.
    dir = userStateDir({});
  }
  return dir.replace(/\\/g, "/").replace(/\/+$/, "");
}

const VAR_REF =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)|\$([A-Za-z_][A-Za-z0-9_]*)|%([A-Za-z_][A-Za-z0-9_]*)%/gi;

/**
 * Turns a shell path word into the form rules compare: known variables expanded (`$CTRLPLANE_HOME`,
 * `$HOME`, `~`, `$PWD`, `$(pwd)` and variables assigned earlier in the same command), git-bash
 * `/c/x` read as `C:/x`, joined to the current `cd` directory, NTFS suffixes removed, and finally
 * project-relative when inside the project.
 */
export function resolveShellPath(
  word: string,
  projectRoot: string,
  cwd = "",
  vars: ReadonlyMap<string, string> = new Map(),
): string {
  const home = homedir().replace(/\\/g, "/");
  const here = (cwd ? (isAbsolute(cwd) ? cwd : join(projectRoot, cwd)) : projectRoot).replace(/\\/g, "/");
  let p = word
    .replace(/^(?:\$\(pwd\)|`pwd`)(?=[/\\]|$)/, here)
    .replace(VAR_REF, (m, a?: string, b?: string, c?: string, d?: string) => {
      const name = (a ?? b ?? c ?? d) as string;
      const upper = name.toUpperCase();
      if (upper === "CTRLPLANE_HOME") return ctrlplaneHome();
      if (upper === "HOME" || upper === "USERPROFILE") return home;
      if (upper === "PWD") return here;
      return vars.get(name) ?? m;
    })
    .replace(/\\/g, "/");
  if (p === "~" || p.startsWith("~/")) p = home + p.slice(1);
  if (process.platform === "win32") p = p.replace(/^\/([a-zA-Z])(?=\/|$)/, "$1:");
  const absolute = p.startsWith("/") || /^[a-zA-Z]:/.test(p);
  if (cwd && !absolute) p = posix.join(cwd.replace(/\\/g, "/"), p);
  p = normalizeFsPath(p);
  const rel = toProjectPath(p, projectRoot).replace(/\\/g, "/");
  return rel.startsWith("/") || /^[a-zA-Z]:/.test(rel) ? rel : posix.normalize(rel);
}

/** Absolute, forward-slash, lower-cased where the file system ignores case. */
export function comparablePath(p: string, projectRoot: string): string {
  const abs = (isAbsolute(p) || /^[a-zA-Z]:/.test(p) ? p : join(projectRoot, p)).replace(/\\/g, "/");
  const clean = trimTrailing(posix.normalize(abs), "/");
  return CASE_INSENSITIVE_FS ? clean.toLowerCase() : clean;
}

/** True when `p` is `dir` or inside it. */
export function isInside(p: string, dir: string, projectRoot: string): boolean {
  const a = comparablePath(p, projectRoot);
  const d = comparablePath(dir, projectRoot);
  return a === d || a.startsWith(`${d}/`);
}

export interface ShellPathPolicy {
  /** Resolved path (project-relative or absolute) → protected? */
  isProtected: (path: string) => boolean;
  /** Concrete protected paths, so a glob target like `.claude/*.json` can be tested against them. */
  samples: string[];
}

/**
 * The first sub-command that writes, deletes or moves a protected path, or that writes anything
 * after a `cd` into one; null when there is none. Targets are resolved by {@link resolveShellPath}.
 */
export function shellTouchesProtected(
  subCommands: string[],
  projectRoot: string,
  policy: ShellPathPolicy,
): string | null {
  let cwd = "";
  const vars = new Map<string, string>();
  const samples = policy.samples.map((s) => resolveShellPath(s, projectRoot));
  for (const sub of subCommands) {
    const assign = shellAssignment(sub);
    if (assign) {
      vars.set(assign.name, assign.value);
      continue;
    }
    const cd = cdTarget(sub);
    if (cd !== null) {
      cwd = resolveShellPath(cd, projectRoot, cwd, vars);
      if (cwd === ".") cwd = "";
      continue;
    }
    const targets = shellWriteTargets(sub);
    if (targets === null) continue;
    if (cwd && (policy.isProtected(cwd) || globMayReach(cwd, samples))) return sub;
    for (const word of targets) {
      if (isDynamicWord(word) && !/^\$\{?[A-Za-z_]|^\$env:|^\$\(pwd\)|^`pwd`/i.test(word)) continue;
      for (const expanded of expandBraces(word)) {
        const p = resolveShellPath(expanded, projectRoot, cwd, vars);
        if (policy.isProtected(p) || globMayReach(p, samples)) return sub;
      }
    }
  }
  return null;
}

/**
 * The words bash brace expansion makes of `word`; a `{a..z}` range or more than 64 results becomes
 * a `*`, which over-matches rather than lets a protected path through.
 */
export function expandBraces(word: string): string[] {
  const open = word.indexOf("{");
  if (open === -1) return [word];
  let depth = 0;
  let close = -1;
  const commas: number[] = [];
  for (let i = open; i < word.length && close === -1; i++) {
    if (word[i] === "{") depth++;
    else if (word[i] === "}" && --depth === 0) close = i;
    else if (word[i] === "," && depth === 1) commas.push(i);
  }
  if (close === -1) return [word];
  const head = word.slice(0, open);
  const body = word.slice(open + 1, close);
  const tails = expandBraces(word.slice(close + 1));
  if (commas.length === 0 && !body.includes("..")) return tails.map((t) => `${head}{${body}}${t}`);
  const bounds = [open, ...commas, close];
  const parts =
    commas.length === 0 ? ["*"] : bounds.slice(1).flatMap((end, i) => expandBraces(word.slice(bounds[i] + 1, end)));
  const out = parts.flatMap((part) => tails.map((t) => head + part + t));
  return out.length > 64 ? [`${head}*${word.slice(close + 1)}`] : out;
}

/**
 * True when a glob path could expand to a protected sample or to anything inside one, compared
 * segment by segment, because the shell expands `.ctrl?lane/x` to `.ctrlplane/x` before it runs.
 */
function globMayReach(path: string, samples: string[]): boolean {
  if (!hasGlob(path)) return false;
  const segs = path.split("/").map((seg) => shellGlobRegExp(seg));
  return samples.some((sample) => {
    const want = sample.split("/");
    // A relative sample is protected at any depth, as the literal check's unanchored globs are (`sub/.ctrl*`).
    const lastStart = /^(?:\/|[a-zA-Z]:)/.test(sample) ? 0 : segs.length - want.length;
    for (let k = 0; k <= lastStart; k++) if (want.every((seg, i) => segs[k + i].test(seg))) return true;
    return false;
  });
}

/**
 * The directory each sub-command runs in after the `cd`s before it, as the shell word
 * (`..`, `src`, `/`, `~`), relative ones joined; "" means the starting directory.
 */
export function cwdPerSubCommand(subCommands: string[]): string[] {
  let cwd = "";
  return subCommands.map((sub) => {
    const here = cwd;
    const cd = cdTarget(sub);
    if (cd !== null) {
      const t = cd.replace(/\\/g, "/");
      cwd = /^(?:\/|[a-zA-Z]:|~|\$|%)/.test(t) ? t : posix.join(cwd || ".", t);
      if (cwd === ".") cwd = "";
    }
    return here;
  });
}

// ---------------------------------------------------------------------------
// Decoded text run as code

const CODE_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "mksh", "fish"]);
const INTERPRETERS = /^(?:node|nodejs|deno|bun|perl|ruby|php|pwsh|powershell|python[\d.]*)$/;
const CHAR_ESCAPE = /\\(?:x[0-9a-fA-F]|u[0-9a-fA-F]|[0-7])/;
const CHAR_RANGE = /[a-zA-Z0-9]-[a-zA-Z0-9]|\[:\w+:\]/;

/** A pipeline stage that turns encoded or scrambled text back into readable text. */
function isDecoder(stage: string): boolean {
  return argvVariants(stage).some(([prog = "", ...rest]) => {
    switch (prog) {
      case "base64":
      case "base32":
      case "basenc":
      case "gbase64":
        return rest.some((a) => a === "--decode" || /^-[a-zA-Z]*[dD][a-zA-Z]*$/.test(a));
      case "xxd":
        return rest.some((a) => /^-(?:r|revert|rp|pr)$/.test(a));
      case "openssl":
        return rest.some((a) => a === "-d" || a === "-decrypt");
      case "uudecode":
      case "rev":
        return true;
      case "tr": {
        const sets = rest.filter((a) => !a.startsWith("-"));
        return sets.length >= 2 && CHAR_RANGE.test(sets[0]) && CHAR_RANGE.test(sets[1]);
      }
      case "printf":
      case "echo":
        return rest.some((a) => CHAR_ESCAPE.test(a));
      default:
        return false;
    }
  });
}

/** Whether a word's `$(...)`, backtick or `<(...)` output comes from a decoder. */
function holdsDecodedOutput(word: string): boolean {
  return substitutionBodies(word).some((body) => splitShellSegments(body).some((s) => isDecoder(s.text)));
}

/**
 * The words a shell, interpreter or `eval` runs as code (script, `-c`/`-e` text, here-string), and
 * whether it reads its code from stdin instead; null for any other program.
 */
function codeInput(parsed: ParsedCommand): { words: string[]; stdin: boolean } | null {
  const { args } = peelCommand(parsed.args);
  const prog = args[0] ?? "";
  if (prog === "eval" || prog === "source" || prog === ".") return { words: args.slice(1), stdin: false };
  const shell = CODE_SHELLS.has(prog);
  if (!shell && !INTERPRETERS.test(prog)) return null;
  const words = parsed.redirects.filter((r) => r.op === "<<<" || r.op === "<").map((r) => r.target);
  const codeFlag = shell ? /^-[a-zA-Z]*c[a-zA-Z]*$/ : /^(?:-[a-zA-Z]{0,2}[ecpm]|--?(?:eval|print|command))$/i;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "-") break;
    if (codeFlag.test(a)) return { words: [...words, ...args.slice(i + 1, i + 2)], stdin: false };
    if (shell && /^[-+]o$/i.test(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return { words: [...words, a], stdin: false };
  }
  return { words, stdin: words.length === 0 };
}

/**
 * The simple command that runs decoded or unscrambled text as code (`echo … | base64 -d | sh`,
 * `eval "$(… | xxd -r -p)"`, `$(… | rev)`), or null. Plain `echo … | sh` and `cat x | bash` are not
 * decoding, so they are left to the rules that read the literal text.
 */
export function runsDecodedText(command: string): string | null {
  for (const seg of splitShellSegments(command)) {
    for (const parsed of commandVariants(seg.text)) {
      const peeled = peelCommand(parsed.args).args;
      const first = parsed.args[parsed.args.length - peeled.length] ?? "";
      if (isDynamicWord(first) && holdsDecodedOutput(first)) return seg.text;
      const code = codeInput(parsed);
      if (!code) continue;
      if (code.stdin && seg.pipedFrom.some(isDecoder)) return seg.text;
      if (code.words.some(holdsDecodedOutput)) return seg.text;
    }
  }
  return null;
}

function substitutionMayReach(
  word: string,
  file: string,
  projectRoot: string,
  cwd: string,
  vars: Map<string, string>,
): boolean {
  const folder = posix.dirname(file.split("\\").join("/"));
  for (const body of substitutionBodies(word)) {
    for (const parsed of commandVariants(body)) {
      for (const w of parsed.args) {
        if (substitutionMayReach(w, file, projectRoot, cwd, vars)) return true;
        const p = resolveShellPath(w, projectRoot, cwd, vars);
        if (
          !isInside(p, projectRoot, projectRoot) ||
          isInside(file, p, projectRoot) ||
          isInside(p, folder, projectRoot)
        )
          return true;
      }
    }
  }
  return false;
}

const RECURSIVE_BINS = new Set(["rg", "ag", "tar", "zip", "7z", "rsync", "find", "du", "fd"]);
// These change or remove files under a folder without printing what is in them, so `-r` on an ancestor is not a read.
const NON_READING_BINS = new Set(["rm", "rmdir", "chmod", "chown", "chgrp", "touch", "mkdir"]);

/** `p` is `file`, or a sibling that starts with its name, like the `credentials.json.<pid>.tmp` a crash can leave. */
export function isFileOrItsTemp(p: string, file: string, projectRoot: string): boolean {
  return (
    isInside(p, file, projectRoot) || comparablePath(p, projectRoot).startsWith(`${comparablePath(file, projectRoot)}.`)
  );
}

/**
 * The first sub-command that reads, copies or searches `file`: it names the file (or a glob that may reach it),
 * embeds its path in a script (`python -c "open('…')"`), or reads a folder that holds it recursively. Paths are
 * resolved as {@link resolveShellPath} does, after the `cd`s and assignments before them. A recursive reader whose
 * argument is a `$(...)` or backtick substitution is treated as reaching the file when a word inside it points
 * outside the project, at the file's folder, or above it: the shell's answer cannot be known here.
 */
export function shellReachesFile(subCommands: string[], projectRoot: string, file: string): string | null {
  const target = comparablePath(file, projectRoot);
  const sample = resolveShellPath(file, projectRoot);
  // A glob such as `*.tmp` can reach the temp file a crash left beside the file without matching the file itself.
  const samples = [sample, `${sample}.0.tmp`];
  let cwd = "";
  const vars = new Map<string, string>();
  for (const sub of subCommands) {
    const flat = sub.split("\\").join("/");
    if ((CASE_INSENSITIVE_FS ? flat.toLowerCase() : flat).includes(target)) return sub;
    const assign = shellAssignment(sub);
    if (assign) {
      vars.set(assign.name, assign.value);
      continue;
    }
    const cd = cdTarget(sub);
    if (cd !== null) {
      cwd = resolveShellPath(cd, projectRoot, cwd, vars);
      if (cwd === ".") cwd = "";
      continue;
    }
    for (const parsed of commandVariants(sub)) {
      const args = peelCommand(parsed.args).args;
      if (args.length === 0) continue;
      const recursive =
        !NON_READING_BINS.has(args[0]) &&
        (RECURSIVE_BINS.has(args[0]) || args.some((a) => /^-[a-zA-Z]*[rRa][a-zA-Z]*$/.test(a) || a === "--recursive"));
      const words = [...args.slice(1), ...parsed.redirects.map((r) => r.target).filter((t): t is string => !!t)];
      for (const word of words) {
        for (const expanded of expandBraces(word)) {
          const p = resolveShellPath(expanded, projectRoot, cwd, vars);
          if (isFileOrItsTemp(p, file, projectRoot) || globMayReach(p, samples)) return sub;
          if (recursive && isInside(file, p, projectRoot)) return sub;
        }
        if (recursive && substitutionMayReach(word, file, projectRoot, cwd, vars)) return sub;
      }
    }
  }
  return null;
}
