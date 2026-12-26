import {
  isPersistentActiveClockStatus,
  isPersistentTerminalStatus,
  type OrchestrationV2ProviderCapabilities,
  type PersistentModeCheckpoint,
  type PersistentModeEngine,
  type PersistentModePlanItem,
  type PersistentModePlanItemStatus,
  type PersistentModeProviderCompatibility,
  type PersistentModeSession,
} from "@t3tools/contracts";

export const PERSISTENT_STATUS_COMPLETE_MARKER = "[PERSISTENT_STATUS: COMPLETE]";
export const PERSISTENT_STATUS_BLOCKED_MARKER = "[PERSISTENT_STATUS: BLOCKED]";
export const PERSISTENT_STATUS_CONTINUE_MARKER = "[PERSISTENT_STATUS: CONTINUE]";

const MAX_COMPACTION_SUMMARY_CHARS = 4_000;
const MAX_STORED_CHECKPOINTS = 64;
const MAX_USER_INSTRUCTIONS = 24;
const BASE_RETRY_BACKOFF_MS = 5_000;
const MAX_RETRY_BACKOFF_MS = 120_000;

export type PersistentTerminalSignal = "complete" | "blocked" | "continue";

const TERMINAL_STATUS_TAG_RE =
  /<persistence_status>\s*(CONTINUE|DONE|BLOCKED)\s*<\/persistence_status>[ \t]*(?::?[ \t]*([^\n\r]*))?/gi;

export function stripCodeFencesForStatusParsing(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ");
}

export interface ParsedTerminalPersistenceStatus {
  readonly signal: PersistentTerminalSignal | null;
  readonly blockerReason: string | null;
  readonly malformed: boolean;
  readonly matchedTagCount: number;
  readonly source: "xml_tag" | "legacy_marker" | "none";
}

export function parseTerminalPersistenceStatus(text: string): ParsedTerminalPersistenceStatus {
  const sanitized = stripCodeFencesForStatusParsing(text);
  const matches = [...sanitized.matchAll(TERMINAL_STATUS_TAG_RE)].map((match) => {
    const raw = (match[1] ?? "").toUpperCase();
    const signal: PersistentTerminalSignal =
      raw === "DONE" ? "complete" : raw === "BLOCKED" ? "blocked" : "continue";
    const trailing = (match[2] ?? "").trim();
    return { signal, trailing };
  });

  if (matches.length === 1) {
    const only = matches[0]!;
    return {
      signal: only.signal,
      blockerReason:
        only.signal === "blocked" ? only.trailing || "Unrecoverable blocker reported." : null,
      malformed: false,
      matchedTagCount: 1,
      source: "xml_tag",
    };
  }

  if (matches.length > 1) {
    const signals = new Set(matches.map((m) => m.signal));
    return {
      signal: null,
      blockerReason: signals.has("blocked")
        ? matches.find((m) => m.signal === "blocked")?.trailing ||
          "Malformed persistence status tags."
        : "Malformed persistence status tags.",
      malformed: true,
      matchedTagCount: matches.length,
      source: "xml_tag",
    };
  }

  const legacy = sanitized;
  const hasCompleteMarker = legacy.includes(PERSISTENT_STATUS_COMPLETE_MARKER);
  const hasBlockedMarker = legacy.includes(PERSISTENT_STATUS_BLOCKED_MARKER);
  const hasContinueMarker = legacy.includes(PERSISTENT_STATUS_CONTINUE_MARKER);
  const markerCount = [hasCompleteMarker, hasBlockedMarker, hasContinueMarker].filter(
    Boolean,
  ).length;

  if (markerCount > 1) {
    return {
      signal: null,
      blockerReason: "Contradictory legacy persistence status markers.",
      malformed: true,
      matchedTagCount: markerCount,
      source: "legacy_marker",
    };
  }
  if (hasBlockedMarker) {
    const afterMarker = legacy.slice(
      legacy.indexOf(PERSISTENT_STATUS_BLOCKED_MARKER) + PERSISTENT_STATUS_BLOCKED_MARKER.length,
    );
    const reason = afterMarker.split(/\r?\n/)[0]?.trim() || "Unrecoverable blocker reported.";
    return {
      signal: "blocked",
      blockerReason: reason,
      malformed: false,
      matchedTagCount: 1,
      source: "legacy_marker",
    };
  }
  if (hasCompleteMarker) {
    return {
      signal: "complete",
      blockerReason: null,
      malformed: false,
      matchedTagCount: 1,
      source: "legacy_marker",
    };
  }
  if (hasContinueMarker) {
    return {
      signal: "continue",
      blockerReason: null,
      malformed: false,
      matchedTagCount: 1,
      source: "legacy_marker",
    };
  }

  return {
    signal: null,
    blockerReason: null,
    malformed: false,
    matchedTagCount: 0,
    source: "none",
  };
}

