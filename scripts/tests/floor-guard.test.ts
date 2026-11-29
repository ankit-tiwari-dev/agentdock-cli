import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exceptionRowProblem,
  findFloorViolations,
  ignoreMatcher,
  main,
  readExceptions,
  signOff,
} from "../floor-guard.ts";

const GUARD = join(import.meta.dirname, "..", "floor-guard.ts");

function fileDiff(file: string, added: string[], removed: string[] = []): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1 +1 @@",
    ...removed.map((l) => "-" + l),
    ...added.map((l) => "+" + l),
  ].join("\n");
}

function rules(diff: string): string[] {
  return findFloorViolations(diff).map((f) => f.rule);
}

test("flags a new suppression comment in code", () => {
  assert.deepEqual(rules(fileDiff("packages/core/src/a.ts", ["// @ts-ignore", "x(); // eslint-disable-line"])), [
    "silenced-checker",
    "silenced-checker",
  ]);
});

test("flags stubs, empty catches and TODOs in code", () => {
  const diff = fileDiff("packages/core/src/a.ts", [
    'throw new Error("not implemented");',
    "try { x(); } catch {}",
    "// TODO later",
  ]);
  assert.deepEqual(rules(diff), ["unfinished-work", "unfinished-work", "unfinished-work"]);
});

test("flags skipped, todo and only tests in test files, in every node:test form", () => {
  const diff = fileDiff("packages/core/tests/a.test.ts", [
    'test.skip("x", () => {});',
    'test("x", { skip: true }, () => {});',
    'test("x", { todo: "later" }, () => {});',
    'describe.only("x", () => {});',
    "t.skip();",
  ]);
  assert.deepEqual(rules(diff), Array(5).fill("test-made-easier"));
});

test("does not flag a skip-looking word outside test files, or patterns in docs", () => {
  assert.deepEqual(rules(fileDiff("packages/core/src/a.ts", ["const opts = { skip: true };"])), []);
  assert.deepEqual(rules(fileDiff("README.md", ["Never add @ts-ignore or test.skip(), TODO"])), []);
});

test("flags an assertion removed from a test that stays, and a deleted test file", () => {
  const removedAssert = fileDiff("packages/core/tests/a.test.ts", [], ["  assert.equal(x, 1);"]);
  const deleted = [
    "diff --git a/packages/core/tests/b.test.ts b/packages/core/tests/b.test.ts",
    "--- a/packages/core/tests/b.test.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-assert.ok(true);",
  ].join("\n");
  assert.deepEqual(rules(removedAssert), ["assertion-removed"]);
  assert.deepEqual(rules(deleted), ["test-deleted"]);
});

test("a rewritten assertion is not a removed one; a net loss of assertions in a test file is", () => {
  const rewritten = fileDiff(
    "packages/core/tests/a.test.ts",
    ["  assert.equal(r.exitCode, 0);"],
    ['  assert.ok(typeof r === "string");'],
  );
  const lost = fileDiff(
    "packages/core/tests/a.test.ts",
    ["  assert.ok(x);"],
    ["  assert.ok(x);", "  assert.equal(y, 2);"],
  );
  assert.deepEqual(rules(rewritten), []);
  assert.deepEqual(rules(lost), ["assertion-removed"]);
});

test("treats a +++ line inside a hunk as content, not a header", () => {
  assert.deepEqual(rules(fileDiff("packages/core/src/a.ts", ["++i; // @ts-ignore"])), ["silenced-checker"]);
});

test("flags a loosened minimum and a raised maximum in CONSTRAINTS.md, and stays quiet when tightened", () => {
  const loosened = fileDiff(
    "CONSTRAINTS.md",
    ["| Coverage | Changed lines >= 70% covered | x | task end |"],
    ["| Coverage | Changed lines >= 80% covered | x | task end |"],
  );
  const raised = fileDiff(
    "CONSTRAINTS.md",
    ["| Hook latency | p95 at most 900 ms | x | CI |"],
    ["| Hook latency | p95 at most 600 ms | x | CI |"],
  );
  const tightened = fileDiff(
    "CONSTRAINTS.md",
    ["| Coverage | Changed lines >= 90% covered | x | task end |"],
    ["| Coverage | Changed lines >= 80% covered | x | task end |"],
  );
  assert.deepEqual(rules(loosened), ["threshold-loosened"]);
  assert.deepEqual(rules(raised), ["threshold-loosened"]);
  assert.deepEqual(rules(tightened), []);
});

