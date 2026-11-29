import type { AgentHookPayload } from "../../core/src/index.ts";
import type { StorageEngine } from "../../storage/src/index.ts";
import { diffCapabilities, renderCapabilities, scanCapabilities, type Capability } from "./capabilities.ts";
import { cleanPrompt } from "./intent.ts";
import { digestSession, isEmptyDigest, renderDigest } from "./summary.ts";

export interface RecorderOptions {
  home?: string;
}

/**
 * Turns hook events into context entries, synchronously before the hook returns. Summaries come only from
 * the audit trail (D-22).
 */
export class ContextRecorder {
  private storage: StorageEngine;
  private projectRoot: string;
  private options: RecorderOptions;

  constructor(storage: StorageEngine, projectRoot: string, options: RecorderOptions = {}) {
    this.storage = storage;
    this.projectRoot = projectRoot;
    this.options = options;
  }

  public record(payload: AgentHookPayload, sessionId: string): void {
    switch (payload.hookEventName) {
      case "UserPromptSubmit": {
        const text = cleanPrompt(payload.prompt);
        if (text) this.storage.addContextEntry({ sessionId, kind: "intent", body: text });
        return;
      }
      case "SessionStart":
        this.snapshotCapabilities(sessionId);
        return;
      case "Stop":
        this.writeSummary(sessionId, "summary");
        return;
      case "PreCompact":
        this.writeSummary(sessionId, "compact");
        return;
      case "SessionEnd":
        this.writeSummary(sessionId, "summary");
        return;
      default:
        return;
    }
  }

  private writeSummary(sessionId: string, kind: "summary" | "compact"): void {
    const digest = digestSession(sessionId, this.storage.listEventsForSession(sessionId), this.projectRoot);
    if (isEmptyDigest(digest)) return;
    const text = renderDigest(digest);
    this.storage.replaceContextEntry({
      sessionId,
      kind,
      body: text,
      meta: { toolCalls: digest.toolCalls, filesChanged: digest.filesChanged },
    });
  }

  /** Stores the capability list only when it changed, with what was added since the previous snapshot. */
  private snapshotCapabilities(sessionId: string): void {
    const current = scanCapabilities(this.projectRoot, this.options.home);
    const last = this.storage.listContextEntries("capabilities", { limit: 1 })[0];
    const previous = (last?.meta?.items as Capability[] | undefined) ?? null;
    const { added, removed } = previous ? diffCapabilities(previous, current) : { added: [], removed: [] };
    if (previous && !added.length && !removed.length) return;
    this.storage.addContextEntry({
      sessionId,
      kind: "capabilities",
      body: renderCapabilities(current),
      meta: { items: current, added, removed, first: !previous },
    });
  }
}
