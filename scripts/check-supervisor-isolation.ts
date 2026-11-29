// Proves, against the real `claude` on this machine, that the Supervisor's flags stop every hook (D-25). It needs
// the developer's login, so it runs by hand (`npm run check:supervisor-isolation`), not in CI. Re-run it after a
// Claude Code update: hook loading is not a documented contract.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInput, runSupervisor, supervisorArgs } from "../packages/supervisor/src/index.ts";

const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"];
const bin = process.env.CTRLPLANE_CLAUDE_BIN ?? "claude";
const model = process.argv[2] ?? "haiku";

const dir = mkdtempSync(join(tmpdir(), "ctrlplane-isolation-"));
const markers = join(dir, "markers.log");
const run = (args: string[]) =>
  execFileSync(bin, args, { cwd: dir, input: "", encoding: "utf8", timeout: 150_000, windowsHide: true });
const fired = () => (existsSync(markers) ? readFileSync(markers, "utf8").trim().split("\n") : []);

try {
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, "a.txt"), "isolation-check\n");
  const hook = join(dir, "hook.js");
  // A fixed script: the event and the log path come in as arguments, so no value is ever built into code.
  writeFileSync(
    hook,
    'process.stdin.resume(); process.stdin.on("end", () => require("fs").appendFileSync(process.argv[3], process.argv[2] + "\\n"));',
  );
  const hooks = Object.fromEntries(
    EVENTS.map((e) => [
      e,
      [
        {
          ...(e.endsWith("ToolUse") ? { matcher: "*" } : {}),
          hooks: [{ type: "command", command: `node "${hook}" ${e} "${markers}"`, timeout: 10 }],
        },
      ],
    ]),
  );
  // settings.local.json is where `ctrlplane init` installs the hooks.
  writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify({ hooks }));

  const prompt = "Read the file a.txt and reply with its exact content only.";
  run(["-p", "--model", model, "--tools", "Read", "--no-session-persistence", prompt]);
  const control = fired();
  if (control.length === 0) {
    throw new Error("the control run fired no hook, so this check proves nothing; is `claude` logged in?");
  }
  rmSync(markers, { force: true });

  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  } as const;
  run([...supervisorArgs({ model, systemPrompt: "Answer as the schema says.", schema }), "Reply with ok set to true."]);
  const isolated = fired();

  const live = await runSupervisor({
    checkpoint: "judge",
    model,
    systemPrompt: "Answer as the schema says.",
    input: buildInput([{ title: "Request", body: "Reply with ok set to true.", maxBytes: 200 }]),
    schema,
    budgetMs: 120_000,
  });

  console.log(`isolation: control run fired ${control.join(", ")}`);
  console.log(`isolation: Supervisor flags fired ${isolated.length ? isolated.join(", ") : "nothing"}`);
  console.log(
    `isolation: runSupervisor answered ${live.status}${live.status === "ok" ? ` in ${live.durationMs} ms` : `: ${live.detail}`}`,
  );
  process.exitCode = isolated.length === 0 && live.status === "ok" ? 0 : 1;
} catch (err) {
  console.error(`isolation: ${(err as Error).message}`);
  process.exitCode = 2;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
