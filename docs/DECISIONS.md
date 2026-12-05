# Decisions

One entry per decision: what we chose, why, and what we gave up. Append new entries and never rewrite old ones. When a decision changes, add a new entry that supersedes the old one.

## D-1 · Small packages, a per-project daemon, and hooks that work without it

- **Decision:** the engine is split into the packages listed in `docs/ARCHITECTURE.md`. One daemon runs per project. Every hook can still evaluate the rules on its own when the daemon is down.
- **Why:** a supervisor that stops supervising when a background process dies gives false safety. The daemon only makes hooks faster and keeps a fuller audit trail.
- **Cost:** the rules must stay cheap enough to load in a short-lived process. The policy-engine perf test guards this.
- **Planned:** a compiled Go hook binary, to cut the Node start-up time from each hook, and a React dashboard in the AgentDock app. Neither exists yet.

## D-2 · Run TypeScript directly, no build step

- **Decision:** Node runs the `.ts` sources by stripping types. This is on by default from Node 22.18. `tsc` only type-checks (`noEmit`).
- **Why:** there is no `dist/` that can drift from the source, and a stack trace points at the real file and line.
- **Cost:** only erasable TypeScript syntax is allowed (`CLAUDE.md` → Code invariants, `docs/PITFALLS.md` → P-1).

## D-3 · One root tsconfig

- **Decision:** a single `tsconfig.json` covers `packages/*/src` and `packages/*/tests`.
- **Why:** the editor and `npm run typecheck` then report the same errors. Per-package configs drifted and caused 743 editor-only errors (`ISSUE.md` → I-4).

## D-4 · Local-first storage in SQLite

- **Decision:** all audit data stays on the developer's machine in `node:sqlite`. Secrets are redacted before anything is written.
- **Why:** tool payloads contain source code and credentials. Nothing leaves the machine unless the developer exports it.

## D-5 · AI summaries are opt-in and use the local `claude` CLI

- **Decision:** session summaries are deterministic by default. With `aiSummaries` turned on, AgentDock calls `claude -p` with no tools, no MCP servers and a fixed system prompt, from a temporary folder, with `CTRLPLANE_NESTED=1`.
- **Why:** no API key to manage and no new network destination. The nested flag stops the summary run from being supervised and summarised itself.

## D-6 · Context is information, never instructions

- **Decision:** the SessionStart context pack only contains an approved spec, the project's own captured intents, summaries and handoffs, and memory the developer added. It is capped at 6000 characters and labelled as background.
- **Why:** anything injected into an agent's context can steer it. Agents are denied `ctrlplane memory add|rm`, so an agent cannot plant instructions for the next session.

## D-7 · Ideas from other tools are re-implemented, never copied

- **Decision:** a feature seen in another project is written from a description of its behaviour, by someone who has not read that project's code.
- **Why:** copied code carries its license with it, including notices that must be kept. Independent code carries none.

## D-8 · Releases are GitHub Releases only

- **Decision:** a `v*` tag runs every CI and security gate, then attaches a source archive of the tagged tree and its `SHA256SUMS` to a GitHub Release (`.github/workflows/release.yml`). Nothing is published to npm or an extension marketplace. The tag must equal `v` + the root `package.json` version. The archive gets a signed build-provenance attestation (`actions/attest-build-provenance`), so `gh attestation verify` proves it was built by this workflow from the tagged commit; `SHA256SUMS` alone only proves the download is intact.
- **Why a source archive:** the CLI imports the other packages by relative path, so the `cli` package alone would not run. The shipped code has no third-party runtime dependencies, so the archive plus Node is the whole install.
- **Why:** one release channel to secure and support while the product is pre-1.0.

## D-9 · Every CI check blocks, and exceptions expire

- **Decision:** lint, format, typecheck, hygiene, tests on Linux, Windows and macOS with Node 22 and 24, CodeQL, dependency review, OSV and a full-history secret scan all fail the run. A known advisory or a fake test secret is excused by name in `osv-scanner.toml` or `.gitleaks.toml`, never by turning a scan off. An OSV exception has an `ignoreUntil` date.
- **Why:** a check that only warns is ignored within a week. An exception with an end date gets looked at again; a disabled scan does not.
- **Cost:** a new advisory in a dev tool can turn the weekly run red with no code change. That is the point: someone decides.

## D-10 · An approval belongs to the exact spec text

- **Decision:** `ctrlplane spec approve` writes `approved_hash` next to `status: approved`. A spec whose title and body no longer match that hash loads as `draft`, and so does a spec marked approved by hand with no hash. Agents may not run `spec approve`.
- **Why:** the approved spec is injected into every session as the agreed criteria. If an edit kept the approval, an agent could change a criterion and still have it shown as agreed.
- **Cost:** a spec approved before this change, or edited after approval, must be approved again.

## D-11 · Docker is for developing the CLI, not for running it

- **Decision:** `.devcontainer/` gives contributors the toolchain CI uses (Node 24, Go 1.27, make, git), and CI runs `make ci` inside it. There is no image for running the CLI, the daemon or the hooks.
- **Why:** the agent starts `ctrlplane hook` before every tool call, on the machine where the agent runs, with a 1500 ms budget. Starting a container per call would spend most of that budget, and the hook would see only the folders shared with the container. The daemon also has to read the same project folders and git state as the agent. Version drift for users is handled by `engines`, `.nvmrc`, `npm ci` and the CI matrix; the dev container removes it for contributors.
- **Cost:** two base images to keep current (Dependabot updates their digests; a new Node or Go release line is moved by hand, together with `.nvmrc`, `engines` and the workflows).