export function computeContinuationFingerprint(input: {
  readonly objective: string;
  readonly remainingTitles: ReadonlyArray<string>;
  readonly lastError: string | null;
  readonly verificationSummary: string | null;
  readonly status: string;
}): string {
  const normalized = [
    input.status,
    input.objective.trim().toLowerCase(),
    input.lastError?.trim().toLowerCase() ?? "",
    input.verificationSummary?.trim().toLowerCase() ?? "",
    ...input.remainingTitles.map((t) => t.trim().toLowerCase()),
  ]
    .join("|")
    .replace(/\s+/g, " ")
    .slice(0, 4000);
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Assess provider compatibility honestly from driver kind and adapter capabilities. */
export function assessPersistentModeCompatibility(
  driver: string,
  capabilities?: OrchestrationV2ProviderCapabilities | null,
): PersistentModeProviderCompatibility {
  const normalized = driver.trim().toLowerCase();

  if (capabilities) {
    const supportsContinuation = capabilities.turns.emitsTurnCompleted;
    const supportsApprovals =
      capabilities.approvals.supportsCommandApproval ||
      capabilities.approvals.supportsFileChangeApproval ||
      capabilities.approvals.supportsApplyPatchApproval;
    const supportsSubagents = capabilities.subagents.supportsSubagents;
    const supportsCompaction =
      capabilities.context.canConsumeHandoffSummaries ||
      capabilities.context.supportsDeltaHandoff ||
      capabilities.context.supportsFullThreadHandoff ||
      capabilities.context.acceptsSyntheticUserContext;
    const supportsNativeGoal =
      normalized === "codex" || normalized === "claudeagent" || normalized === "claude";

    if (!supportsContinuation) {
      return {
        driver,
        level: "unsupported",
        supportsContinuation: false,
        supportsApprovals,
        supportsSubagents,
        supportsCompaction,
        supportsNativeGoal,
        notes:
          "This provider does not emit reliable turn-completion signals for automatic continuation.",
      };
    }

    const isFull = supportsApprovals && supportsSubagents && supportsCompaction;
    if (isFull) {
      return {
        driver,
        level: "full",
        supportsContinuation: true,
        supportsApprovals,
        supportsSubagents,
        supportsCompaction,
        supportsNativeGoal,
        notes: supportsNativeGoal
          ? "Full persistent orchestration with approvals, subagents, compaction, and native goal synergy."
          : "Full harness-level persistent orchestration with approvals, subagents, and compaction.",
      };
    }

    if (supportsCompaction) {
      return {
        driver,
        level: "continuation",
        supportsContinuation: true,
        supportsApprovals,
        supportsSubagents,
        supportsCompaction,
        supportsNativeGoal,
        notes:
          normalized === "groq"
            ? "Text-chat continuation supported via harness state & compaction. No tool execution, approvals, or subagents."
            : "Harness-level continuation and compaction supported; some native capabilities (approvals/subagents) are unavailable.",
      };
    }

    return {
      driver,
      level: "limited",
      supportsContinuation: true,
      supportsApprovals,
      supportsSubagents,
      supportsCompaction,
      supportsNativeGoal,
      notes: "Basic turn-by-turn continuation only; context compaction is limited.",
    };
  }

  // Fallback compatibility table when adapter capabilities are not yet loaded.
  if (normalized === "codex") {
    return {
      driver,
      level: "full",
      supportsContinuation: true,
      supportsApprovals: true,
      supportsSubagents: true,
      supportsCompaction: true,
      supportsNativeGoal: true,
      notes: "Full harness-level persistent orchestration with native goal synergy.",
    };
  }
  if (normalized === "claudeagent" || normalized === "claude") {
    return {
      driver,
      level: "full",
      supportsContinuation: true,
      supportsApprovals: true,
      supportsSubagents: true,
      supportsCompaction: true,
      supportsNativeGoal: true,
      notes:
        "Full harness-level persistent orchestration with approvals, subagents, and compaction.",
    };
  }
  if (
    normalized === "opencode" ||
    normalized === "cursor" ||
    normalized === "antigravity" ||
    normalized === "kiro" ||
    normalized === "pi" ||
    normalized === "muse" ||
    normalized === "fx"
  ) {
    return {
      driver,
      level: "continuation",
      supportsContinuation: true,
      supportsApprovals: true,
      supportsSubagents: false,
      supportsCompaction: true,
      supportsNativeGoal: false,
      notes:
        "Harness-level persistent continuation supported; capability details refine once connected.",
    };
  }
  if (
    normalized === "groq" ||
    normalized === "nvidia" ||
    normalized === "local" ||
    normalized === "ollama" ||
    normalized === "lmstudio"
  ) {
    return {
      driver,
      level: "continuation",
      supportsContinuation: true,
      supportsApprovals: false,
      supportsSubagents: false,
      supportsCompaction: true,
      supportsNativeGoal: false,
      notes:
        "Chat-completion continuation via harness state. Tool approvals and subagents depend on provider adapter.",
    };
  }
  return {
    driver,
    level: "limited",
    supportsContinuation: true,
    supportsApprovals: false,
    supportsSubagents: false,
    supportsCompaction: true,
    supportsNativeGoal: false,
    notes: "Compatibility will be confirmed once the provider adapter connects.",
  };
}

/** Freeze active elapsed time into `activeElapsedMs` and clear `activeStartedAt`. */
export function pauseActiveClock(
  session: PersistentModeSession,
  nowMs: number,
): { readonly activeElapsedMs: number; readonly activeStartedAt: null } {
  const base = Math.max(0, session.activeElapsedMs);
  if (!isPersistentActiveClockStatus(session.status) || session.activeStartedAt === null) {
    return { activeElapsedMs: base, activeStartedAt: null };
  }
  const startedMs = Date.parse(session.activeStartedAt);
  if (!Number.isFinite(startedMs)) {
    return { activeElapsedMs: base, activeStartedAt: null };
  }
  return {
    activeElapsedMs: base + Math.max(0, nowMs - startedMs),
    activeStartedAt: null,
  };
}

/** Remaining active runtime budget in ms, or null if Unlimited. */
export function remainingRuntimeMs(
  session: Pick<PersistentModeSession, "activeElapsedMs" | "activeStartedAt" | "status" | "config">,
  nowMs: number,
): number | null {
  const max = session.config.maxRuntimeMs;
  if (max === null) return null;
  const startedMs =
    isPersistentActiveClockStatus(session.status) && session.activeStartedAt !== null
      ? Date.parse(session.activeStartedAt)
      : NaN;
  const elapsed =
    Math.max(0, session.activeElapsedMs) +
    (Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0);
  return Math.max(0, max - elapsed);
}

/** Whether the active execution time has reached or exceeded the configured maximum runtime. */
export function isRuntimeLimitReached(
  session: Pick<PersistentModeSession, "activeElapsedMs" | "activeStartedAt" | "status" | "config">,
  nowMs: number,
): boolean {
  const remaining = remainingRuntimeMs(session, nowMs);
  return remaining !== null && remaining <= 0;
}

/** Deterministic lightweight fingerprint for stagnation detection. */
export function computeOutputFingerprint(text: string): string {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 2_000);
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Bounded exponential backoff for transient provider failures and rate limits. */
export function computeRetryBackoffMs(
  consecutiveFailures: number,
  options?: { readonly rateLimited?: boolean; readonly retryAfterMs?: number | null },
): number {
  if (
    options?.retryAfterMs !== undefined &&
    options.retryAfterMs !== null &&
    Number.isFinite(options.retryAfterMs) &&
    options.retryAfterMs > 0
  ) {
    return Math.min(options.retryAfterMs, 15 * 60 * 1000);
  }
  const base = options?.rateLimited ? 30_000 : BASE_RETRY_BACKOFF_MS;
  const exponent = Math.max(0, Math.min(consecutiveFailures - 1, 6));
  return Math.min(
    base * 2 ** exponent,
    options?.rateLimited ? 10 * 60 * 1000 : MAX_RETRY_BACKOFF_MS,
  );
}

export interface PersistentTurnOutcome {
  readonly signal: "complete" | "blocked" | "continue";
  readonly updatedPlan: ReadonlyArray<PersistentModePlanItem>;
  readonly blockerReason: string | null;
  readonly verificationSummary: string | null;
  readonly summary: string;
  readonly statusSource: ParsedTerminalPersistenceStatus["source"];
  readonly malformedStatus: boolean;
}

const PLAN_LINE_RE = /^\s*[-*]\s*\[([ xX~/!-])\]\s+(.+)$/;

function parsePlanStatusChar(marker: string): PersistentModePlanItemStatus {
  switch (marker) {
    case "x":
    case "X":
      return "completed";
    case "~":
    case "/":
      return "in_progress";
    case "!":
    case "-":
      return "blocked";
    default:
      return "pending";
  }
}

/** Extract optional [PERSISTENT_PLAN] checklist items from assistant output. */
export function extractPlanUpdates(
  text: string,
  currentPlan: ReadonlyArray<PersistentModePlanItem>,
): ReadonlyArray<PersistentModePlanItem> {
  const blockMatch = text.match(/\[PERSISTENT_PLAN\]([\s\S]*?)(?:\[\/PERSISTENT_PLAN\]|$)/i);
  if (!blockMatch?.[1]) return currentPlan;
  const lines = blockMatch[1].split(/\r?\n/);
  const parsed: PersistentModePlanItem[] = [];
  let index = 0;
  for (const line of lines) {
    const match = line.match(PLAN_LINE_RE);
    if (!match?.[1] || !match[2]) continue;
    const title = match[2].trim();
    if (!title) continue;
    index += 1;
    parsed.push({ id: `plan-${index}`, title, status: parsePlanStatusChar(match[1]) });
  }
  return parsed.length > 0 ? parsed : currentPlan;
}

/** Evaluate an assistant turn's output to decide completion, verification, blocker, or continuation. */
export function evaluatePersistentTurnOutcome(
  assistantText: string,
  currentPlan: ReadonlyArray<PersistentModePlanItem>,
): PersistentTurnOutcome {
  const trimmed = assistantText.trim();
  const updatedPlan = extractPlanUpdates(trimmed, currentPlan);
  const summary = trimmed.replace(/\s+/g, " ").slice(0, 320) || "Completed iteration.";
  const verificationMatch = trimmed.match(/\[PERSISTENT_VERIFICATION:\s*([^\]]+)\]/i);
  const verificationSummary = verificationMatch?.[1]?.trim() || null;
  const status = parseTerminalPersistenceStatus(trimmed);
  if (status.malformed) {
    return {
      signal: "continue",
      updatedPlan,
      blockerReason: status.blockerReason,
      verificationSummary,
      summary: `Malformed persistence status: ${summary}`,
      statusSource: status.source,
      malformedStatus: true,
    };
  }
  if (status.signal === "blocked") {
    return {
      signal: "blocked",
      updatedPlan,
      blockerReason: status.blockerReason ?? "Unrecoverable blocker reported.",
      verificationSummary,
      summary,
      statusSource: status.source,
      malformedStatus: false,
    };
  }
  if (status.signal === "complete") {
    return {
      signal: "complete",
      updatedPlan: updatedPlan.map((item) =>
        item.status === "pending" || item.status === "in_progress"
          ? { ...item, status: "completed" as const }
          : item,
      ),
      blockerReason: null,
      verificationSummary,
      summary,
      statusSource: status.source,
      malformedStatus: false,
    };
  }
  if (status.signal === "continue") {
    return {
      signal: "continue",
      updatedPlan,
      blockerReason: null,
      verificationSummary,
      summary,
      statusSource: status.source,
      malformedStatus: false,
    };
  }
  // No explicit status tag/marker: missing status is NOT completion.
  return {
    signal: "continue",
    updatedPlan,
    blockerReason: null,
    verificationSummary,
    summary,
    statusSource: status.source,
    malformedStatus: false,
  };
}

