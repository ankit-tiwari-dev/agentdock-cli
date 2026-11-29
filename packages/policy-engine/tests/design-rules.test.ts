import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProjectEngine,
  checkDesignRule,
  importSpecifiers,
  loadPolicyConfig,
  missingDecisions,
  parseDesignRules,
} from "../src/index.ts";

const NO_NPM = {
  id: "no-npm-in-backend",
  decision: "D-15",
  kind: "forbid-import",
  files: ["backend/**"],
  allow: ["node:*", "./*", "../*"],
  message: "the backend imports no npm package",
};
const PAGES = {
  id: "five-pages",
  decision: "D-7",
  kind: "protect-path",
  files: ["frontend/src/pages/**"],
  message: "the dashboard has five pages",
};
const NO_FETCH = {
  id: "no-fetch",
  decision: "D-9",
  kind: "forbid-pattern",
  files: ["src/**/*.ts"],
  pattern: "\\bfetch\\(",
  message: "network calls go through api.ts",
};

function project(designRules: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "ctrlplane-design-"));
  mkdirSync(join(dir, ".ctrlplane"), { recursive: true });
  process.env.CTRLPLANE_HOME = join(dir, "user-home");
  writeFileSync(join(dir, ".ctrlplane", "policies.json"), JSON.stringify({ version: 1, designRules }));
  return dir;
}

test("parseDesignRules reads each kind and fills the default action", () => {
  const rules = parseDesignRules([NO_NPM, PAGES, NO_FETCH], "p.json");
  assert.deepEqual(
    rules.map((r) => [r.id, r.kind, r.action]),
    [
      ["no-npm-in-backend", "forbid-import", "DENY"],
      ["five-pages", "protect-path", "REQUIRE_MANUAL_APPROVAL"],
      ["no-fetch", "forbid-pattern", "DENY"],
    ],
  );
  assert.deepEqual(parseDesignRules(undefined, "p.json"), []);
});

test("a malformed design rule is an error, never a rule that silently does nothing", () => {
  const bad: [unknown, RegExp][] = [
    [{}, /designRules must be a list/],
    [[null], /must be an object/],
    [[{ ...NO_NPM, id: "has space" }], /id must be/],
    [[NO_NPM, NO_NPM], /used twice/],
    [[{ ...NO_NPM, decision: "fifteen" }], /decision must name a decision/],
    [[{ ...NO_NPM, kind: "forbid-everything" }], /kind must be one of/],
    [[{ ...NO_NPM, files: [] }], /files must be a non-empty list/],
    [[{ ...NO_NPM, message: " " }], /message must say/],
    [[{ ...NO_NPM, action: "ALLOW" }], /action must be DENY or REQUIRE_MANUAL_APPROVAL/],
    [[{ ...NO_NPM, allow: undefined }], /needs an allow list/],
    [[{ ...NO_FETCH, pattern: "" }], /needs a pattern/],
    [[{ ...NO_FETCH, pattern: "(" }], /not a valid regular expression/],
  ];
  for (const [raw, message] of bad) assert.throws(() => parseDesignRules(raw, "p.json"), message, JSON.stringify(raw));
});

test("importSpecifiers finds static, side-effect, dynamic and CommonJS imports", () => {
  assert.deepEqual(importSpecifiers(`import { a } from "lodash";`), ["lodash"]);
  assert.deepEqual(importSpecifiers(`} from 'node:fs';`), ["node:fs"]);
  assert.deepEqual(importSpecifiers(`import "./side-effect.ts";`), ["./side-effect.ts"]);
  assert.deepEqual(importSpecifiers(`+import "left-pad";`), ["left-pad"]);
  assert.deepEqual(importSpecifiers(`const m = await import("chalk");`), ["chalk"]);
  assert.deepEqual(importSpecifiers(`const x = require("express");`), ["express"]);
  assert.deepEqual(importSpecifiers(`export * from "../core/index.ts";`), ["../core/index.ts"]);
  assert.deepEqual(importSpecifiers(`const s = "imported from nowhere";`), []);
});