## D-12 · The code is MIT licensed

- **Decision:** the code is released under the MIT License (`LICENSE` at the repo root).
- **Why:** it makes the project open source with the fewest conditions for users and contributors: they only have to keep the copyright and license notice.
- **Cost:** anyone may reuse the code, including commercially, with no obligation to share their changes.

## D-13 · Supervisor API keys live only in the OS keychain

- **Decision:** `ctrlplane supervisor` manages the provider and API key for the dashboard's supervisor. This is a deliberate step past D-5, which kept AgentDock free of key management. Keys are read at a hidden prompt or from `--stdin` and stored in the OS keychain through each OS's own tool (Windows Credential Manager through Windows PowerShell, macOS `security`, Linux `secret-tool`). The key reaches the tool on stdin, never in its arguments. The provider, model and base URL go in `$CTRLPLANE_HOME/supervisor.json`, which holds no secret and is written through a temp file and a rename. Agents are denied `supervisor use|set-key|remove-key`.
- **Why:** a key in a file or an argument ends up in backups, shell history or the process list. Calling the OS tools keeps the shipped code free of third-party runtime dependencies (D-8) and of native modules. A Windows script read from stdin is used because `cmdkey` would put the key in its arguments.
- **Cost:** Linux users need `libsecret-tools` and a running Secret Service. Each Windows keychain call starts PowerShell (about a second). The tool calls are tested with a fake runner in CI; the real keychain test (`packages/cli/tests/keychain-os.test.ts`) runs only with `AGENTDOCK_REAL_KEYCHAIN=1`.

## D-14 · The daemon records Claude Code cost; nothing else reads transcripts

- **Decision:** after a Claude Code `Stop` or `SessionEnd`, the daemon reads that session's transcript and replaces the session's rows in `session_usage`: one row per model with token counts, cost at the catalog price of the day, an unknown-model flag and the turn count. No prompt, reply or file name is stored. The transcript path comes from the hook payload, so the file is read only when its real path (links resolved) is a `.jsonl` file of at most 50 MB under the real `~/.claude/projects`. It is streamed line by line and never read past 50 MB. A refused or failed read logs one line with the reason or error code and the session id, never the path, and keeps the earlier rows. The job waits until the session has been quiet for one second, runs off the hook's path and is never retried; the next Stop reads the whole file again. Hooks recorded without a daemon get no cost. `idx_events_created_at` is built by the daemon at start, not when the database opens.
- **Why:** cost is per model because each model has its own price. Replacing instead of adding makes a second read of the same file harmless. A path an agent sends could point at any file, so it is checked after links are resolved. Parsing a large transcript takes tens of milliseconds of the daemon's time, so a burst of Stops is read once, after it ends, and the hook keeps its speed. Building an index holds the write lock; every hook process opens the database, so only the long-running daemon builds it.
- **Cost:** cost appears about a second after Claude Code stops, and only while the daemon runs. Stored cost does not change when prices do; the token counts are kept so it can be recomputed later. Codex and OpenCode sessions get no cost until their transcripts can be parsed.

## D-15 · CONSTRAINTS.md holds the merge bar, and new gates warn for two weeks first

- **Decision:** `CONSTRAINTS.md` lists every check that decides whether a change can merge, with its number, the command that produces the verdict and where it runs. The coverage gate and the hook-latency check read their numbers from it, so a number is written in one place. A floor of moves that lower the bar (new suppression comments, stubs, skipped or deleted tests, removed assertions, a loosened threshold or a new exception) is checked on the diff after every agent edit and in CI, and blocks from the start. Changed-line coverage, architecture (dependency-cruiser, a dev dependency) and hook latency warn until 2026-12-05 and block after it. `.claude/settings.json` runs the floor after each edit and the task-end checks when an agent stops with uncommitted code changes.
- **Why:** agents write more code than anyone reads line by line, so the bar has to live in checks that run inside their loop, with numbers chosen once instead of argued per PR. A threshold read from the file that documents it cannot drift from its documentation. Two weeks of warnings let the numbers, measured on one Windows machine, be checked against CI before they cost a red build; D-9's rule that every check blocks applies once the window ends.
- **Cost:** CI's `constraints` job runs the suite a second time with coverage, and checks out the full history for the merge base. dependency-cruiser joins the dev dependencies that osv-scanner and Dependabot watch. The floor guard is a set of regular expressions: it catches the cheap ways to turn a check green, not a determined attempt to hide a change.

## D-16 · A repo's own config can only tighten supervision

- **Decision:**
  - `.ctrlplane/policies.json`, the project file committed with the repo, can only tighten a rule. Turning a rule off, setting it to observe, or giving it a less strict action is ignored with a warning, and `policies disable|observe` write to `policies.local.json` instead.
  - `customRulesFile` is read only from `$CTRLPLANE_HOME/policies.json`, and only as a real path inside `CTRLPLANE_HOME`.
  - A relative `CTRLPLANE_HOME` is refused.
  - A daemon control frame is built only by `sendDaemonControl`, and shutdown needs the token the daemon writes into `daemon.lock` at each start.
- **Why:** a cloned repo, or an agent that writes its config, decides what that file says. Before this:
  - the repo could switch off the secret-read and destructive-shell rules (ISSUE.md I-62);
  - it could run its own code in the hook and the daemon (I-61);
  - it could point user state into the project (I-67);
  - and an agent could stop the daemon through its own hook payload (I-63).