export type PersistentLifecyclePhase =
  | "DISABLED"
  | "RUNNING"
  | "EVALUATING"
  | "VERIFYING"
  | "CONTINUATION_QUEUED"
  | "RECOVERING"
  | "WAITING_FOR_USER"
  | "WAITING_FOR_PROVIDER"
  | "BLOCKED"
  | "COMPLETED"
  | "CANCELLED"
  | "TIME_LIMIT_REACHED";

/** Explicit V2 lifecycle mapping over existing persisted status values. */
export function mapPersistentStatusToLifecyclePhase(status: string): PersistentLifecyclePhase {
  switch (status) {
    case "idle":
      return "DISABLED";
    case "running":
      return "RUNNING";
    case "verifying":
      return "VERIFYING";
    case "continuing":
      return "CONTINUATION_QUEUED";
    case "waiting_for_approval":
      return "WAITING_FOR_USER";
    case "rate_limited":
      return "WAITING_FOR_PROVIDER";
    case "paused":
      return "WAITING_FOR_USER";
    case "completed":
      return "COMPLETED";
    case "cancelled":
      return "CANCELLED";
    case "failed":
      return "BLOCKED";
    case "runtime_limit_reached":
      return "TIME_LIMIT_REACHED";
    default:
      return "BLOCKED";
  }
}
export interface PersistentTurnDecisionInput {
  readonly outcome: PersistentTurnOutcome;
  readonly hasIndependentWork: boolean;
  readonly verifyBeforeComplete: boolean;
  readonly alreadyVerified: boolean;
  readonly hasVerificationEvidence: boolean;
  readonly runtimeLimitReached: boolean;
  readonly stagnated: boolean;
}

