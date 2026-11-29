# AgentDock

AgentDock supervises AI coding agents that other programs run: it judges each tool call before it happens, keeps the record of what happened, and carries context from one session to the next.

## Language

**Agent**:
The AI model working inside an agent harness, whose tool calls AgentDock judges.
_Avoid_: bot, assistant

**Agent harness**:
The program that runs an agent and carries out its tool calls, such as Claude Code, Codex or OpenCode. AgentDock is never one.
_Avoid_: runner, orchestrator, executor

**Tool call**:
One action an agent asks its harness to perform, such as running a command or editing a file.
_Avoid_: action, operation, request

**Session**:
One run of an agent in a harness, from its start to its end, as the harness reports it.
_Avoid_: run, conversation, job

**Supervision**:
AgentDock judging an agent's tool calls and recording them, without running the agent.
_Avoid_: orchestration, execution, control plane, sandbox, security boundary

**Context pack**:
The short background a new session starts with: the approved spec, recent intents, session summaries, handoff notes and project memory. It is information, never instructions.
_Avoid_: system prompt, instructions, memory dump

**Session summary**:
A short account of what a session did, built only from its audit trail.
_Avoid_: recap, AI summary

**Handoff note**:
A note left for the next session about where the work stands.
_Avoid_: summary, todo

**Blast radius**:
The exported symbols and files a change touches, and what depends on them.
_Avoid_: impact analysis, risk score

**Change summary**:
What changed in the repository while a session ran, file by file, each marked as touched by the session or changed in the window by something else.
_Avoid_: agent diff, patch

**Audit trail**:
The local record of every tool call AgentDock saw and the verdict it gave, kept per project.
_Avoid_: immutable log, ledger

**Design rule**:
A decision the project made, written in its project policy as a check on which files it covers and what a change to them may not do (D-24).
_Avoid_: architecture rule, lint rule

**Supervisor**:
Layer 2 of supervision (D-25): a model the developer chose, run through their own harness CLI, that refines a task, judges a delegable ask, answers the agent's code-level questions and checks the finished work. It never writes code and never overrides a rule's deny.
_Avoid_: AI reviewer, copilot, the daemon (that is the supervisor process of Layer 1)

**Project policy**:
The rule settings committed with a repository, shared by everyone who clones it; they can only make supervision stricter.
_Avoid_: team policy, org policy