- **Cost:**
  - A team can no longer ship a softer rule set in the repo; each developer sets it in `policies.local.json` or their user config.
  - Custom rules move to the user config.
  - Params such as allow lists can still be set from the project file.

## D-17 · AgentDock supervises agents; it never runs them

- **Decision:**
  - AgentDock is a local supervisor for coding agents that an agent harness (Claude Code, Codex, OpenCode) runs.
  - **What AgentDock owns:**
    - the verdict on each tool call;
    - the audit trail;
    - the session lifecycle as the harness reports it through hooks (start, stop, handoff, waiting for approval);
    - the context a new session starts with.
  - **What it does not do:**
    - It does not start, schedule, retry or sandbox agents: no agent processes, containers, job queues, task graphs or scheduling.
    - It is not a network proxy. It sees only what a harness's hooks report.
    - It is not a secrets manager. The harness keeps its own credentials.
    - It offers no SDK or middleware for developers who build their own agents.
  - **Who it is for:**
    - It is built for one developer using a harness on their own machine.
    - A team stays possible later only through portable artifacts: the project policy committed with the repo (D-16) and an exported audit trail. No hosting, accounts or multi-tenancy are built.
  - **The audit trail:** it is a local SQLite event log in `.ctrlplane/audit.db`, protected by policy rules. It is not called immutable unless tamper evidence, such as a hash chain, is built.
  - **Naming:** AgentDock is "the local safety and audit layer for AI coding agents". It is not described as a "control plane" or an "orchestrator".
  - **The editor extension** leaves the AgentDock repo; editor work, if it comes back, gets its own repo.
- **Why:**
  - The hook path is agent-neutral, and that is where AgentDock's value sits.
  - Harnesses and agent frameworks already own execution, and change fast.
  - A proxy, a secrets broker, an SDK and team hosting would each be a separate product with different competitors.
  - The guard still has open gaps that matter more to a developer than any of those: `ISSUE.md` I-46 (shell forms the rules still allow) and I-48 (a crash in the hook allows the tool call outside CI).
  - The extension has never loaded (AgentDock `ISSUE.md` I-6).
- **Cost:**
  - AgentDock depends on harnesses keeping their hook APIs, and cannot govern what no hook shows it.
  - Developers building their own agents and teams wanting central policy are not served.
  - Hardening the hook path, I-46 and I-48 first, comes before any new capability.
  - Removing the extension, and changing the CLI help text and both READMEs to the new name, are follow-up tasks.

## D-18 · A crash in the hook blocks the tool call, and only the developer can get past it

- **Decision:**
  - When the hook fails unexpectedly while judging a `PreToolUse` call, it denies the call, locally as in CI.
  - The denial names the error and the way out: "Run 'ctrlplane pause' in your terminal to temporarily bypass, or report this bug."
  - Agents stay unable to run `ctrlplane pause` themselves (D-6, `CLI_COMMAND_SAFETY`).
  - A crash in any other hook event (prompt submit, session start, stop, `PostToolUse`) lets the event through and prints a `[ctrlplane warning] ...` line on stderr.
  - **The pause is the way out, and it is checked first.**
    - The hook reads the pause state before it parses the payload, loads config or evaluates any rule.
    - The check uses nothing that can throw. If it fails anyway, the hook treats the project as not paused.
  - **While a pause is active, a crash allows the call.** This covers a crash anywhere: in parsing, config loading, or an always-on rule. Without a pause, a crash still denies.
  - **In CI a crash always denies, pause or not.** No developer is there to have paused, and a crash there must fail the run.
  - **A call allowed this way is recorded.** It gets an audit row with verdict `ALLOW` and rule `CRASH-WHILE-PAUSED`, so the `audit.db` contract and the dashboard stay unchanged.
  - **What the row stores, under D-4:**
    - **If the redactor works:** the payload and the error message, both redacted.
    - **If the redactor throws:** only the tool name, the payload's size in bytes, a SHA-256 of the payload and the error's type. No argument text.
    - **Stack frames:** only AgentDock's own, with paths relative to AgentDock. No absolute paths, home folders, project files or command text.
  - **If writing the row fails,** one stderr line with the same fields goes out instead. That failure never crashes the hook.
- **Why:**
  - A crash is the one case where nothing judged the call, so allowing it would let an agent buy an unsupervised call by making the hook fail (D-17).
  - The other events run nothing, so failing them would lock the session without protecting anything.
  - The pause has to be read before anything that can crash, or the way out the message names would not work.
  - Allowing crashes only during a pause keeps them developer-only, because agents cannot start a pause.
- **Cost:**
  - A bad release stops every agent's tool calls until the developer pauses or fixes it.
  - During a pause, an agent that can make the hook crash gets that call unsupervised. Always-on rules no longer protect it, and it is only recorded.
  - When the redactor is what crashed, the record shows that a call ran but not what it contained.

## D-19 · AgentDock catches mistakes; it is not a boundary against a hostile agent

- **Decision:**
  - AgentDock's promise is a guardrail: it catches the destructive things agents do by mistake or by being over-eager, and keeps the record. Examples: recursive deletes, force pushes and branch clobbering, reading secret files, edits to its own state.
  - It is not a sandbox, and does not claim to contain an agent that is deliberately trying to evade supervision. That containment belongs to the OS, a container, or the harness's own sandbox, and the README says so plainly.
  - Rules stay a deny-list.
  - Known evasion forms are closed when they are cheap and likely; the rest are listed as known limits.
  - Strict allow-listing ("ask before any command not explicitly allowed") is not built now; it may come later if users ask for it.