export type PersistentTurnDecision =
  | { readonly action: "complete" }
  | { readonly action: "verify" }
  | {
      readonly action: "continue";
      readonly reason:
        | "blocked_task_has_independent_work"
        | "continue"
        | "malformed_status"
        | "missing_terminal_status";
    }
  | { readonly action: "pause_stalled" }
  | { readonly action: "fail_blocked" }
  | { readonly action: "runtime_limit_reached" };

/** Centralized turn-end decision. Pure and deterministic for testability. */
export function decidePersistentTurnAction(
  input: PersistentTurnDecisionInput,
): PersistentTurnDecision {
  if (input.runtimeLimitReached) return { action: "runtime_limit_reached" };
  if (input.outcome.signal === "blocked") {
    return input.hasIndependentWork
      ? { action: "continue", reason: "blocked_task_has_independent_work" }
      : { action: "fail_blocked" };
  }
  if (input.outcome.signal === "complete") {
    if (input.verifyBeforeComplete && !input.alreadyVerified) return { action: "verify" };
    if (input.verifyBeforeComplete && input.alreadyVerified && !input.hasVerificationEvidence)
      return { action: "verify" };
    return { action: "complete" };
  }
  if (input.stagnated) return { action: "pause_stalled" };
  if (input.outcome.malformedStatus) return { action: "continue", reason: "malformed_status" };
  return {
    action: "continue",
    reason: input.outcome.statusSource === "none" ? "missing_terminal_status" : "continue",
  };
}
/** Detect unproductive repetition / stagnation across consecutive iterations. */

