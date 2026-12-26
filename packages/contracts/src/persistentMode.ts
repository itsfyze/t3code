import * as Schema from "effect/Schema";
import { IsoDateTime, RunId, ThreadId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const PERSISTENT_MODE_PRESETS = [
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "8h",
  "12h",
  "24h",
  "48h",
  "72h",
  "custom",
  "unlimited",
] as const;

export const PersistentModePreset = Schema.Literals(PERSISTENT_MODE_PRESETS);
export type PersistentModePreset = typeof PersistentModePreset.Type;

export const PERSISTENT_MODE_ENGINES = ["automatic", "native-goal", "compatibility"] as const;

export const PersistentModeEngine = Schema.Literals(PERSISTENT_MODE_ENGINES);
export type PersistentModeEngine = typeof PersistentModeEngine.Type;

export const PERSISTENT_MODE_ENGINE_LABELS: Record<PersistentModeEngine, string> = {
  automatic: "Automatic",
  "native-goal": "Native goal",
  compatibility: "Compatibility",
};

export const PERSISTENT_MODE_PRESET_LABELS: Record<PersistentModePreset, string> = {
  "15m": "15 minutes",
  "30m": "30 minutes",
  "1h": "1 hour",
  "2h": "2 hours",
  "4h": "4 hours",
  "8h": "8 hours",
  "12h": "12 hours",
  "24h": "24 hours",
  "48h": "48 hours",
  "72h": "72 hours",
  custom: "Custom",
  unlimited: "Unlimited",
};

export const PERSISTENT_MODE_PRESET_MS: Record<
  Exclude<PersistentModePreset, "custom" | "unlimited">,
  number
> = {
  "15m": 15 * 60 * 1000,
  "30m": 30 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "2h": 2 * 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000,
  "8h": 8 * 60 * 60 * 1000,
  "12h": 12 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "48h": 48 * 60 * 60 * 1000,
  "72h": 72 * 60 * 60 * 1000,
};

export const PersistentModeCustomDuration = Schema.Struct({
  days: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(365),
  ),
  hours: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(23),
  ),
  minutes: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(59),
  ),
});
export type PersistentModeCustomDuration = typeof PersistentModeCustomDuration.Type;

export const PERSISTENT_MODE_STATUSES = [
  "idle",
  "running",
  "verifying",
  "continuing",
  "waiting_for_approval",
  "rate_limited",
  "paused",
  "completed",
  "cancelled",
  "failed",
  "runtime_limit_reached",
] as const;

export const PersistentModeStatus = Schema.Literals(PERSISTENT_MODE_STATUSES);
export type PersistentModeStatus = typeof PersistentModeStatus.Type;

export const PERSISTENT_MODE_PLAN_ITEM_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "blocked",
] as const;

export const PersistentModePlanItemStatus = Schema.Literals(PERSISTENT_MODE_PLAN_ITEM_STATUSES);
export type PersistentModePlanItemStatus = typeof PersistentModePlanItemStatus.Type;

export const PersistentModePlanItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: PersistentModePlanItemStatus,
  notes: Schema.optional(Schema.String),
});
export type PersistentModePlanItem = typeof PersistentModePlanItem.Type;

export const PersistentModeCheckpoint = Schema.Struct({
  iteration: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  at: IsoDateTime,
  summary: Schema.String,
  completedCount: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  remainingCount: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  activeElapsedMs: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  verificationSummary: Schema.optional(Schema.String),
  compactionApplied: Schema.optional(Schema.Boolean),
});
export type PersistentModeCheckpoint = typeof PersistentModeCheckpoint.Type;

export const PersistentModeCompatibilityLevel = Schema.Literals([
  "full",
  "continuation",
  "limited",
  "unsupported",
]);
export type PersistentModeCompatibilityLevel = typeof PersistentModeCompatibilityLevel.Type;

export const PersistentModeProviderCompatibility = Schema.Struct({
  driver: Schema.String,
  level: PersistentModeCompatibilityLevel,
  supportsContinuation: Schema.Boolean,
  supportsApprovals: Schema.Boolean,
  supportsSubagents: Schema.Boolean,
  supportsCompaction: Schema.Boolean,
  supportsNativeGoal: Schema.Boolean,
  notes: Schema.String,
});
export type PersistentModeProviderCompatibility = typeof PersistentModeProviderCompatibility.Type;