- **Why:**
  - A deny-list over shell commands can never be complete (`ISSUE.md` I-46), and only an OS-level sandbox truly contains a shell.
  - Agents cause harm by mistake far more often than by attack.
  - A promise the code can keep is worth more than a broader one it cannot.
  - Strict allow-listing would mean an approval prompt on ordinary work.
- **Cost:**
  - An agent that sets out to evade AgentDock can.
  - Developers who need containment must add a sandbox themselves.
  - I-46 closes as documented limits plus a few targeted fixes, not as complete shell coverage.

## D-20 · AgentDock keeps only what serves D-17; six features are removed

- **Decision:**
  - **Kept:**
    - the policy rules and verdicts, `pause` and the loop breaker;
    - the audit trail, with its search and timeline;
    - the approval lifecycle ("Needs you", Waiting on you);
    - the context pack: intents, session summaries, handoff notes, project memory, and the approved spec (D-6, D-10);
    - session cost recorded by the daemon (D-14);
    - `ctrlplane explain`, as a deterministic diff summary with blast radius and dependency changes.
  - **Removed:**
    - `ctrlplane verify` and the `verifier` package: AgentDock does not grade an agent's work;
    - `ctrlplane commit`: AgentDock does not stage files or author commits;
    - `ctrlplane coach`;
    - `ctrlplane cost`;
    - `ctrlplane backtrace`: the daemon stays the only reader of transcripts (D-14), so the parsing code it uses stays;
    - the comprehension quiz in `ctrlplane explain`.
  - **The dashboard:** it reviews what agents did: audit, timeline, approvals and the diff. It does not author plans: the Plan & review interview goes. Whether the AI explanation of a diff stays is not decided yet.
- **Why:**
  - Each removed feature sits outside the four things D-17 says AgentDock owns: verdicts, the audit trail, the session lifecycle, and session context.
  - `verify` could never pass from the CLI (`ISSUE.md` I-47), and `commit` staged every file, secrets included (I-6).
  - A smaller surface is less to secure, test and explain.
- **Cost:**
  - Anyone using these commands loses them; the README lists them today.
  - `ctrlplane explain` no longer quizzes the developer on a change.
  - Removing each command also removes its entry in `CLI_COMMAND_SAFETY`.

## D-21 · AgentDock calls no model provider and holds no keys; supersedes D-13

- **Decision:**
  - AgentDock sends nothing to a model provider and stores no API keys.
  - **Removed from the dashboard:**
    - the AI explanation of a diff;
    - with it, all of its provider stack: the Codex, Claude and OpenAI-compatible providers, `supervisor.json`, keychain reads, the `/api/supervisor/*` and `/api/reviewer/explain` routes, and the Settings page.
  - **Removed from the CLI:** `ctrlplane supervisor` (`use`, `set-key`, `remove-key`, `status`) and the OS keychain code.
  - The files AgentDock copied for them (`keychain.ts`, `supervisor-config.ts`) go too.
  - In their place, the dashboard's diff view shows the deterministic summary `ctrlplane explain` computes: blast radius and dependency changes.
  - This supersedes D-13. In AgentDock it supersedes D-3, D-9 and D-10, recorded there.
- **Why:**
  - The developer's own harness can already explain the diff it wrote. AgentDock's value is the neutral record and the guardrail, not a second model's opinion.
  - Code never leaves the machine and no secret is held, which is what "local safety and audit layer" promises.
  - The provider stack carried most of the security findings of the 2026-11-22 review, M1 and M2 among them.
- **Cost:**
  - About two weeks of provider work is retired.
  - Developers lose a plain-language review inside the dashboard.
  - D-5's opt-in AI session summaries also called a model; D-22 removes them.
  - How the deterministic summary reaches the dashboard: D-23.

## D-22 · Session summaries are deterministic only, and the nested-run bypass goes; supersedes D-5

- **Decision:**
  - Session summaries come only from the audit trail: the tools a session ran, what was denied or asked, files touched and how calls ended. Every line is neutralised (`inertLine`) so it cannot read as an instruction.
  - **Removed:** the opt-in `aiSummaries` setting, the `claude -p` summary run, and their tests.
  - **Removed with them:** `CTRLPLANE_NESTED`. The summary run was its only producer and the hook's early return its only consumer.
  - AgentDock now has no path, direct or through a subprocess, that calls a model (D-21).
  - This supersedes D-5.
- **Why:**
  - A model-written summary is the part of the context pack hardest to keep inert, and it enters the next session (D-6).
  - Deterministic summaries match "local and deterministic" (D-21).
  - `CTRLPLANE_NESTED=1` made the hook return at once for any process that set it. That bypass has no purpose once no summary run exists.
- **Cost:**
  - Summaries say what happened, not why; handoff notes carry the why.
  - A config that still sets `context.aiSummaries` needs a defined behaviour; the removal issue proposes ignoring it with a warning.

## D-23 · The daemon records each session's change summary in `audit.db`; the dashboard only reads it