export function buildProgressEvidenceFingerprint(input: {
  readonly outputHash: string | null;
  readonly planCompletedCount: number;
  readonly planTotalCount: number;
  readonly verificationSummary: string | null;
  readonly git?: {
    readonly head?: string | null;
    readonly staged?: string | null;
    readonly unstaged?: string | null;
    readonly untrackedCount?: number | null;
  } | null;
  readonly artifactKeys?: ReadonlyArray<string>;
}): string {
  const parts = [
    input.outputHash ?? "",
    String(input.planCompletedCount),
    String(input.planTotalCount),
    input.verificationSummary ?? "",
    input.git?.head ?? "",
    input.git?.staged ?? "",
    input.git?.unstaged ?? "",
    String(input.git?.untrackedCount ?? ""),
    ...(input.artifactKeys ?? []),
  ];
  return computeOutputFingerprint(parts.join("|"));
}
export function hasMeaningfulPersistentProgress(input: {
  readonly previousOutputHash: string | null;
  readonly currentOutputHash: string;
  readonly previousCompletedCount: number;
  readonly currentCompletedCount: number;
  readonly previousVerificationSummary: string | null;
  readonly currentVerificationSummary: string | null;
}): boolean {
  if (input.currentCompletedCount > input.previousCompletedCount) return true;
  if (
    (input.currentVerificationSummary ?? null) !== (input.previousVerificationSummary ?? null) &&
    !!input.currentVerificationSummary
  )
    return true;
  if (input.previousOutputHash !== null && input.previousOutputHash !== input.currentOutputHash)
    return true;
  return false;
}
export function detectStagnation(input: {
  readonly previousHash: string | null;
  readonly currentHash: string;
  readonly previousCompletedCount: number;
  readonly currentCompletedCount: number;
  readonly previousStagnationCount: number;
  readonly threshold: number;
}): { readonly stagnationCount: number; readonly stagnated: boolean } {
  const repeatedOutput = input.previousHash !== null && input.previousHash === input.currentHash;
  const madePlanProgress = input.currentCompletedCount > input.previousCompletedCount;
  const nextCount =
    repeatedOutput && !madePlanProgress
      ? input.previousStagnationCount + 1
      : madePlanProgress
        ? 0
        : input.previousStagnationCount;
  return {
    stagnationCount: nextCount,
    stagnated: nextCount >= input.threshold,
  };
}