export const PersistentModeConfig = Schema.Struct({
  enabled: Schema.Boolean,
  preset: PersistentModePreset,
  customDuration: Schema.NullOr(PersistentModeCustomDuration),
  maxRuntimeMs: Schema.NullOr(Schema.Number.check(Schema.isGreaterThan(0))),
  verifyBeforeComplete: Schema.Boolean,
  autoCompact: Schema.Boolean,
  maxConsecutiveFailures: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  stagnationThreshold: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  verifyCommand: Schema.optional(Schema.NullOr(Schema.String)),
  engine: Schema.optional(PersistentModeEngine),
});
export type PersistentModeConfig = typeof PersistentModeConfig.Type;

export const DEFAULT_PERSISTENT_MODE_CONFIG: PersistentModeConfig = {
  enabled: false,
  preset: "2h",
  customDuration: null,
  maxRuntimeMs: PERSISTENT_MODE_PRESET_MS["2h"],
  verifyBeforeComplete: true,
  autoCompact: true,
  maxConsecutiveFailures: 3,
  stagnationThreshold: 3,
  verifyCommand: null,
  engine: "automatic",
};

export const PersistentModeSession = Schema.Struct({
  threadId: ThreadId,
  status: PersistentModeStatus,
  config: PersistentModeConfig,
  objective: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  plan: Schema.Array(PersistentModePlanItem),
  activeElapsedMs: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  activeStartedAt: Schema.NullOr(IsoDateTime),
  wallClockStartedAt: Schema.NullOr(IsoDateTime),
  pausedAt: Schema.NullOr(IsoDateTime),
  iteration: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  verified: Schema.Boolean,
  consecutiveFailures: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  stagnationCount: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  lastOutputHash: Schema.NullOr(Schema.String),
  lastRunId: Schema.NullOr(RunId),
  modelSelection: Schema.optional(ModelSelection),
  lastError: Schema.NullOr(Schema.String),
  rateLimitResetAt: Schema.NullOr(IsoDateTime),
  compactionSummary: Schema.NullOr(Schema.String),
  userInstructions: Schema.Array(Schema.String),
  checkpoints: Schema.Array(PersistentModeCheckpoint),
  providerCompatibility: Schema.NullOr(PersistentModeProviderCompatibility),
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  endReason: Schema.NullOr(Schema.String),
  // V2 additive fields (optional for backward-compatible decode of persisted sessions)
  persistenceSessionId: Schema.optional(Schema.String),
  generation: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ),
  goalRevision: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ),
  originalObjective: Schema.optional(Schema.String),
  lastProgressAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  lastVerificationResult: Schema.optional(Schema.NullOr(Schema.String)),
  continuationFingerprint: Schema.optional(Schema.NullOr(Schema.String)),
  recoveryAttempts: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ),
  taskBlockers: Schema.optional(Schema.Array(Schema.String)),
  lifecyclePhase: Schema.optional(Schema.String),
  planAnchorMarkdown: Schema.optional(Schema.String),
  transitionReason: Schema.optional(Schema.String),
  resolvedEngine: Schema.optional(PersistentModeEngine),
});
export type PersistentModeSession = typeof PersistentModeSession.Type;

export const PersistentModeGetInput = Schema.Struct({
  threadId: ThreadId,
});
export type PersistentModeGetInput = typeof PersistentModeGetInput.Type;

export const PersistentModeConfigureInput = Schema.Struct({
  threadId: ThreadId,
  enabled: Schema.Boolean,
  preset: PersistentModePreset,
  customDuration: Schema.optional(Schema.NullOr(PersistentModeCustomDuration)),
  objective: Schema.optional(Schema.String),
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
  verifyBeforeComplete: Schema.optional(Schema.Boolean),
  autoCompact: Schema.optional(Schema.Boolean),
  verifyCommand: Schema.optional(Schema.NullOr(Schema.String)),
  engine: Schema.optional(PersistentModeEngine),
});
export type PersistentModeConfigureInput = typeof PersistentModeConfigureInput.Type;

export const PersistentModeUpdateLimitInput = Schema.Struct({
  threadId: ThreadId,
  preset: PersistentModePreset,
  customDuration: Schema.optional(Schema.NullOr(PersistentModeCustomDuration)),
});
export type PersistentModeUpdateLimitInput = typeof PersistentModeUpdateLimitInput.Type;

export const PersistentModeControlAction = Schema.Literals([
  "start",
  "pause",
  "resume",
  "cancel",
  "add_instruction",
]);
export type PersistentModeControlAction = typeof PersistentModeControlAction.Type;