- **Decision:**
  - The daemon computes a session's change summary and writes it to a new table in `.ctrlplane/audit.db`. The summary is the structured output of the `explain` engine: files changed with line counts, exported symbols touched and their blast radius, dependency and config changes, and a risk level.
  - Only that structured summary is stored, never a patch or file contents.
  - The dashboard reads the table like the rest of the audit trail. It runs no CLI and no `git`, so the read-only container needs neither.
  - `audit.db` stays the only contract between agentdock-cli and AgentDock.
  - The summary is kept with its session, so "what did that session change" still has an answer after later commits.
  - **When it is taken:**
    - 5 seconds after a session's last `Stop`. Each new `Stop` restarts the wait, so a burst of turns makes one computation, off the hook path.
    - Each computation replaces the session's previous summary.
    - A `SessionEnd`, sent only by Claude Code, runs the final computation at once.
    - This gives Codex and OpenCode sessions a summary too, though they report no session end.
  - **What it measures:**
    - The diff runs from the commit recorded at session start (`base_commit_sha`) to the working tree at the moment of capture.
    - Each file is marked either as touched by this session (its `Edit` or `Write` calls, or a shell write target the policy engine resolved) or as changed in the window by something else: the developer, another session, or a tool.
    - The dashboard shows both marks. It never calls a window change the agent's.
  - **No baseline, no summary:** with no known starting commit (the `0000…` placeholder) or outside a git repository, the row records `NO_BASE`, stores no diff, and the daemon logs one warning.
  - **Limits:**
    - `git diff` may run for 3 seconds; past that the summary is abandoned and recorded as `TIMED_OUT`.
    - A change touching more than 500 files keeps only file-level counts, without symbol analysis, recorded as `TOO_LARGE`.
- **Why:**
  - **Rejected: the backend running `ctrlplane explain --json`.** It would add a second contract between the repos and fail in the container (AgentDock D-4).
  - **Rejected: copying the explanation code into AgentDock.** It would duplicate logic, and that code is not standalone.
  - Recording per session makes the diff part of the audit trail, not a live view of today's working tree.
- **Cost:**
  - A session gets a summary only while the daemon runs (as with cost, D-14).
  - Computing it takes `git` time and some storage, so only the summary is stored.
  - During a session the summary trails the latest turn by about 5 seconds.
  - A shell change to a file the session never named shows as changed in the window, not as the session's own.
  - Sessions created while the daemon was down have no starting commit, so they record `NO_BASE`.

## D-24 · Design decisions are guarded by declared rules, in the hook and in CI, with no model

- **Decision:**
  - A repo writes the decisions an agent must not bend as **design rules** in `designRules` of its policy files (`packages/policy-engine/src/design-rules.ts`). Each names its decision (`D-15`), the files it covers and one of three kinds: `protect-path`, `forbid-import`, `forbid-pattern`.
  - Rules are data, never code. Any scope may add one, since a rule only tightens supervision (D-16); the same id in two config files is an error, so no scope replaces another's rule.
  - **While the agent works:** each rule runs as a `PreToolUse` policy rule `DESIGN-<id>` on Edit and Write calls. A hit denies or asks, and the reason names the decision.
  - **At merge:** `ctrlplane check-design --base <ref>` checks the added lines of the branch, uncommitted and new files included. It reads the rules from the base commit, so a branch cannot drop the rule it breaks. Exit 0 when every rule holds, 1 when one is broken, 2 when it cannot check, so CI fails closed.
  - A malformed rule is an error. A rule citing a decision `docs/DECISIONS.md` has no heading for is a warning.
- **Why:**
  - An agent bends the decisions above the code to make its task pass, and the damage shows months later. The guard has to stop that move, not explain it afterwards.
  - **Rejected: a model reviewing the diff against `DECISIONS.md`.** It costs tokens on every review, its findings can be wrong, and D-21 rules out calling a model.
  - The hook gives the agent the decision while it can still change course; CI catches what the hook cannot see.
- **Cost:**
  - Only a decision that can be written as a path, import or pattern rule is guarded. The rest stays with the developer's review.
  - The hook sees only Edit and Write calls, so a shell write reaches `check-design` first (D-19).
  - Import detection is line-based: it reads the common import forms, not a parse of the file.
  - A malformed rule makes the hook fall back to the built-in rules, without the design rules, until it is fixed; `check-design` and `policies list` report the error.

## D-25 · Two-layer supervision: deterministic rules first, then a Supervisor through the developer's own harness CLI; supersedes D-21 and D-22