/** Durable thread-scoped checklist anchor snapshot (DB-persisted equivalent of .t3-persistence-plan.md). */
export function buildPersistentPlanAnchorMarkdown(session: PersistentModeSession): string {
  const lines: string[] = [
    "# T3 persistent mode plan",
    "",
    `- Session: ${session.persistenceSessionId ?? "unknown"}`,
    `- Thread: ${session.threadId}`,
    `- Goal revision: ${session.goalRevision ?? 0}`,
    `- Status: ${session.status}`,
    `- Lifecycle: ${mapPersistentStatusToLifecyclePhase(session.status)}`,
    `- Iteration: ${session.iteration}`,
    "",
    "## Pinned goal",
    session.objective || "(none)",
    "",
    "## Acceptance criteria",
    ...((Array.isArray(session.acceptanceCriteria) ? session.acceptanceCriteria : []).length > 0
      ? (Array.isArray(session.acceptanceCriteria) ? session.acceptanceCriteria : []).map(
          (c) => `- ${c}`,
        )
      : ["- (none)"]),
    "",
    "## Checklist",
    ...(session.plan.length > 0
      ? session.plan.map(
          (item) =>
            `- [${item.status === "completed" ? "x" : item.status === "in_progress" ? "~" : item.status === "blocked" ? "!" : " "}] ${item.title}`,
        )
      : ["- (no checklist items yet)"]),
    "",
    "## Task blockers",
    ...((session.taskBlockers ?? []).length > 0
      ? (session.taskBlockers ?? []).map((b) => `- ${b}`)
      : ["- (none)"]),
    "",
    `Updated: ${session.updatedAt}`,
  ];
  return lines.join("\n");
}

/** Compact older checkpoint summaries into a bounded context snapshot preserving key state. */
export function compactPersistentContext(session: PersistentModeSession): {
  readonly compactionSummary: string;
  readonly checkpoints: ReadonlyArray<PersistentModeCheckpoint>;
  readonly applied: boolean;
} {
  if (!session.config.autoCompact) {
    return {
      compactionSummary: session.compactionSummary ?? "",
      checkpoints: session.checkpoints.slice(-MAX_STORED_CHECKPOINTS),
      applied: false,
    };
  }
  const shouldCompact =
    session.checkpoints.length >= 6 ||
    (session.compactionSummary?.length ?? 0) > MAX_COMPACTION_SUMMARY_CHARS * 0.85;

  if (!shouldCompact) {
    return {
      compactionSummary: session.compactionSummary ?? "",
      checkpoints: session.checkpoints.slice(-MAX_STORED_CHECKPOINTS),
      applied: false,
    };
  }

  const completed = session.plan.filter((item) => item.status === "completed");
  const remaining = session.plan.filter((item) => item.status !== "completed");
  const recentCheckpoints = session.checkpoints.slice(-4);

  const lines: string[] = [
    `Objective: ${session.objective || "(inherit from original thread prompt)"}`,
    `Iteration: ${session.iteration} | Completed: ${completed.length} | Remaining: ${remaining.length}`,
  ];
  if (session.acceptanceCriteria.length > 0) {
    lines.push(`Acceptance criteria: ${session.acceptanceCriteria.join("; ")}`);
  }
  if (completed.length > 0) {
    lines.push(
      `Completed items: ${completed
        .map((i) => i.title)
        .slice(-12)
        .join("; ")}`,
    );
  }
  if (remaining.length > 0) {
    lines.push(
      `Remaining items: ${remaining
        .map((i) => `[${i.status}] ${i.title}`)
        .slice(0, 12)
        .join("; ")}`,
    );
  }
  if (recentCheckpoints.length > 0) {
    lines.push(
      `Recent progress: ${recentCheckpoints.map((cp) => `#${cp.iteration}: ${cp.summary.slice(0, 140)}`).join(" | ")}`,
    );
  }
  if (session.userInstructions.length > 0) {
    lines.push(`User instructions: ${session.userInstructions.slice(-6).join(" | ")}`);
  }

  const compacted = lines.join("\n").slice(0, MAX_COMPACTION_SUMMARY_CHARS);
  return {
    compactionSummary: compacted,
    checkpoints: session.checkpoints.slice(-MAX_STORED_CHECKPOINTS),
    applied: true,
  };
}