test("regression: rewriting an explanation bullet is not a removed rule, but a floor rule turned bold still is", () => {
  // The "Pages, measured and held." paragraph was reported as a removed rule after its first colon moved.
  const explanation = fileDiff(
    "CONSTRAINTS.md",
    ["- **Pages, measured and held.** On 2026-11-22 the worst page measured CLS 0.094: tightened."],
    ["- **Pages, measured and held.** On 2026-11-21 (Windows) the worst page measured CLS 0.182: held."],
  );
  assert.deepEqual(rules(explanation), []);
  const boldedRule = fileDiff(
    "CONSTRAINTS.md",
    ["- **No new suppression comments**"],
    ["- No new suppression comments: x"],
  );
  assert.deepEqual(rules(boldedRule), ["rule-removed"]);
});

test("flags a removed rule and a new exception, but not a removed exception", () => {
  assert.deepEqual(rules(fileDiff("CONSTRAINTS.md", [], ["- No secrets in source: gitleaks"])), ["rule-removed"]);
  assert.deepEqual(rules(fileDiff("CONSTRAINTS.md", ["| W9 | arch | x | y | @dev | 2027-01-01 |"])), ["new-exception"]);
  assert.deepEqual(rules(fileDiff("CONSTRAINTS.md", [], ["| W9 | arch | x | y | @dev | 2027-01-01 |"])), []);
});

test("flags a violation added to the dependency-cruiser baseline", () => {
  const diff = fileDiff(".dependency-cruiser-known-violations.json", ['    "from": "packages/core/src/a.ts",']);
  assert.deepEqual(rules(diff), ["baseline-grown"]);
});

test("flags a path added to .constraintsignore, but not a comment", () => {
  assert.deepEqual(rules(fileDiff(".constraintsignore", ["# why", "packages/core/src/**"])), ["ignore-grown"]);
});

test("the change that first adds CONSTRAINTS.md may bring its exceptions and baseline", () => {
  const constraints = [
    "diff --git a/CONSTRAINTS.md b/CONSTRAINTS.md",
    "--- /dev/null",
    "+++ b/CONSTRAINTS.md",
    "@@ -0,0 +1 @@",
    "+| W1 | arch | x | y | @dev | 2027-01-01 |",
  ].join("\n");
  const baseline = fileDiff(".dependency-cruiser-known-violations.json", ['    "from": "packages/core/src/a.ts",']);
  assert.deepEqual(rules(constraints + "\n" + baseline), []);
});

test("flags an exception whose expiry was pushed out", () => {
  const diff = fileDiff(
    "CONSTRAINTS.md",
    ["| W1 | arch | x | y | @dev | 2027-06-01 |"],
    ["| W1 | arch | x | y | @dev | 2027-01-01 |"],
  );
  assert.deepEqual(rules(diff), ["exception-changed"]);
});

test("readExceptions honours an unexpired row naming a floor rule and its paths, and nothing else", () => {
  const md = [
    "| ID  | Rule              | Path                                   | Reason | Owner | Expires    |",
    "| E1  | assertion-removed | `backend/tests/a.test.ts`, `x/**`      | gone   | @dev  | 2027-01-01 |",
    "| E2  | assertion-removed | `old.test.ts`                          | gone   | @dev  | 2026-01-01 |",
    "| W1  | Architecture: layer-daemon | `a.ts`                        | x      | @dev  | 2027-01-01 |",
  ].join("\n");
  const exceptions = readExceptions(md, new Date("2026-11-22T00:00:00Z"));
  assert.deepEqual(
    exceptions.map((e) => e.id),
    ["E1"],
  );
  assert.equal(exceptions[0].matches("backend/tests/a.test.ts"), true);
  assert.equal(exceptions[0].matches("x/y/z.test.ts"), true);
  assert.equal(exceptions[0].matches("backend/tests/b.test.ts"), false);
});

