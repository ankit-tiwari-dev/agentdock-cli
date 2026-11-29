import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { handleCheckDesignCommand } from "../src/commands/check-design-cmd.ts";

const RULES = {
  version: 1,
  designRules: [
    {
      id: "no-npm-in-backend",
      decision: "D-15",
      kind: "forbid-import",
      files: ["backend/**"],
      allow: ["node:*", "./*", "../*"],
      message: "the backend imports no npm package",
    },
    {
      id: "five-pages",
      decision: "D-7",
      kind: "protect-path",
      files: ["frontend/pages/**"],
      message: "the dashboard has five pages",
    },
  ],
};

/** A repo whose `main` holds the rules and a clean backend, with `work` checked out on top of it. */
function repo(): { dir: string; write: (path: string, text: string) => void; commit: (msg: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), "ctrlplane-check-design-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (msg: string) => {
    git("add", "-A");
    git("commit", "-q", "-m", msg);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  git("config", "core.autocrlf", "false");
  write(".ctrlplane/policies.json", JSON.stringify(RULES, null, 2));
  write("docs/DECISIONS.md", "## D-15 · No npm in the backend\n\n## D-7 · Five pages\n");
  write("backend/server.ts", `import { createServer } from "node:http";\n`);
  commit("base");
  git("checkout", "-q", "-b", "work");
  return { dir, write, commit };
}

test("check-design passes a branch that keeps every design rule", () => {
  const { dir, write, commit } = repo();
  try {
    write("backend/server.ts", `import { createServer } from "node:http";\nimport { route } from "./route.ts";\n`);
    write("frontend/app.ts", `import express from "express";\n`);
    commit("clean");
    const res = handleCheckDesignCommand(["--base", "main"], dir);
    assert.equal(res.exitCode, 0, res.output);
    assert.match(res.output, /No design rule is broken/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check-design fails a branch that breaks a rule, naming the decision, file and line", () => {
  const { dir, write, commit } = repo();
  try {
    write("backend/server.ts", `import { createServer } from "node:http";\nimport express from "express";\n`);
    commit("adds express");
    write("frontend/pages/sixth.tsx", "export {};\n");
    const res = handleCheckDesignCommand(["--base", "main"], dir);
    assert.equal(res.exitCode, 1, res.output);
    assert.match(res.output, /breaks D-15 \(no-npm-in-backend\).*\[backend\/server\.ts:2, imports "express"\]/);
    assert.match(res.output, /breaks D-7 \(five-pages\).*\[frontend\/pages\/sixth\.tsx\]/, "uncommitted files count");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check-design reads the rules from the base, so a branch cannot delete the rule it breaks", () => {
  const { dir, write, commit } = repo();
  try {
    write(".ctrlplane/policies.json", JSON.stringify({ version: 1 }));
    write("backend/server.ts", `const x = require("lodash");\n`);
    commit("drops the rule and breaks it");
    const res = handleCheckDesignCommand(["--base", "main"], dir);
    assert.equal(res.exitCode, 1, res.output);
    assert.match(res.output, /breaks D-15/);
    assert.match(res.output, /removes or changes design rules no-npm-in-backend, five-pages/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check-design exits 2 when it cannot check, so CI fails closed", () => {
  const { dir, write, commit } = repo();
  const outside = mkdtempSync(join(tmpdir(), "ctrlplane-check-design-nogit-"));
  try {
    assert.equal(handleCheckDesignCommand(["--base", "no-such-ref"], dir).exitCode, 2);
    assert.equal(handleCheckDesignCommand(["--base"], dir).exitCode, 2);
    assert.equal(handleCheckDesignCommand(["--base", "main"], outside).exitCode, 2, "not a git repository");

    execFileSync("git", ["checkout", "-q", "main"], { cwd: dir, stdio: "ignore" });
    write(".ctrlplane/policies.json", JSON.stringify({ designRules: [{ id: "x", kind: "protect-path" }] }));
    commit("malformed rule on main");
    const res = handleCheckDesignCommand(["--base", "main"], dir);
    assert.equal(res.exitCode, 2, res.output);
    assert.match(res.output, /could not run: .*decision must name a decision/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("check-design passes when the base has no design rules, and warns on a decision DECISIONS.md lacks", () => {
  const { dir, write, commit } = repo();
  try {
    assert.match(handleCheckDesignCommand(["--base", "main"], dir).output, /No design rule is broken/);
    write("docs/DECISIONS.md", "## D-15 · No npm in the backend\n");
    commit("drops D-7");
    assert.match(handleCheckDesignCommand(["--base", "main"], dir).output, /has no entry for D-7/);

    const bare = mkdtempSync(join(tmpdir(), "ctrlplane-check-design-bare-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: bare, stdio: "ignore" });
      execFileSync(
        "git",
        ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"],
        {
          cwd: bare,
          stdio: "ignore",
        },
      );
      const res = handleCheckDesignCommand(["--base", "main"], bare);
      assert.equal(res.exitCode, 0, res.output);
      assert.match(res.output, /No design rules in main:\.ctrlplane\/policies\.json/);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