export interface ResolvedPersistentEngine {
  readonly requested: PersistentModeEngine;
  readonly resolved: Exclude<PersistentModeEngine, "automatic">;
  readonly reason: string;
}

/**
 * Resolve the requested persistent-mode engine against provider compatibility.
 * - compatibility: always use the V2 continuation loop.
 * - native-goal: use native provider goal execution when supported.
 * - automatic: prefer native goal when supported, else compatibility.
 */
export function resolvePersistentEngine(
  requested: PersistentModeEngine | undefined,
  compatibility: PersistentModeProviderCompatibility | null | undefined,
): ResolvedPersistentEngine {
  const requestedEngine: PersistentModeEngine = requested ?? "automatic";
  const supportsNativeGoal = compatibility?.supportsNativeGoal === true;
  const supportsContinuation = compatibility?.supportsContinuation === true;

  if (requestedEngine === "compatibility") {
    return {
      requested: requestedEngine,
      resolved: "compatibility",
      reason: "Compatibility engine selected (V2 continuation loop).",
    };
  }

  if (requestedEngine === "native-goal") {
    if (supportsNativeGoal) {
      return {
        requested: requestedEngine,
        resolved: "native-goal",
        reason: "Native goal engine selected.",
      };
    }
    // Fall back to compatibility only when native goal is unavailable but continuation is.
    if (supportsContinuation) {
      return {
        requested: requestedEngine,
        resolved: "compatibility",
        reason:
          "Native goal engine requested but unavailable for this provider; using compatibility fallback.",
      };
    }
    return {
      requested: requestedEngine,
      resolved: "compatibility",
      reason: "Native goal engine requested but provider continuation is unavailable.",
    };
  }

  // automatic
  if (supportsNativeGoal) {
    return {
      requested: requestedEngine,
      resolved: "native-goal",
      reason: "Automatic engine selected native goal execution.",
    };
  }
  return {
    requested: requestedEngine,
    resolved: "compatibility",
    reason: "Automatic engine selected compatibility (V2 continuation loop).",
  };
}

/** Build a structured continuation prompt for the next autonomous iteration. */
export function buildPersistentContinuationPrompt(session: PersistentModeSession): string {
  const completed = session.plan.filter((item) => item.status === "completed");
  const remaining = session.plan.filter((item) => item.status !== "completed");
  const lines: string[] = [`[Persistent Mode. Iteration ${session.iteration + 1}]`];

  // Compact delta state only; avoid repeating full boilerplate/instructions every turn.
  if (session.objective.trim()) lines.push(`Objective: ${session.objective.trim().slice(0, 800)}`);
  if (session.compactionSummary?.trim()) {
    lines.push(`State: ${session.compactionSummary.trim().slice(0, 1200)}`);
  } else {
    if (session.acceptanceCriteria.length > 0) {
      lines.push("Acceptance criteria:");
      for (const criterion of session.acceptanceCriteria.slice(0, 12)) lines.push(`- ${criterion}`);
    }
    if (completed.length > 0) {
      lines.push("Done:");
      for (const item of completed.slice(-8)) lines.push(`- [x] ${item.title}`);
    }
  }
  if (remaining.length > 0) {
    lines.push("Remaining:");
    for (const item of remaining.slice(0, 12)) {
      const box = item.status === "in_progress" ? "~" : item.status === "blocked" ? "!" : " ";
      lines.push(`- [${box}] ${item.title}`);
    }
  }
  if (session.lastError) lines.push(`Blocker/error to address: ${session.lastError.slice(0, 400)}`);
  if (session.lastVerificationResult)
    lines.push(`Last verification: ${session.lastVerificationResult.slice(0, 300)}`);
  if (session.config.verifyCommand)
    lines.push(`Verify command (when appropriate): ${session.config.verifyCommand}`);
  if (session.userInstructions.length > 0) {
    lines.push("User instructions:");
    for (const inst of session.userInstructions.slice(-4)) lines.push(`- ${inst}`);
  }
  lines.push(
    "Duration is a maximum allowance, not a target; finish early when the objective is satisfied. Do only remaining work.",
  );
  lines.push(
    "End with exactly one terminal status tag outside code fences: <persistence_status>CONTINUE</persistence_status>, <persistence_status>DONE</persistence_status>, or <persistence_status>BLOCKED</persistence_status> <reason>.",
  );
  return lines.join("\n").slice(0, MAX_COMPACTION_SUMMARY_CHARS);
}