test("ignoreMatcher exempts the listed globs only", () => {
  const ignored = ignoreMatcher(["# comment", "scripts/floor-guard.ts", "scripts/tests/**"]);
  assert.equal(ignored("scripts/floor-guard.ts"), true);
  assert.equal(ignored("scripts/tests/a/b.test.ts"), true);
  assert.equal(ignored("scripts/hygiene.ts"), false);
});

test("main returns 0 clean, 1 on a violation and 2 without a merge base, in process", () => {
  const dir = mkdtempSync(join(tmpdir(), "floor-guard-main-"));
  const cwd = process.cwd();
  try {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.invalid");
    git(dir, "config", "user.name", "test");
    git(dir, "config", "core.autocrlf", "false");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    process.chdir(dir);
    assert.equal(main(["--base", "main"]), 0);
    writeFileSync(join(dir, "a.ts"), "export const a = 1; // eslint-disable-line\n");
    writeFileSync(join(dir, "CONSTRAINTS.md"), "- Removed rule: x\n");
    git(dir, "add", "CONSTRAINTS.md");
    git(dir, "commit", "-q", "-m", "add constraints");
    writeFileSync(join(dir, "CONSTRAINTS.md"), "\n");
    assert.equal(main(["--base", "main"]), 1);
    assert.equal(main(["--base", "no-such-ref"]), 2);
    assert.equal(main(["--base"]), 2);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function runGuard(cwd: string, ...args: string[]): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [GUARD, ...args], { cwd, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
}

test("the command exits 0 clean, 1 on a violation in an untracked file, and 2 without a merge base", () => {
  const dir = mkdtempSync(join(tmpdir(), "floor-guard-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.invalid");
    git(dir, "config", "user.name", "test");
    git(dir, "config", "core.autocrlf", "false");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");

    writeFileSync(join(dir, "src", "b.ts"), "export const b = 2;\n");
    assert.equal(runGuard(dir, "--base", "main").status, 0);

    writeFileSync(join(dir, "src", "c.ts"), "// @ts-nocheck\nexport const c = 3;\n");
    const flagged = runGuard(dir, "--base", "main");
    assert.equal(flagged.status, 1);
    assert.match(flagged.out, /silenced-checker\] src\/c\.ts/);

    writeFileSync(join(dir, ".constraintsignore"), "src/c.ts\n");
    const ignoring = runGuard(dir, "--base", "main");
    assert.equal(ignoring.status, 1);
    assert.match(ignoring.out, /ignore-grown\] \.constraintsignore/);
    assert.doesNotMatch(ignoring.out, /silenced-checker/);
    unlinkSync(join(dir, ".constraintsignore"));

    assert.equal(runGuard(dir, "--base", "no-such-ref").status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const TODAY = new Date("2026-12-01T00:00:00Z");
const ROW =
  "| E9  | test-deleted | `packages/x/tests/old.test.ts` | The feature these tests covered is removed (issue #1). | @dev | 2027-02-28 |";

test("exceptionRowProblem accepts a complete row and names what an incomplete one lacks", () => {
  assert.equal(exceptionRowProblem(ROW, TODAY), null);
  const cases: [string, RegExp][] = [
    ["| E9 | test-deleted | `a.ts` | Removed with its feature (issue #1). | @dev |", /six cells/],
    ["| E9 | test-deleted | a.ts | Removed with its feature (issue #1). | @dev | 2027-02-28 |", /backticked path/],
    ["| E9 | test-deleted | `a.ts` | gone | @dev | 2027-02-28 |", /reason/],
    ["| E9 | test-deleted | `a.ts` | Removed with its feature (issue #1). | dev | 2027-02-28 |", /owner/],
    ["| E9 | test-deleted | `a.ts` | Removed with its feature (issue #1). | @dev | 2026-11-30 |", /in the future/],
    ["| E9 | test-deleted | `a.ts` | Removed with its feature (issue #1). | @dev | 2028-06-01 |", /within a year/],
    ["| E9 | test-deleted | `a.ts` | Removed with its feature (issue #1). | @dev | soon |", /expiry/],
  ];
  for (const [row, problem] of cases) assert.match(exceptionRowProblem(row, TODAY) ?? "", problem, row);
});

test("regression: the label signs off only complete new exception rows; every other floor finding still fails", () => {
  const findings = findFloorViolations(
    [
      fileDiff("CONSTRAINTS.md", [ROW, "| E8 | test-deleted | `b.ts` | x | @dev | 2027-02-28 |"]),
      fileDiff("packages/core/tests/a.test.ts", ["test.skip('x', () => {});"], ["assert.equal(1, 1);"]),
    ].join("\n"),
  );
  assert.deepEqual(findings.map((f) => f.rule).sort(), [
    "assertion-removed",
    "new-exception",
    "new-exception",
    "test-made-easier",
  ]);

  const without = signOff(findings, false, TODAY);
  assert.equal(without.kept.length, 4, "without the label nothing is signed off");
  assert.deepEqual(without.signedOff, []);

  const withLabel = signOff(findings, true, TODAY);
  assert.deepEqual(withLabel.signedOff, ["E9"]);
  assert.deepEqual(withLabel.kept.map((f) => f.rule).sort(), [
    "assertion-removed",
    "new-exception",
    "test-made-easier",
  ]);
  assert.match(withLabel.kept.find((f) => f.rule === "new-exception")?.text ?? "", /cannot be signed off: .*reason/);
});

test("main signs off a complete new exception only when CONSTRAINTS_EXCEPTION_APPROVED=1", () => {
  const dir = mkdtempSync(join(tmpdir(), "floor-signoff-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.invalid");
    git("config", "user.name", "t");
    git("config", "core.autocrlf", "false");
    const table = (rows: string[]) =>
      [
        "# Constraints",
        "",
        "## Exceptions",
        "",
        "| ID | Rule | Path | Reason | Owner | Expires |",
        "| --- | --- | --- | --- | --- | --- |",
        ...rows,
        "",
      ].join("\n");
    writeFileSync(join(dir, "CONSTRAINTS.md"), table([]));
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const future = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);
    writeFileSync(
      join(dir, "CONSTRAINTS.md"),
      table([`| E1 | test-deleted | \`a.test.ts\` | The feature these tests covered is removed. | @dev | ${future} |`]),
    );
    const run = (env: Record<string, string>) =>
      spawnSync(process.execPath, [GUARD, "--base", "main"], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, ...env },
      });
    const plain = run({ CONSTRAINTS_EXCEPTION_APPROVED: "" });
    assert.equal(plain.status, 1, plain.stdout + plain.stderr);
    assert.match(plain.stderr, /\[new-exception\]/);
    const approved = run({ CONSTRAINTS_EXCEPTION_APPROVED: "1" });
    assert.equal(approved.status, 0, approved.stdout + approved.stderr);
    assert.match(approved.stdout, /E1 signed off by the exception-approved label/);
    assert.equal(run({ CONSTRAINTS_EXCEPTION_APPROVED: "true" }).status, 1, "only the exact value 1 counts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: a decision, issue or pitfall reference in a rule row is an ID, not a threshold", () => {
  const row = (rule: string) => `| Architecture | ${rule} | \`npm run check:arch\` | CI | from 2026-12-05 |`;
  const retargeted = fileDiff(
    "CONSTRAINTS.md",
    [row("the backend imports no npm package (D-15, I-46, P-3, #37); no import cycle")],
    [row("the backend's only npm import is the SDK (D-10, I-12, P-1, #30); no import cycle")],
  );
  assert.deepEqual(rules(retargeted), []);
  const loosened = fileDiff(
    "CONSTRAINTS.md",
    [row("coverage >= 70% of changed lines (D-15)")],
    [row("coverage >= 80% of changed lines (D-10)")],
  );
  assert.deepEqual(rules(loosened), ["threshold-loosened"], "a real number in the same row is still compared");
});
