import {
  isPersistentActiveClockStatus,
  isPersistentTerminalStatus,
  type OrchestrationV2ProviderCapabilities,
  type PersistentModeCheckpoint,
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

/** Extract optional `[PERSISTENT_PLAN]` checklist items from assistant output. */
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
    parsed.push({
      id: `plan-${index}`,
      title,
      status: parsePlanStatusChar(match[1]),
    });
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

  const hasCompleteMarker = trimmed.includes(PERSISTENT_STATUS_COMPLETE_MARKER);
  const hasBlockedMarker = trimmed.includes(PERSISTENT_STATUS_BLOCKED_MARKER);
  const hasContinueMarker = trimmed.includes(PERSISTENT_STATUS_CONTINUE_MARKER);

  if (hasBlockedMarker) {
    const afterMarker = trimmed.slice(
      trimmed.indexOf(PERSISTENT_STATUS_BLOCKED_MARKER) + PERSISTENT_STATUS_BLOCKED_MARKER.length,
    );
    const reason = afterMarker.split(/\r?\n/)[0]?.trim() || "Unrecoverable blocker reported.";
    return {
      signal: "blocked",
      updatedPlan,
      blockerReason: reason,
      verificationSummary,
      summary,
    };
  }

  const allPlanCompleted =
    updatedPlan.length > 0 && updatedPlan.every((item) => item.status === "completed");

  if (hasCompleteMarker && !hasContinueMarker) {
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
    };
  }

  if (allPlanCompleted && !hasContinueMarker) {
    return {
      signal: "complete",
      updatedPlan,
      blockerReason: null,
      verificationSummary,
      summary,
    };
  }

  // Natural-completion fallback for models that don't echo markers when no plan items remain.
  const looksExplicitlyDone =
    updatedPlan.length === 0 &&
    !hasContinueMarker &&
    /\b(all (?:tasks|objectives|requirements|tests) (?:are )?(?:complete|completed|done|passing)|implementation is complete|ready for review)\b/i.test(
      trimmed,
    );

  if (looksExplicitlyDone) {
    return {
      signal: "complete",
      updatedPlan,
      blockerReason: null,
      verificationSummary,
      summary,
    };
  }

  return {
    signal: "continue",
    updatedPlan,
    blockerReason: null,
    verificationSummary,
    summary,
  };
}

/** Detect unproductive repetition / stagnation across consecutive iterations. */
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

/** Build a structured continuation prompt for the next autonomous iteration. */
export function buildPersistentContinuationPrompt(session: PersistentModeSession): string {
  const completed = session.plan.filter((item) => item.status === "completed");
  const remaining = session.plan.filter((item) => item.status !== "completed");
  const lines: string[] = [
    `[Persistent Mode. Iteration ${session.iteration + 1}]`,
    "Continue working toward the original user objective until all acceptance criteria are genuinely satisfied.",
  ];

  if (session.objective.trim()) {
    lines.push("", `Objective: ${session.objective.trim()}`);
  }
  if (session.acceptanceCriteria.length > 0) {
    lines.push("", "Acceptance criteria:");
    for (const criterion of session.acceptanceCriteria) {
      lines.push(`- ${criterion}`);
    }
  }
  if (session.compactionSummary?.trim()) {
    lines.push("", "Compacted progress summary:", session.compactionSummary.trim());
  }
  if (completed.length > 0) {
    lines.push("", "Completed so far:");
    for (const item of completed.slice(-10)) {
      lines.push(`- [x] ${item.title}`);
    }
  }
  if (remaining.length > 0) {
    lines.push("", "Remaining objectives:");
    for (const item of remaining.slice(0, 15)) {
      const box = item.status === "in_progress" ? "~" : item.status === "blocked" ? "!" : " ";
      lines.push(`- [${box}] ${item.title}`);
    }
  }
  if (session.lastError) {
    lines.push("", `Previous error/blocker to address: ${session.lastError}`);
  }
  if (session.userInstructions.length > 0) {
    lines.push("", "Additional user instructions:");
    for (const inst of session.userInstructions.slice(-6)) {
      lines.push(`- ${inst}`);
    }
  }

  lines.push(
    "",
    "Respond with concrete progress. When updating the plan, include a [PERSISTENT_PLAN] block with `- [x]`/`- [ ]` items.",
    `End with exactly one marker: ${PERSISTENT_STATUS_CONTINUE_MARKER} if work remains, ${PERSISTENT_STATUS_COMPLETE_MARKER} if everything is complete and ready to verify, or ${PERSISTENT_STATUS_BLOCKED_MARKER} <reason> if blocked.`,
  );

  return lines.join("\n");
}

/** Build a verification prompt before terminating a persistent session as completed. */
export function buildPersistentVerificationPrompt(session: PersistentModeSession): string {
  const lines: string[] = [
    `[Persistent Mode. Verification Pass (Iteration ${session.iteration + 1})]`,
    "Verify the outcome and acceptance criteria. If complete, write the final answer directly to the user and summarize the outcome of the original request. Keep orchestration details in the verification marker.",
    "Run relevant checks/tests if applicable, fix any remaining gaps, and confirm there are no regressions.",
  ];
  if (session.objective.trim()) {
    lines.push("", `Objective: ${session.objective.trim()}`);
  }
  if (session.acceptanceCriteria.length > 0) {
    lines.push("", "Verify each acceptance criterion:");
    for (const criterion of session.acceptanceCriteria) {
      lines.push(`- ${criterion}`);
    }
  }
  if (session.userInstructions.length > 0) {
    lines.push("", "Additional user instructions to verify:");
    for (const inst of session.userInstructions.slice(-6)) {
      lines.push(`- ${inst}`);
    }
  }
  lines.push(
    "",
    `Include [PERSISTENT_VERIFICATION: <concise result>] and finish with ${PERSISTENT_STATUS_COMPLETE_MARKER} if fully verified, ${PERSISTENT_STATUS_CONTINUE_MARKER} if more fixes are needed, or ${PERSISTENT_STATUS_BLOCKED_MARKER} <reason> if blocked.`,
  );
  return lines.join("\n");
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
export function shouldRecoverSessionAsPaused(session: PersistentModeSession): boolean {
  return (
    session.config.enabled &&
    !isPersistentTerminalStatus(session.status) &&
    session.status !== "idle" &&
    session.status !== "paused"
  );
}