- **Decision:**
  - **Layer 1** is the policy engine as it is: fast, deterministic and token-free. A hard `DENY` and a clear `ALLOW` are final; no model ever sees or changes them.
  - **Layer 2** is a Supervisor, a strict tech-lead persona that never writes code. It runs through the developer's own `claude -p` with the model the developer chose, on the developer's own login. AgentDock still reads, stores and passes no API key.
  - It is asked at four checkpoints, built in later phases: refining a task prompt (`UserPromptSubmit`), judging a Layer-1 ask for a delegable rule (`PreToolUse`), answering the agent's code-level questions, and verifying the finished work against the approved spec with a plain-English explanation (`Stop`).
  - **Who supervises** is set with `ctrlplane supervisor setup|status|off` in `$CTRLPLANE_HOME/supervisor.json`, never in a repo. Everything but `status` is an off-switch for agents (`CLI_COMMAND_SAFETY`). Until a profile exists, a Claude Code prompt is held with the setup command; `setup --off` chooses rules only. CI is never held.
  - **One way from a verdict to a decision:** `combine()` in `packages/supervisor/src/combine.ts`. An ask can become `DENY` or stay an ask; it becomes `ALLOW` only for a rule on the reviewed list `DELEGATION_CANDIDATES` and in the profile's `delegable`. The list starts empty: every ask rule in today's catalog is a safety call. D-29 adds the first two.
  - **One place starts a model:** `runSupervisor()` in `packages/supervisor/src/runner.ts`. The Supervisor gets no built-in tools, no MCP servers, no user, project or local settings (so no hooks: `--setting-sources ""` and `disableAllHooks`), no saved session, and an empty temp folder as its working directory. It reads only the input AgentDock builds, redacted and size-capped (`buildInput`). Its answer must match a JSON schema, checked by the harness and again by AgentDock; anything else is a failure, and each checkpoint falls back to its safe outcome.
  - **No recursion, no skip switch:** each call holds a nonce whose file exists in `$CTRLPLANE_HOME/run/` only for that call. A hook that sees a live nonce denies every tool call and never asks a Supervisor. The variable without its file changes nothing, unlike `CTRLPLANE_NESTED`.
  - **Audit:** each call writes one `supervisor_runs` row in `audit.db`: checkpoint, model, status, verdict, redacted reason and output, the input's hash and size (not the input), cost and duration.
  - **Supersedes D-21** ("calls no model provider"; "holds no keys" stays) and **D-22** (no path calls a model; the nonce replaces `CTRLPLANE_NESTED`). **Amends D-20:** checking the agent's work against the spec returns, as the verifier checkpoint. **Amends D-17:** AgentDock runs a model for its own judgement, never the developer's agent. A task spec reaches the agent only after the developer replies `go` to it, keeping D-6 and D-10.
- **Why:**
  - Rules stop the moves that can be written down (D-24). The decisions an agent bends most are the ones that cannot: scope, intent, an architecture choice made in prose. A second reader is needed there, and the developer's own harness already has one, logged in.
  - Keeping Layer 1 first and final means a Supervisor mistake can only ask the developer more, never allow what a rule denies.
  - Each isolation flag was checked against Claude Code 2.1.332: with them, no hook fired from `settings.json` or `settings.local.json`, the tool list and MCP servers were empty, and the call used the subscription login (`apiKeySource: none`). Without them, all six hooks fired, and `claude -p` loaded every claude.ai connector of the account.
- **Cost:**
  - Each Supervisor call spends tokens on the developer's plan and takes seconds; triggers and caching in the checkpoints keep the number of calls down, and every call's cost is recorded.
  - Hook loading in `claude -p` is not a documented contract. `npm run check:supervisor-isolation` re-proves it against the installed `claude`; it needs a login, so it runs by hand, not in CI.
  - Only Claude Code is supported as the harness; other harnesses keep Layer 1 alone.
  - A Supervisor can be wrong or misled by text an agent wrote into the code it is shown. It can only loosen a delegable ask, and every verdict is logged.

## D-26 · A new CONSTRAINTS.md exception passes CI only with the developer's `exception-approved` label

- **Decision:**
  - `check:floor` still fails on every new exception row by default, locally and in CI.
  - In CI, the CONSTRAINTS job sets `CONSTRAINTS_EXCEPTION_APPROVED=1` only when the pull request carries the `exception-approved` label. The workflow re-runs on `labeled` and `unlabeled`.
  - With that flag, `signOff()` in `scripts/floor-guard.ts` lets a new row pass when `exceptionRowProblem()` finds it complete: ID, rule, backticked path, a reason of at least 20 characters, an `@owner`, and an expiry in the future and at most a year away. Every other floor finding still fails.
  - Agents cannot add the label: `RULE-BLOCK-SELF-SIGNOFF` (always on) denies a `gh` command that adds it.
- **Why:**
  - The `main` ruleset requires the CONSTRAINTS check and has no bypass list. A pull request that rightly deletes tests (with its removed feature) needs an exception row, and that row failed the required check with no way through.
  - A bypass on the ruleset would skip every required check at once. The label skips one finding, for rows a person read, and leaves the rest of the bar in place.
- **Cost:**
  - The label stays on through later pushes; a row added after the sign-off rides on it until the label is removed.
  - A pull request's CI runs its own workflow and guard, so a change to either can fake the sign-off. This is a signal for honest changes, not a boundary (D-19).
  - Each label change re-runs the whole CI workflow.

## D-27 · The Supervisor runs through the developer's harness CLI or their own API key, stored only in `$CTRLPLANE_HOME`; amends D-25

- **Decision:**
  - Two backends sit behind `supervisorFor()` (`packages/supervisor/src/backend.ts`): `claude-cli` (D-25's runner, unchanged) and `api`, which calls Anthropic, OpenAI, Gemini or an OpenAI-compatible server with Node's built-in `fetch` and no SDK (`api.ts`). Both return the same result, so the schema check, the time budget, input redaction, `combine()` and the `supervisor_runs` row are the same for either.
  - **Keys:** by default the developer's key is saved in `$CTRLPLANE_HOME/credentials.json`, written through a temp file and a rename, mode `0600` where the OS has one. Opt-in, the profile names an environment variable instead and nothing is stored. A key is never in a project, `audit.db`, `supervisor.json`, a message or a URL (Gemini's goes in the `x-goog-api-key` header), and a provider's error text is scrubbed of the key before anything sees it.
  - **Layer 1:** `RULE-BLOCK-SUPERVISOR-CREDENTIALS` (always on) denies agents any read, copy or search of `credentials.json`, and any command that names the profile's key variable. The redactor also knows Groq (`gsk_`) and xAI (`xai-`) keys.
  - **Setup:** plain `ctrlplane supervisor setup` in a terminal asks the developer: it detects `claude` on PATH and offers it first (no key needed), or a provider, a key source and a model. The same choices work as flags for scripts; a key is taken from stdin or the hidden prompt, never as an argument. `--clear-credentials` removes saved keys.
  - **Amends D-25** (the Supervisor ran only through the harness CLI) and the "holds no keys" half of **D-21**, which D-25 kept: the CLI may now hold the developer's own key, in their home folder only. The dashboard still holds no keys and calls no model (AgentDock D-15).
