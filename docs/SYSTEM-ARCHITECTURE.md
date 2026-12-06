# AgentDock system architecture

AgentDock is the local safety and audit layer for AI coding agents (D-17). It sits between an agent harness (Claude Code, Codex, OpenCode) and the developer's machine. Before each tool call the harness asks AgentDock's hook. The hook answers allow, deny, steer or ask the human, and records what happened.

This document covers the whole system: the CLI in this repo (`agentdock-cli`) and the read-only dashboard in the [AgentDock](https://github.com/ankit-tiwari-dev/AgentDock) repo. The package table and state paths stay in [`ARCHITECTURE.md`](ARCHITECTURE.md); the reasons stay in [`DECISIONS.md`](DECISIONS.md). This file shows how the parts fit together, with diagrams, and what the project learned from its own mistakes.

Decision numbers without a prefix (D-18) are this repo's. Decisions of the dashboard repo are written `AgentDock D-1`.

## Contents

1. [The problem it solves](#1-the-problem-it-solves)
2. [System context](#2-system-context)
3. [Processes, files and ports](#3-processes-files-and-ports)
4. [Packages and their dependencies](#4-packages-and-their-dependencies)
5. [One tool call, end to end](#5-one-tool-call-end-to-end)
6. [How the hook decides](#6-how-the-hook-decides)
7. [The policy engine](#7-the-policy-engine)
8. [Guarding design decisions](#8-guarding-design-decisions)
9. [Sessions and the context pack](#9-sessions-and-the-context-pack)
10. [The audit trail (`audit.db`)](#10-the-audit-trail-auditdb)
11. [The dashboard](#11-the-dashboard)
12. [Trust boundaries and threat model](#12-trust-boundaries-and-threat-model)
13. [Engineering flow](#13-engineering-flow)
14. [Where the system is going](#14-where-the-system-is-going)
15. [Lessons learned](#15-lessons-learned)
16. [Glossary and further reading](#16-glossary-and-further-reading)

---

## 1. The problem it solves

Agents now write most of the code and open the pull requests. Reading every line is no longer the bottleneck: an agent can find bugs in code as well as most people. What an agent cannot be trusted with is the decisions above the code, the architecture and product design the team already chose. To make its task pass, an agent quietly bends one of them, and the damage shows months later.

AgentDock stops those moves while the agent works and keeps the human in charge of the design:

| It does                                                                                 | It does not (D-17, D-19, D-21)                                  |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Gives a verdict on every tool call: allow, deny, steer, or ask the human                | Start, schedule, retry or sandbox agents                        |
| Blocks destructive commands, secret reads, test tampering and attempts to switch it off | Act as a network proxy or a secrets manager                     |
| Guards the project's own design decisions, in the hook and in CI                        | Call a model: no tokens, no keys, no second model's opinion     |
| Records an audit trail and carries context from one session to the next                 | Promise containment against a hostile agent (use a sandbox too) |

Two constraints shape every design choice below:

- **Cost.** Startups cannot pay tokens for every tool call. Everything in the hot path is deterministic code.
- **The supervisor can be wrong too.** So it never relies on a model's judgement. A rule either matches or it does not, and the developer can read why.

## 2. System context

```mermaid
flowchart LR
    dev(["Developer"])
    subgraph machine["Developer's machine"]
        harness["Agent harness<br/>Claude Code · Codex · OpenCode"]
        hook["ctrlplane hook<br/>(one short process per event)"]
        daemon["ctrlplane daemon<br/>(one per project, optional)"]
        db[("&lt;project&gt;/.ctrlplane/audit.db<br/>SQLite, WAL")]
        dash["AgentDock dashboard<br/>backend on 127.0.0.1:45820"]
        browser["Browser"]
        repo["Project repository<br/>code · .ctrlplane/policies.json · docs/DECISIONS.md"]
    end
    ci["CI<br/>ctrlplane check-design"]

    dev -->|prompts, approvals| harness
    harness -->|"hook event JSON on stdin"| hook
    hook -->|"verdict: exit code + stdout"| harness
    hook <-->|"named pipe / Unix socket"| daemon
    daemon -->|writes| db
    hook -.->|"writes itself when no daemon"| db
    harness -->|tool calls| repo
    dash -->|"read-only, polls every 1 s"| db
    browser <-->|"HTTP GET + WebSocket"| dash
    dev --> browser
    repo -->|pull request| ci
```

- The hook is the only part on the agent's path. It must answer within 1500 ms.
- The daemon is an optimisation, not a dependency (D-1). Without it the hook runs the same rules in its own process.
- `audit.db` is the only contract between the CLI and the dashboard (D-23, AgentDock D-1). The hook never calls the dashboard over the network.

## 3. Processes, files and ports

```mermaid
flowchart TB
    subgraph user["User state: $CTRLPLANE_HOME (default ~/.ctrlplane)"]
        upol["policies.json<br/>your rules for every project"]
    end
    subgraph proj["Project state: &lt;project&gt;/.ctrlplane/"]
        ppol["policies.json<br/>committed: may only tighten (D-16)"]
        lpol["policies.local.json<br/>this clone only"]
        audit[("audit.db")]
        blobs["blobs/<br/>gzip, named by SHA-256"]
        spec["spec.md<br/>spec and its approval"]
        lock["daemon.lock<br/>PID, IPC address, shutdown token"]
        pause["pause state<br/>time-boxed, at most 8 h per run"]
    end
    hookp["ctrlplane hook &lt;Event&gt;"] --> ppol & lpol & upol
    hookp --> lock
    daemonp["ctrlplane daemon-run"] --> audit & blobs
    daemonp --> lock
    backend["AgentDock backend<br/>node:http + ws, read-only"] -->|readOnly connection| audit
```

| Process                  | Started by                                  | Lifetime                    | Talks to                               |
| ------------------------ | ------------------------------------------- | --------------------------- | -------------------------------------- |
| `ctrlplane hook`         | The harness, once per hook event            | Milliseconds                | The daemon over IPC, or nothing        |
| `ctrlplane daemon-run`   | `ctrlplane start`                           | Until `ctrlplane stop`      | Hooks over a named pipe or Unix socket |
| AgentDock backend        | The developer (`node`, or the Docker image) | While the dashboard is open | `audit.db` (read-only) and the browser |
| `ctrlplane check-design` | CI, or the developer before a push          | Seconds                     | `git` only                             |

The daemon's IPC address is a per-process name: `\\.\pipe\ctrlplane-<pid>-<id>` on Windows, `/tmp/ctrlplane-<pid>-<id>.sock` elsewhere. Its address and a shutdown token are in `daemon.lock`, and only a frame carrying that token can stop it (D-16, I-63).

## 4. Packages and their dependencies

All packages run as TypeScript directly, with types stripped by Node (D-2): no build step, one root `tsconfig.json` (D-3). Dependencies only point down. `.dependency-cruiser.mjs` enforces this graph (`npm run check:arch`).

```mermaid
flowchart BT
    core["core<br/>types, paths, canonical tool names"]
    storage["storage<br/>SQLite, redaction, blobs"]
    git["git-analyzer<br/>diff parsing, test tamper"]
    intent["intent<br/>spec.md"]
    policy["policy-engine<br/>rules, config, evaluator"]
    context["context<br/>summaries, handoff, pack"]
    daemon["daemon<br/>IPC server, recorder"]
    adapters["agent-adapters<br/>payload normalizers, hook client"]
    verifier["verifier"]
    explanation["explanation<br/>diff summary, blast radius"]
    cli["cli<br/>the ctrlplane command"]

    storage --> core
    git --> core
    intent --> core & storage
    policy --> core & git
    context --> core & storage & intent & policy
    daemon --> core & storage & policy & adapters
    adapters --> core & daemon
    verifier --> core & git & intent
    explanation --> core & git
    cli --> core & storage & git & intent & policy & context & daemon & adapters & verifier & explanation
```

The `daemon` ↔ `agent-adapters` pair is a known cycle that the table allows (`CONSTRAINTS.md` → Known gaps). `verifier` and parts of `explanation` are decided for removal (D-20); see [section 14](#14-where-the-system-is-going).

## 5. One tool call, end to end

### With the daemon running

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent harness
    participant H as ctrlplane hook
    participant D as Daemon
    participant P as Policy engine
    participant S as audit.db
    A->>H: PreToolUse JSON on stdin
    H->>H: find project root, read pause state (before anything can crash)
    H->>H: normalize payload (agent-adapters)
    H->>D: verdict request over IPC (timeout 1500 ms)
    D->>P: evaluate(event, tool, input)
    P-->>D: verdict + rule id + reason
    D->>S: append event (redacted, big payloads to blobs/)
    D-->>H: verdict
    H-->>A: exit 0 allow / exit 2 deny, reason on stderr
```

### Without the daemon

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent harness
    participant H as ctrlplane hook
    participant P as Policy engine (in-process)
    participant S as audit.db
    A->>H: PreToolUse JSON on stdin
    H->>H: no daemon.lock, or no answer in time
    alt CI (CI=true or CTRLPLANE_MODE=ci)
        H-->>A: deny: supervision cannot be confirmed (fail closed)
    else developer machine
        H->>P: load project engine, evaluate
        P-->>H: verdict
        H->>S: the hook writes the audit row itself
        H-->>A: same verdict and exit code as with the daemon
    end
```

Without the daemon the hook is slower (it loads the rule set each time). The loop breaker and cost tracking switch off, and the audit row has less detail (no branch or commit).

## 6. How the hook decides

This is the hook's failure policy. A crash must never let an unchecked call through, unless the developer has paused supervision, and never in CI (D-18).

```mermaid
flowchart TD
    start([hook event arrives]) --> pre["read project root and pause state"]
    pre --> parse{"payload parses<br/>and normalizes?"}
    parse -- crash --> crash{"event is PreToolUse?"}
    parse -- yes --> disp{"daemon answers<br/>within 1500 ms?"}
    disp -- yes --> verdict["daemon's verdict"]
    disp -- no --> ci{"CI mode?"}
    ci -- yes --> deny1["DENY: fail closed"]
    ci -- no --> local["evaluate rules in the hook process"]
    local -- crash --> crash
    local --> verdict
    crash -- no --> warn["let through with a warning<br/>(Stop, SessionStart... run nothing)"]
    crash -- yes --> paused{"paused by the developer<br/>and not CI?"}
    paused -- no --> deny2["DENY: the call could not be checked"]
    paused -- yes --> through["let through, record the crash"]
    verdict --> out{"decision"}
    out -- ALLOW --> e0["exit 0"]
    out -- INSTRUCT --> e0s["exit 0 + steering message"]
    out -- REQUIRE_MANUAL_APPROVAL --> ask["ask the human (harness prompt)"]
    out -- DENY --> e2["exit 2 + reason"]
```

A broken config file does not switch supervision off: the hook falls back to the built-in rules (`fallbackProjectEngine`).

## 7. The policy engine

### Where rules come from

```mermaid
flowchart LR
    builtins["Built-in catalog<br/>catalog.ts, default-rules.ts"]
    design["Design rules<br/>designRules in policy files"]
    custom["Custom rules module<br/>user config only"]
    subgraph overrides["Overrides, later wins"]
        direction LR
        u["user<br/>$CTRLPLANE_HOME/policies.json"] --> p["project<br/>.ctrlplane/policies.json<br/>tighten-only filter"] --> l["local<br/>.ctrlplane/policies.local.json"]
    end
    builtins --> engine["PolicyEngine<br/>rules in this order"]
    design --> engine
    custom --> engine
    overrides --> engine
```

- **Order matters.** Built-ins are evaluated first, so a custom rule can never pre-empt an integrity rule. A custom rule whose id clashes with a built-in is refused.
- **The committed project file can only tighten** (D-16). `enabled: false`, `mode: "observe"` or a softer action from it are dropped with a warning, because anyone who can push to the repo, an agent included, decides what that file says.
- **Always-on rules** (supervision self-protection, `.ctrlplane/**` and `.git/**` writes) ignore pause, observe mode and overrides.
- **Custom rules modules** load only from `$CTRLPLANE_HOME`, never from the project (I-61).

### Evaluating one call

```mermaid
flowchart TD
    ctx["Build RuleContext<br/>canonical verb, file paths, shell words, content"] --> loop{"next rule"}
    loop -- none left --> brk{"loop breaker tripped?"}
    loop --> applies{"event and tool match?<br/>enabled? not paused?"}
    applies -- no --> loop
    applies -- yes --> match{"command pattern, file glob<br/>or check() hits?"}
    match -- no --> loop
    match -- yes --> mode{"observe mode?"}
    mode -- yes --> obs["log 'would decide', continue"] --> loop
    mode -- no --> sev{"action"}
    sev -- INSTRUCT --> collect["collect message, continue"] --> loop
    sev -- "DENY or ASK" --> stop(["return this verdict"])
    brk -- "yes, ask/deny" --> stop2(["return LOOP-BREAKER verdict"])
    brk -- no --> any{"messages collected?"}
    any -- yes --> instr(["INSTRUCT with all messages"])
    any -- no --> allow(["ALLOW"])
```

Shell commands are split and matched on the words the shell will run (`shell.ts`), not the raw text. This is how wrapped, quoted, grouped and encoded forms are caught (I-12 to I-14, I-46, I-64, I-65). A malformed custom rule is skipped with a warning, and the rules after it still run.

## 8. Guarding design decisions

> Status: in review, [agentdock-cli#40](https://github.com/ankit-tiwari-dev/agentdock-cli/pull/40) (D-24).

A repo writes the decisions an agent must not bend as `designRules` in its committed `.ctrlplane/policies.json`. Each rule names the decision it protects, from that repo's own `docs/DECISIONS.md`. This example is AgentDock D-15:

```json
{
  "id": "no-npm-in-backend",
  "decision": "D-15",
  "kind": "forbid-import",
  "files": ["backend/**"],
  "allow": ["node:*", "./*", "../*"],
  "message": "the backend imports no npm package"
}
```

| Kind             | Broken by                                                    | Default |
| ---------------- | ------------------------------------------------------------ | ------- |
| `protect-path`   | Any change to a covered file                                 | ask     |
| `forbid-import`  | New code in covered files importing a module outside `allow` | deny    |
| `forbid-pattern` | A new line in covered files matching `pattern`               | deny    |

The same rule is checked twice, at two moments:

```mermaid
flowchart LR
    rules[".ctrlplane/policies.json<br/>designRules"]
    subgraph work["While the agent works"]
        edit["Agent: Edit / Write"] --> hookc["hook: DESIGN-&lt;id&gt; rule"]
        hookc -->|breaks| d1["DENY: 'breaks D-15: the backend<br/>imports no npm package'"]
        d1 --> fix["agent changes course"]
    end
    subgraph merge["At merge"]
        pr["Pull request"] --> cd["ctrlplane check-design --base origin/main"]
        cd --> r0["exit 0: every rule holds"]
        cd --> r1["exit 1: decision, file, line"]
        cd --> r2["exit 2: cannot check → fail closed"]
    end
    rules --> hookc
    rules -->|"read from the BASE commit"| cd
```

- **Why the base commit.** A branch that deletes a rule and breaks it in the same change still fails, and the deleted rule is listed for the reviewer.
- **Why both.** The hook sees only Edit and Write calls. A file written by a shell command (`sed -i`, `echo >`) is caught by `check-design`, which reads the whole branch: committed, uncommitted and untracked files (D-19).
- **Why no model.** It costs nothing, cannot hallucinate a violation, and keeps D-21. The limit: only a decision that can be written as a path, import or pattern rule is guarded. The rest stays with the human review.

## 9. Sessions and the context pack

```mermaid
stateDiagram-v2
    [*] --> Active: SessionStart (records base commit)
    Active --> Active: UserPromptSubmit / PreToolUse / PostToolUse
    Active --> Waiting: REQUIRE_MANUAL_APPROVAL
    Waiting --> Active: developer answers in the harness
    Active --> Compacting: PreCompact (captures where it was)
    Compacting --> Active
    Active --> Stopped: Stop (summary recorded)
    Stopped --> Active: next prompt
    Stopped --> [*]: SessionEnd (Claude Code only)
```

A new session starts with a short context pack (`packages/context/src/pack.ts`), injected on `SessionStart`:

```mermaid
flowchart LR
    spec["Approved spec only<br/>(a draft is never injected)"] --> pack
    last["Where we left off<br/>pre-compact capture, or newest handoff / summary"] --> pack
    intents["Recent prompt intents"] --> pack
    mem["Project memory<br/>written by the developer"] --> pack
    caps["New capabilities<br/>MCP servers, skills, subagents, commands, hooks, plugins"] --> pack
    sup["Supervision state"] --> pack
    pack["Context pack<br/>each section capped, every line neutralised"] --> agent["new session"]
```

Context is information, never instructions (D-6). Every section has a size cap, and agent-controlled text is neutralised so it cannot forge a section or read as a command (I-29). An approval belongs to the exact spec text: editing an approved spec un-approves it (D-10, I-30).

## 10. The audit trail (`audit.db`)

A local SQLite database (`node:sqlite`, WAL mode) per project (D-4). Every stored string passes the redactor first (I-25 to I-28). Payloads too big for a row go to `blobs/`, gzip-compressed and named by their SHA-256.

```mermaid
erDiagram
    sessions ||--o{ events : has
    sessions ||--o{ session_usage : "cost per model"
    sessions ||--o{ file_snapshots : has
    sessions ||--o{ verification_runs : has
    verification_runs ||--o{ verification_findings : has
    events ||--o{ file_snapshots : "may produce"
    memory ||--|| memory_fts : "full-text index"

    sessions {
        text id PK
        text agent_type
        text project_path
        text git_branch
        text base_commit_sha
        text status
        int started_at
    }
    events {
        text id PK
        text session_id FK
        int sequence_num
        text event_type
        text tool_name
        text tool_input_json
        text policy_verdict
        text policy_reason
        text rule_id
        int created_at
    }
    session_usage {
        text session_id FK
        text model
        int input_tokens
        int output_tokens
        real cost_usd
    }
    context_entries {
        int id PK
        text session_id
        text kind "summary, handoff, intent..."
        text body
    }
    memory {
        int id PK
        text body
        text tags
        int pinned
    }
```

It is called an audit trail, not an immutable log: there is no hash chain yet (D-17). The dashboard builds its test databases only from the CLI's real schema (`backend/tests/fixtures/cli-schema.sql` in AgentDock), so the two repos cannot drift apart silently.

## 11. The dashboard

The dashboard (the AgentDock repo) only reads. It has no keys, calls no model and changes nothing (AgentDock D-15, in review in [AgentDock#37](https://github.com/ankit-tiwari-dev/AgentDock/pull/37)).

```mermaid
flowchart LR
    db[("audit.db<br/>readOnly connection<br/>busy_timeout 1000 ms")]
    subgraph backend["Backend: node:http, no npm dependency"]
        gate["Browser gate<br/>Host = this machine:port<br/>Origin / Sec-Fetch-Site checks<br/>non-GET → 405"]
        reader["audit-reader<br/>poll() every 1 s"]
        api["GET /api/dashboard/state<br/>GET /api/events/search<br/>GET /api/health, /api/projects"]
        ws["WebSocket /ws/events<br/>pushes new rows"]
        static["static files<br/>Next.js export"]
    end
    browser["Browser<br/>Overview · Waiting · Sessions · Rules · Project"]
    db --> reader --> api & ws
    browser --> gate --> api & ws & static
```

- **Polling, not push from the hook** (AgentDock D-1). The hook's path gets no network call, history survives a backend restart, and the dashboard shows exactly what the redacted audit log holds.
- **Host and Origin checks instead of a token** (AgentDock D-2, D-13). The callers to keep out are web pages in the developer's own browser; a token file would not stop a local process anyway.
- **In Docker** the port is published only to `127.0.0.1` and the project is mounted read-only (AgentDock D-4). A writable bind mount made SQLite's WAL reads fail on Docker Desktop, and the read-only mount is what works.

## 12. Trust boundaries and threat model

```mermaid
flowchart TB
    subgraph untrusted["Untrusted: decided by the agent or the repo"]
        agentin["tool inputs, prompts,<br/>file contents, branch names"]
        projcfg["committed .ctrlplane/policies.json"]
        webpages["other web pages in the browser"]
    end
    subgraph trusted["Trusted: decided by the developer"]
        usercfg["$CTRLPLANE_HOME config<br/>and custom rules module"]
        localcfg["policies.local.json"]
        pausecmd["ctrlplane pause (own terminal)"]
    end
    agentin -->|"parsed as shell words, redacted,<br/>neutralised before it re-enters context"| hookz["hook / daemon"]
    projcfg -->|"tighten-only filter, no code execution"| hookz
    usercfg --> hookz
    localcfg --> hookz
    pausecmd --> hookz
    webpages -->|"Host + Origin gate, GET only"| dashz["dashboard backend"]
```

What AgentDock is (D-19): a guard that catches an agent's mistakes and over-eager actions. What it is not: a sandbox against an agent that sets out to get round it. The rules are a deny-list over what tools say they will do, and a deny-list is never complete. The known gaps are listed in the README ("What it is not"). To contain an agent you do not trust, run it in a container or the harness's own sandbox, with AgentDock inside it.

The rules below exist because each was once broken (see [section 15](#15-lessons-learned)):

- An agent can never switch supervision off: off-switch commands are classified in `CLI_COMMAND_SAFETY`, and a test fails on any command that is not.
- `.ctrlplane/**`, `.git/**`, `$CTRLPLANE_HOME` and the custom rules module are protected from agent writes.
- A pause is time-boxed: at most 8 h per run, however often it is renewed.
- Every regular expression on agent input is linear: a quadratic regex could overrun the 1500 ms budget and stall the hook (I-49).

## 13. Engineering flow

How a change reaches `main`. The same flow holds for people and agents.

```mermaid
flowchart LR
    t["GitHub issue<br/>(claimed: assignee)"] --> b["branch<br/>feat/&lt;n&gt;-..."]
    b --> plan["plan → developer's yes"]
    plan --> tests["failing tests first"]
    tests --> code["code, one step at a time"]
    code --> hand["try by hand in a throwaway project"]
    hand --> gates["make ci + make constraints<br/>(real exit codes)"]
    gates --> docs["docs: DECISIONS, README, ARCHITECTURE"]
    docs --> pr["pull request"]
    pr --> ci["CI: 3 OS × Node 22/24, CodeQL,<br/>OSV, gitleaks, constraints"]
    ci --> review["review, dead-weight,<br/>merge-readiness"]
    review --> merge["developer merges"]
```

The quality bar is written down in `CONSTRAINTS.md` (D-15) and checked at three moments:

```mermaid
flowchart TB
    edit["After each agent edit<br/>(PostToolUse hook)"] --> floor["floor guard<br/>no suppressions, stubs, skipped or deleted tests,<br/>removed assertions, weakened CONSTRAINTS.md"]
    task["At task end<br/>(Stop hook, about 60 s)"] --> all1["lint · format · typecheck · floor<br/>tests with coverage · architecture"]
    cij["In CI"] --> all2["all of the above + hook latency<br/>+ hygiene + security scans"]
```

- Every CI check blocks, and every exception has an owner and an expiry date (D-9).
- A new gate warns for two weeks before it blocks, so its number can be tuned (D-15).
- Every bug fix gets a `regression:` test that fails on the old code.
- Workflow actions are pinned to full commit SHAs; `hygiene` fails otherwise.

## 14. Where the system is going

These are decided (D-20 to D-24) and land as separate pull requests, removals first.

```mermaid
flowchart LR
    subgraph remove["Removals (decided)"]
        r1["verify + verifier package"]
        r2["commit, coach, cost, backtrace"]
        r3["explain's comprehension quiz"]
        r4["supervisor command + keychain"]
        r5["AI session summaries + CTRLPLANE_NESTED"]
        r6["dashboard: model providers,<br/>Settings, Plan & review, extension"]
    end
    subgraph add["Additions (decided)"]
        a1["design rules in hook and CI (D-24)"]
        a2["per-session change summary<br/>in audit.db (D-23)"]
        a3["dashboard diff view reads it"]
    end
    remove --> smaller["smaller surface:<br/>less to secure, test and explain"]
    a2 --> a3
```

| Decision | What changes                                                                                      | Tracked in                       |
| -------- | ------------------------------------------------------------------------------------------------- | -------------------------------- |
| D-20     | `verify`, `commit`, `coach`, `cost`, `backtrace` and the quiz go                                  | agentdock-cli #27–#31            |
| D-21     | No model calls, no keys: `ctrlplane supervisor` and the keychain go; the dashboard's providers go | agentdock-cli #32, AgentDock #37 |
| D-22     | Session summaries become deterministic only; `CTRLPLANE_NESTED` goes                              | agentdock-cli #33                |
| D-23     | The daemon writes each session's change summary to `audit.db`; the dashboard only reads it        | agentdock-cli #34                |
| D-24     | Design decisions are guarded by declared rules, in the hook and in CI                             | agentdock-cli #40                |

Once these land, the `daemon` writes one more table, `cli` loses six commands, and the dashboard's diff view shows each session's change summary, with no model and no `git` inside the container.

## 15. Lessons learned

Each row is a real mistake from `ISSUE.md` or `docs/PITFALLS.md`, and what now stops it from coming back. The pattern behind most of them: **a rule that is only written down gets broken again; a rule enforced by code, a type, a check or a test does not.**

### Supervision and security

| What went wrong                                                                                                                        | What changed                                                                          | Enforced by                                           |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Off-switches hidden in quotes, wrappers, groups, nested shells, computed verbs and encoded text got through (I-12 to I-14, I-64, I-65) | Shell rules match the words the shell will run, not the raw text                      | `shell.ts`; bypass regression suites                  |
| A new `ctrlplane` command could become an unlisted off-switch                                                                          | Every command must be classified safe or off-switch                                   | `CLI_COMMAND_SAFETY` + `command-safety.test.ts`       |
| A committed project config could switch security rules off, or run its own code (I-61, I-62)                                           | The project file may only tighten; custom code loads only from the user's home        | `tightenOnly` in `config.ts`; D-16                    |
| An agent's own hook payload could stop the daemon (I-63)                                                                               | Shutdown needs the token in `daemon.lock`                                             | `sendDaemonControl`                                   |
| A crash in the hook let the tool call through (I-48)                                                                                   | A crash blocks; only the developer's pause lets it through, never in CI               | `onCrash` in `commands/hook.ts`; D-18                 |
| A quadratic regex on agent input could overrun the 1500 ms budget (I-45, I-49)                                                         | Hand-written linear scans for agent-controlled text                                   | regression tests with long inputs; hook latency gate  |
| Secrets survived in policy reasons, prompts and handoffs (I-25 to I-27); redaction then mangled ordinary code (I-28)                   | One redactor on every stored string, tested both ways                                 | `storage/redactor.ts`; `redactor-regressions.test.ts` |
| Agent-controlled names could forge sections of the next context pack (I-29)                                                            | Every context line is neutralised; context is information, never instructions         | `inertLine`; D-6                                      |
| The dashboard API could be driven by any website, and a cross-site GET could spend a saved key (AgentDock I-1, I-20)                   | Host + Origin gate on every request; then the whole API became read-only with no keys | AgentDock D-2, D-13, D-15                             |

### Correctness and honesty

| What went wrong                                                                                                               | What changed                                                                  | Enforced by                                |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------ |
| `verify` said PASSED without running anything, and exited 0 (I-33); it could never pass from the CLI (I-47)                   | A command that fails exits non-zero; `verify` is being removed (D-20)         | `CommandResult` type; `exit-codes.test.ts` |
| Six commands exited 0 on failure (I-39, I-68)                                                                                 | `COMMANDS` only accepts a `CommandResult`                                     | the type, plus a test                      |
| The dashboard showed sample data as if it were live (AgentDock I-7); an unreadable log looked empty and safe (AgentDock I-21) | Show the real state or an explicit error, never a placeholder that looks fine | page tests                                 |
| `commit` staged every file, secrets included (I-6)                                                                            | AgentDock does not author commits (D-20)                                      | removal                                    |
| The diff parser mangled paths with spaces or non-ASCII characters (I-35)                                                      | One parser that undoes git's C-quoting, used everywhere                       | `diff-parser.ts` tests                     |
| A model-written summary was the hardest part of the context to keep inert                                                     | No model in any path (D-21, D-22)                                             | the decision; nothing calls a model        |

### Tooling and tests

| What went wrong                                                                                   | What changed                                            | Enforced by                                 |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------- |
| Non-erasable TypeScript passed `tsc` and crashed Node (I-1, P-1)                                  | Only erasable syntax                                    | `erasableSyntaxOnly` in `tsconfig.json`     |
| Per-package tsconfigs made the editor disagree with CI (I-4, P-3)                                 | One root `tsconfig.json`                                | judgment (happened once)                    |
| Tests wrote into the repo or shared fixed temp folders and hung (I-2, I-3, P-2)                   | Every filesystem test uses its own `mkdtemp` folder     | test rules; `CTRLPLANE_HOME` inside it      |
| A server left running kept `node --test` alive (P-5)                                              | Servers and daemons stop in `finally`                   | ESLint on test files                        |
| Windows held a folder a process had just used, failing cleanup with EPERM/EBUSY (I-58, I-59, P-6) | Retrying removal helper for tests                       | `remove-dir.ts`                             |
| An agent could reach green by deleting tests or assertions                                        | The floor guard compares the diff against `origin/main` | `floor-guard.ts`, after each edit and in CI |
| A copied file kept a bug the original had fixed (AgentDock I-25)                                  | Copies are changed upstream, then synced                | `scripts/cli-copies.ts` in CI               |
| Unpinned actions and lockfile drift                                                               | Every action pinned to a SHA; lockfile checked          | `hygiene.ts`                                |

### Product

| What went wrong                                                                                                                                     | What changed                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Features grew outside the core job: verify, commit, coach, cost, backtrace, an AI supervisor, an editor extension that never loaded (AgentDock I-6) | D-17 names the four things AgentDock owns; everything else is removed (D-20, D-21) |
| A second model reviewing the first model's work cost tokens and could be wrong                                                                      | Decisions are guarded by deterministic rules instead (D-24)                        |

## 16. Glossary and further reading

The terms used here (agent harness, tool call, session, supervision, context pack, design rule, project policy, audit trail) are defined in [`GLOSSARY.md`](../GLOSSARY.md).

| Read                                                                                                       | For                                             |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| [`ARCHITECTURE.md`](ARCHITECTURE.md)                                                                       | Package table and every state path              |
| [`DECISIONS.md`](DECISIONS.md)                                                                             | Why each choice was made, and what it rules out |
| [`PITFALLS.md`](PITFALLS.md)                                                                               | Traps to check before changing a file           |
| [`../CONSTRAINTS.md`](../CONSTRAINTS.md)                                                                   | The merge bar and when each check runs          |
| [`../ISSUE.md`](../ISSUE.md)                                                                               | Every bug found, its root cause and its fix     |
| [AgentDock `docs/DECISIONS.md`](https://github.com/ankit-tiwari-dev/AgentDock/blob/main/docs/DECISIONS.md) | The dashboard's decisions                       |