/** Build a verification prompt before terminating a persistent session as completed. */
export function buildPersistentVerificationPrompt(session: PersistentModeSession): string {
  const lines: string[] = [
    `[Persistent Mode. Verification Pass (Iteration ${session.iteration + 1})]`,
    "Verify the objective with relevant checks. Fix remaining gaps before claiming done.",
  ];
  if (session.objective.trim()) lines.push(`Objective: ${session.objective.trim().slice(0, 800)}`);
  if (session.acceptanceCriteria.length > 0) {
    lines.push("Acceptance criteria:");
    for (const criterion of session.acceptanceCriteria.slice(0, 12)) lines.push(`- ${criterion}`);
  }
  if (session.config.verifyCommand)
    lines.push(
      `Run verification command via normal approved execution: ${session.config.verifyCommand}`,
    );
  if (session.userInstructions.length > 0) {
    lines.push("User instructions:");
    for (const inst of session.userInstructions.slice(-4)) lines.push(`- ${inst}`);
  }
  lines.push(
    "Include [PERSISTENT_VERIFICATION: <concise result>] and end with exactly one terminal status tag outside code fences: <persistence_status>DONE</persistence_status>, <persistence_status>CONTINUE</persistence_status>, or <persistence_status>BLOCKED</persistence_status> <reason>.",
  );
  return lines.join("\n").slice(0, MAX_COMPACTION_SUMMARY_CHARS);
}

/** Detect whether an error message represents a provider rate limit / quota exhaustion. */
export function isRateLimitErrorMessage(message: string | null | undefined): boolean {
  if (!message) return false;
  return /\b(rate[_\s-]?limit|too many requests|429|quota|usage[_\s-]?limit|exceeded.*limit)\b/i.test(
    message,
  );
}

/** Detect whether an error message is likely transient and worth bounded retry. */
export function isTransientProviderErrorMessage(message: string | null | undefined): boolean {
  if (!message) return false;
  return /\b(timeout|timed out|overloaded|503|502|504|econnreset|socket hang up|network error|temporarily unavailable|connection reset|fetch failed)\b/i.test(
    message,
  );
}

/** Append a user instruction while keeping storage bounded. */
export function appendUserInstruction(
  existing: ReadonlyArray<string>,
  instruction: string,
): ReadonlyArray<string> {
  const cleaned = instruction.trim();
  if (!cleaned) return existing;
  return [...existing, cleaned].slice(-MAX_USER_INSTRUCTIONS);
}

/** Whether a persisted session should be paused (not auto-resumed blindly) on server restart. */

export function shouldPreemptPersistentRunForUserMessage(input: {
  readonly sessionEnabled: boolean;
  readonly sessionStatus: string;
  readonly incomingRunId: string;
  readonly trackedRunId: string | null;
}): boolean {
  if (!input.sessionEnabled) return false;
  if (isPersistentTerminalStatus(input.sessionStatus as any)) return false;
  if (input.sessionStatus === "paused" || input.sessionStatus === "waiting_for_approval")
    return false;
  if (!input.trackedRunId) return true;
  return input.trackedRunId !== input.incomingRunId;
}
export function isStalePersistentCallback(input: {
  readonly sessionEnabled: boolean;
  readonly sessionGeneration: number;
  readonly expectedGeneration: number;
  readonly sessionStatus: string;
  readonly expectedIteration?: number;
  readonly sessionIteration?: number;
}): boolean {
  if (!input.sessionEnabled) return true;
  if (input.sessionGeneration !== input.expectedGeneration) return true;
  if (
    input.sessionStatus === "paused" ||
    input.sessionStatus === "cancelled" ||
    input.sessionStatus === "completed" ||
    input.sessionStatus === "failed" ||
    input.sessionStatus === "runtime_limit_reached" ||
    input.sessionStatus === "idle"
  )
    return true;
  if (
    input.expectedIteration !== undefined &&
    input.sessionIteration !== undefined &&
    input.expectedIteration !== input.sessionIteration
  )
    return true;
  return false;
}
export function shouldRecoverSessionAsPaused(session: PersistentModeSession): boolean {
  return (
    session.config.enabled &&
    !isPersistentTerminalStatus(session.status) &&
    session.status !== "idle" &&
    session.status !== "paused"
  );
}