- **Why:**
  - A developer without Claude Code, or who wants another provider, should not be shut out of Layer 2.
  - A key file outside every project is never given to the agent, while an exported variable is inherited by every command the agent runs, so the file is the default and the variable an informed opt-in.
  - `fetch` keeps the CLI free of provider SDKs and their dependency trees (D-8).
- **Cost:**
  - Keys are back in AgentDock's care, which D-21 had removed; their safety rests on the file's permissions and on Layer 1, not on an OS keychain.
  - On Windows, `chmod` has no effect: the file relies on the user's profile folder being private to them and to administrators.
  - Layer 1 stops the obvious ways an agent could read the key or its variable, not every way a process can reach its own environment or files (D-19).
  - Four providers' request and response shapes are now this repo's to keep current. The suggested model names are suggestions; any model the provider has can be typed.

## D-28 · The refiner checkpoint holds a task prompt until the developer answers its questions or approves its spec; implements part of D-25

- **Decision:**
  - **When:** on `UserPromptSubmit` from Claude Code, after Layer 1 lets the prompt through, with a Supervisor profile that is on and not in CI. The profile's `refine` chooses the trigger: the session's first prompt or a prompt starting with `task:` (`first-prompt`, the default), only `task:` (`task-prefix`), or never (`off`). A slash command is never refined, and a refinement waiting for a reply keeps waiting through one (I-75). `refinePrompt()` in `packages/supervisor/src/refiner.ts` decides; `superviseUserPrompt()` in `packages/cli/src/commands/hook-supervisor.ts` runs it from the hook.
  - **What it reads:** the prompt, the refinement so far, and the project's written decisions from `projectContextSections()` (`project-context.ts`): `.ctrlplane/spec.md`, `CLAUDE.md`, `AGENTS.md`, `CONSTRAINTS.md`, `docs/ARCHITECTURE.md` and the newest part of `docs/DECISIONS.md`. Only regular files are read, never a symlink, so a planted link cannot send a file from outside the project. Everything goes through `buildInput` (redacted, capped).
  - **What it answers** (`REFINER_SCHEMA`): `passthrough`, one to four `questions`, or a `draft` spec (goal, scope, decisions to keep with where each is written, done-when). Questions and drafts block the prompt and show it to the developer. The developer replies `go` (a draft only), `skip` (the first prompt goes on as it was), `cancel` (nothing goes on), or anything else as an answer or a change. After `MAX_REFINE_ROUNDS` replies the answer must be a draft.
  - **What the agent gets:** with `go`, the approved spec as `additionalContext`, saved as `approvedSpec` for the verifier; with `skip`, the first prompt. A refinement left for `PENDING_TTL_MS` is dropped.
  - **State:** `<project>/.ctrlplane/supervisor/sessions/<session>.json` (`session-state.ts`), named only by a plain session id. Its text is redacted before it is written, and `.ctrlplane/supervisor/.gitignore` keeps the folder out of git (I-74). `RULE-BLOCK-CTRLPLANE-MUTATION` keeps agents from editing it, as it does `spec.md`.
  - **Failure is never a block:** a timeout, an error, an answer that contradicts its kind, a missing key or unsaved state lets the prompt through as written, with a `systemMessage` to the developer. Every call writes a `supervisor_runs` row.
  - The Claude Code `UserPromptSubmit` hook timeout is 120 s, above `REFINE_BUDGET_MS` (90 s).
- **Why:** the decisions an agent bends most are made before the first line of code: what is in scope and which earlier choice applies. Asking the developer then costs one reply; finding a guessed decision in review costs the work built on it.
- **Rules out:** the Supervisor deciding an open product or architecture question itself (it must ask); a spec reaching the agent without the developer's `go`; refining in CI or for agents other than Claude Code; a Supervisor failure stopping a prompt.

## D-29 · The judge decides two low-risk asks, and the question filter answers settled questions; implements part of D-25