export const PersistentModeControlInput = Schema.Struct({
  threadId: ThreadId,
  action: PersistentModeControlAction,
  instruction: Schema.optional(Schema.String),
  objective: Schema.optional(Schema.String),
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
  engine: Schema.optional(PersistentModeEngine),
});
export type PersistentModeControlInput = typeof PersistentModeControlInput.Type;

export const PersistentModeSubscribeInput = Schema.Struct({
  threadId: ThreadId,
});
export type PersistentModeSubscribeInput = typeof PersistentModeSubscribeInput.Type;

export const PersistentModeListActiveResult = Schema.Struct({
  sessions: Schema.Array(PersistentModeSession),
});
export type PersistentModeListActiveResult = typeof PersistentModeListActiveResult.Type;

export class PersistentModeError extends Schema.TaggedError<PersistentModeError>()(
  "PersistentModeError",
  {
    threadId: Schema.optional(ThreadId),
    message: Schema.String,
  },
) {}

/** Resolve a preset + optional custom days/hours/minutes into a maximum runtime in ms (or null for Unlimited). */
export function resolvePersistentMaxRuntimeMs(
  preset: PersistentModePreset,
  customDuration?: PersistentModeCustomDuration | null,
): number | null {
  if (preset === "unlimited") return null;
  if (preset === "custom") {
    if (!customDuration) return null;
    const totalMinutes =
      Math.max(0, Math.floor(customDuration.days)) * 24 * 60 +
      Math.max(0, Math.floor(customDuration.hours)) * 60 +
      Math.max(0, Math.floor(customDuration.minutes));
    return totalMinutes > 0 ? totalMinutes * 60 * 1000 : null;
  }
  return PERSISTENT_MODE_PRESET_MS[preset];
}

/** Whether a status consumes the active working-time budget. */
export function isPersistentActiveClockStatus(status: PersistentModeStatus): boolean {
  return status === "running" || status === "verifying" || status === "continuing";
}

/** Whether a status is terminal (execution has stopped and will not auto-continue). */
export function isPersistentTerminalStatus(status: PersistentModeStatus): boolean {
  return (
    status === "completed" ||
    status === "cancelled" ||
    status === "failed" ||
    status === "runtime_limit_reached"
  );
}

/** Whether a session should show the floating working timer pill above the composer. */
export function isPersistentPillVisibleStatus(status: PersistentModeStatus): boolean {
  return status !== "idle";
}

/** Compute live cumulative active elapsed ms at `nowMs`. */
export function computePersistentActiveElapsedMs(
  session: Pick<PersistentModeSession, "activeElapsedMs" | "activeStartedAt" | "status">,
  nowMs: number,
): number {
  const base = Math.max(0, session.activeElapsedMs);
  if (!isPersistentActiveClockStatus(session.status) || session.activeStartedAt === null) {
    return base;
  }
  const startedMs = Date.parse(session.activeStartedAt);
  if (!Number.isFinite(startedMs)) return base;
  return base + Math.max(0, nowMs - startedMs);
}

/** Format elapsed active duration ("34s", "12min 46s", "2h 34min 18s", "1d 4h 12min"). */
export function formatPersistentElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    return `${days}d ${hours}h ${minutes}min`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}min ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}min ${seconds}s`;
  }
  return `${seconds}s`;
}

/** Human-friendly label for a maximum runtime limit (`null` => "Unlimited"). */
export function formatPersistentRuntimeLimit(maxRuntimeMs: number | null): string {
  if (maxRuntimeMs === null || !Number.isFinite(maxRuntimeMs) || maxRuntimeMs <= 0) {
    return "Unlimited";
  }
  const totalMinutes = Math.max(1, Math.round(maxRuntimeMs / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}min`);
  return parts.join(" ");
}

/** Short label shown inside the floating timer pill. */
export function persistentStatusLabel(status: PersistentModeStatus): string {
  switch (status) {
    case "idle":
      return "Ready";
    case "running":
      return "Working";
    case "verifying":
      return "Verifying";
    case "continuing":
      return "Continuing";
    case "waiting_for_approval":
      return "Waiting";
    case "rate_limited":
      return "Rate limited";
    case "paused":
      return "Paused";
    case "completed":
      return "Completed";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Failed";
    case "runtime_limit_reached":
      return "Limit reached";
  }
}