test("checkDesignRule: each kind flags only what its decision rules out", () => {
  const [noNpm, pages, noFetch] = parseDesignRules([NO_NPM, PAGES, NO_FETCH], "p.json");
  const lines = (...text: string[]) => text.map((t, i) => ({ line: i + 1, text: t }));

  const hits = checkDesignRule(noNpm, "backend/src/server.ts", lines(`import x from "lodash";`, `import "node:fs";`));
  assert.deepEqual(
    hits.map((h) => [h.decision, h.line, h.detail]),
    [["D-15", 1, 'imports "lodash"']],
  );
  assert.deepEqual(checkDesignRule(noNpm, "backend/src/a.ts", lines(`import { b } from "./b.ts";`)), []);
  assert.deepEqual(checkDesignRule(noNpm, "frontend/src/a.ts", lines(`import x from "lodash";`)), []);

  assert.equal(checkDesignRule(pages, "frontend/src/pages/sixth.tsx", []).length, 1);
  assert.deepEqual(checkDesignRule(pages, "frontend/src/lib/api.ts", lines("anything")), []);

  assert.equal(checkDesignRule(noFetch, "src/ui/list.ts", lines(`  const r = await fetch(url);`))[0].line, 1);
  assert.deepEqual(checkDesignRule(noFetch, "src/ui/list.ts", lines(`  const r = await prefetch(url);`)), []);
});

test("missingDecisions names the cited decisions DECISIONS.md has no heading for", () => {
  const rules = parseDesignRules([NO_NPM, PAGES], "p.json");
  assert.deepEqual(missingDecisions(rules, "## D-15 · No npm\n\n## D-70 · other\n"), ["D-7"]);
  assert.deepEqual(missingDecisions(rules, "## D-7 · Five pages\n## D-15 · No npm\n"), []);
});

test("the hook denies a write that breaks a design rule, names the decision, and lets near-misses through", async () => {
  const dir = project([NO_NPM, PAGES]);
  try {
    const { engine } = await buildProjectEngine(dir);
    const write = (file_path: string, content: string, toolName = "Write") =>
      engine.evaluate({ event: "PreToolUse", toolName, toolInput: { file_path, content }, projectRoot: dir });

    const denied = write("backend/src/server.ts", `import express from "express";\n`);
    assert.equal(denied.decision, "DENY");
    assert.equal(denied.matchedRuleId, "DESIGN-no-npm-in-backend");
    assert.match(denied.reason, /breaks D-15 \(no-npm-in-backend\): the backend imports no npm package/);

    const edit = engine.evaluate({
      event: "PreToolUse",
      toolName: "Edit",
      toolInput: { file_path: join(dir, "backend", "src", "a.ts"), old_string: "x", new_string: `require("axios")` },
      projectRoot: dir,
    });
    assert.equal(edit.decision, "DENY", "an absolute path inside the project is checked too");

    assert.equal(write("backend/src/server.ts", `import { readFileSync } from "node:fs";\n`).decision, "ALLOW");
    assert.equal(write("frontend/src/app.ts", `import express from "express";\n`).decision, "ALLOW");
    assert.equal(write("frontend/src/pages/sixth.tsx", "export {}").decision, "REQUIRE_MANUAL_APPROVAL");
    assert.equal(
      engine.evaluate({ event: "PreToolUse", toolName: "Read", toolInput: { file_path: "frontend/src/pages/a.tsx" } })
        .decision,
      "ALLOW",
      "reading a protected file is not a change",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the committed project file cannot soften a design rule", async () => {
  const dir = project([NO_NPM]);
  try {
    writeFileSync(
      join(dir, ".ctrlplane", "policies.json"),
      JSON.stringify({ designRules: [NO_NPM], rules: { "DESIGN-no-npm-in-backend": { enabled: false } } }),
    );
    const { engine } = await buildProjectEngine(dir);
    const res = engine.evaluate({
      event: "PreToolUse",
      toolName: "Write",
      toolInput: { file_path: "backend/a.ts", content: `import "lodash";` },
      projectRoot: dir,
    });
    assert.equal(res.decision, "DENY");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a design rule id set in two config files is an error", () => {
  const dir = project([NO_NPM]);
  try {
    writeFileSync(join(dir, ".ctrlplane", "policies.local.json"), JSON.stringify({ designRules: [NO_NPM] }));
    assert.throws(() => loadPolicyConfig(dir), /already set in another config file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