- **Decision:**
  - **What may be delegated:** `DELEGATION_CANDIDATES` in `packages/supervisor/src/combine.ts` lists `RULE-ASK-ADD-DEPENDENCY` (new) and `RULE-GIT-STAGE-ALL` (an ask now, a warning before). The setup wizard and scripted setup delegate both by default; `delegable` in the profile can only narrow the list. Both rules are on, and ask, for every developer, with or without a Supervisor: a dependency and a broad `git add` are worth a look either way, and Layer 1 never reads the Supervisor profile. `RULE-ASK-ADD-DEPENDENCY` reads the command only (the verb after leading flags such as `--prefix` or `-C`, and through `corepack`), so a manifest edited by hand and then restored with a plain `npm install` is not caught.
  - **One human-only ask keeps the call human:** Layer 1 runs every rule and reports every ask rule it matched in `askRuleIds` (I-70). The judge runs only when all of them are delegable, and `combine()` checks the same; an answer without `askRuleIds` (an older daemon) is never judged.
  - **The judge** (`judgeToolCall()` in `packages/supervisor/src/judge.ts`, run from `supervisePreToolUse()` in `packages/cli/src/commands/hook-supervisor.ts`): the tool call, the rule's reason, the approved spec and `projectContextSections()`, plus `git status` for staging everything, through `buildInput`. It answers `ALLOW`, `DENY` or `ASK` with a reason (`JUDGE_SCHEMA`). An allow is sent as `permissionDecision: "allow"` with a `systemMessage` to the developer; a deny blocks; ask or any failure keeps Layer 1's ask with the reason added.
  - **Verdict cache:** `<project>/.ctrlplane/supervisor/sessions/<session>.verdicts.json`, keyed by a hash of the tool, its input, the rule ids and, for staging everything, the `git status` output. A separate file from the refinement state, so parallel tool calls cannot overwrite a pending refinement. `combine()` runs again on a cached verdict, so narrowing the profile takes effect at once. At most `MAX_CACHED_VERDICTS` per session.
  - **The question filter** (`filterQuestions()` in `questions.ts`): only an `AskUserQuestion` Layer 1 allowed, with one to four single-select questions, each with two or more options and no preset `answers`. All or nothing: every question answered once, with one of its own option labels and a written source, or the developer sees the questions. Answers go back as `permissionDecision: "allow"` with `updatedInput` = the original input plus `answers` (question text → label).
  - **Fast path:** `needsToolSupervision()` in `hook-cmd.ts` decides from Layer 1's answer alone; the Supervisor modules are imported only when it says yes.
  - **Budgets:** `JUDGE_BUDGET_MS` and `QUESTIONS_BUDGET_MS` are 40 s; the Claude Code `PreToolUse` hook timeout is 60 s.
  - Neither runs in CI or for agents other than Claude Code. Every model call writes a `supervisor_runs` row.
- **Why:** a dependency and a broad `git add` are decisions a tech lead makes in seconds from the project's written rules, and stopping the developer for each one trains them to approve without reading. Questions the written decisions already answer cost the developer a context switch for nothing.
- **Rules out:** delegating any other ask rule without adding it to `DELEGATION_CANDIDATES` in a reviewed change; answering some questions and leaving the rest; answering multi-select questions; a Supervisor failure allowing a call.
- **Not yet confirmed:** that Claude Code applies `updatedInput.answers` without opening its question picker in an interactive session. If it does not, the fallback is a deny whose reason carries the answers.

## D-30 · On Stop, the Supervisor answers a settled question or checks the work against the approved spec, then explains the turn; implements part of D-25

- **Decision:**
  - **When:** on a Claude Code `Stop` that Layer 1 lets end (not `SubagentStop`), with a Supervisor profile that is on and not in CI. `superviseStop()` in `packages/cli/src/commands/hook-supervisor.ts` runs it; the checkpoint code is `packages/supervisor/src/verifier.ts`.
  - **Question check first:** the hook payload carries `lastAssistantMessage` (the end of the agent's reply, 8,000 characters, Stop only; nothing stores it and no transcript is read, so D-14 holds). Only a reply whose end contains a question mark goes to the model (`TURN_QUESTION_SCHEMA`, the `questions` model, 20 s). An answer with a written source blocks the stop with the answer for the agent, and the verifier waits for the next stop.
  - **Verifier:** the work is a `git diff` between two snapshots of the whole working tree (`snapshotTree()`: tracked, uncommitted and untracked files, ignored files and `.ctrlplane/` left out), one taken at the session's first prompt (`baseTree`) and one at the Stop, so the developer's own uncommitted work from before the session is never judged as the agent's (I-78). A snapshot goes through a throwaway index, so the developer's index and branch are untouched; it does write the files' contents as loose git objects, which stay local. Changed files that may hold secrets are named, never sent. No base, no change since the session began, or the same work as the last check (`verifiedHash`): no model call. Otherwise `VERIFIER_SCHEMA`: `complete` or `drifted` with one to five issues, a plain-English explanation and what to check by hand, 80 s. It also reads the approved spec, the judge's verdicts for the session and `projectContextSections()`. When the developer has sent more prompts since approving the spec, the verifier is told how many and does not report scope drift, since those prompts may have widened the task (I-79).
  - **Blocks:** a drifted verdict or an answered question blocks the stop at most `MAX_STOP_BLOCKS` (2) times per developer prompt, counted in the session state and reset by the next prompt, well under Claude Code's own limit. A block that cannot be saved is not made.
  - **The explanation** goes to the developer as `systemMessage`, after any note Layer 1 gave. Out of blocks, it lists the issues still open.
  - **Context entries:** `refined_spec` (a spec approved with `go`), `explanation` and `supervisor_question` are written to `context_entries`. The context pack does not read them, so they never reach an agent.
  - **Failure never blocks:** a timeout, an error or a missing key lets the agent stop, with a note. Every model call writes a `supervisor_runs` row.
  - **Budgets:** 20 s + 80 s inside the 120 s `Stop` hook timeout.
- **Why:** the developer reads the summary instead of the diff to know what happened, and drift is cheapest to fix while the agent still has the context. Checking only changed work keeps a conversation-only turn free.
- **Rules out:** telling the agent through SessionStart context to ask via `AskUserQuestion`: context is information, never instructions, so plain-text questions are caught here instead; the verifier writing or running code; more than two blocks per prompt; verifying in CI.
- **Not yet:** the session's change summary (D-23) is not built, so the verifier reads the diff itself.
