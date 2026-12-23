import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  NonBlankString,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/** Bump for incompatible UsageSummary changes; skipped unknown array variants need no bump. */
export const USAGE_CONTRACT_VERSION = 6 as const;

export const USAGE_MERGE_COMPATIBLE_SINCE = 4 as const;

export const UsageProviderKind = Schema.Literals([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
]);
export type UsageProviderKind = typeof UsageProviderKind.Type;

const USAGE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const UsageDay = TrimmedNonEmptyString.check(Schema.isPattern(USAGE_DAY_PATTERN)).pipe(
  Schema.brand("UsageDay"),
);
export type UsageDay = typeof UsageDay.Type;

export const UsageResolution = Schema.Literals(["day", "hour"]);
export type UsageResolution = typeof UsageResolution.Type;

export const UsageCostSource = Schema.Literals(["providerReported", "modelPriced", "unpriced"]);
export type UsageCostSource = typeof UsageCostSource.Type;

/** Sum uncached input, cache reads, and cache writes for input totals; reasoning is already included in output. */
export const UsageTokenTotals = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
});
export type UsageTokenTotals = typeof UsageTokenTotals.Type;

export const UsageCategoryCost = Schema.Struct({
  input: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  output: Schema.Number,
});
export type UsageCategoryCost = typeof UsageCategoryCost.Type;

export const UsageBucket = Schema.Struct({
  day: UsageDay,
  hourStart: Schema.optional(TrimmedNonEmptyString),
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  sourcePath: Schema.optional(NonBlankString),
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  cacheSavingsUsd: Schema.Number,
  /** Cached input with a known rate, even when the provider supplies the total. Absent on older servers. */
  pricedCachedInputTokens: Schema.optional(NonNegativeInt),
  categoryCostUsd: Schema.optional(UsageCategoryCost),
  fastCostUsd: Schema.optional(Schema.Number),
  ultrafastCostUsd: Schema.optional(Schema.Number),
  speedPremiumUsd: Schema.optional(Schema.Number),
  costSource: UsageCostSource,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  /** Absent from older servers; merges then estimate it from the unpriced record share. */
  unpricedTokens: Schema.optional(NonNegativeInt),
  sessions: NonNegativeInt,
});
export type UsageBucket = typeof UsageBucket.Type;

export const UsageSourceFingerprint = Schema.Struct({
  hostId: TrimmedNonEmptyString,
  provider: UsageProviderKind,
  resolvedHomePath: NonBlankString,
  accountInstanceId: Schema.optionalKey(ProviderInstanceId),
  /** Transcript directory device:inode distinguishes machines sharing a hostname and home path. */
  volumeId: Schema.String,
  /**
   * Opaque identity of a directory that the Windows server of a desktop install
   * reads natively and its managed WSL server reads through a drvfs mount. Path
   * and `volumeId` differ between the two sides, so clients treat sources with
   * an equal value as one directory in addition to the fields above.
   */
  physicalSourceId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type UsageSourceFingerprint = typeof UsageSourceFingerprint.Type;

export const UsageSourceStatus = Schema.Literals(["ok", "missing", "partial", "failed"]);
export type UsageSourceStatus = typeof UsageSourceStatus.Type;

export const UsageSource = Schema.Struct({
  fingerprint: UsageSourceFingerprint,
  status: UsageSourceStatus,
  scannedFiles: NonNegativeInt,
  skippedFiles: NonNegativeInt,
  malformedRecords: NonNegativeInt,
  /** Total this count; bucket counts double-count sessions spanning days or models. */
  distinctSessions: NonNegativeInt,
  message: Schema.NullOr(TrimmedNonEmptyString),
  /** Cached response during refresh; repeat with awaitRefresh for fresh data. */
  refreshing: Schema.optionalKey(Schema.Literal(true)),
});
export type UsageSource = typeof UsageSource.Type;

export const UsagePricingStatus = Schema.Literals(["fresh", "cached", "unavailable"]);
export type UsagePricingStatus = typeof UsagePricingStatus.Type;

export const UsagePricing = Schema.Struct({
  status: UsagePricingStatus,
  source: TrimmedNonEmptyString,
  fetchedAt: Schema.NullOr(Schema.String),
  knownModels: NonNegativeInt,
});
export type UsagePricing = typeof UsagePricing.Type;

/**
 * Matches a provider's original model ID, before usage model aliases apply. Omit provider to
 * match any; a string provider lets older clients carry selectors for providers they lack.
 */
export const UsageModelSelector = Schema.Struct({
  provider: Schema.optional(TrimmedNonEmptyString),
  model: TrimmedNonEmptyString,
});
export type UsageModelSelector = typeof UsageModelSelector.Type;

/** Keeps records matching `include` (all when omitted) and not matching `exclude`. */
export const UsageModelFilter = Schema.Struct({
  include: Schema.optional(Schema.Array(UsageModelSelector)),
  exclude: Schema.optional(Schema.Array(UsageModelSelector)),
});
export type UsageModelFilter = typeof UsageModelFilter.Type;

export const UsageExecutionMode = Schema.Literals(["normal", "persistent", "native-goal", "unknown"]);
export type UsageExecutionMode = typeof UsageExecutionMode.Type;

export const UsageSummaryInput = Schema.Struct({
  sinceDay: UsageDay,
  untilDay: UsageDay,
  /** IANA bucketing zone; offsets fail across DST boundaries. */
  timeZone: TrimmedNonEmptyString,
  resolution: Schema.optional(UsageResolution),
  sinceTime: Schema.optional(TrimmedNonEmptyString),
  untilTime: Schema.optional(TrimmedNonEmptyString),
  awaitRefresh: Schema.optional(Schema.Boolean),
  /** Accept an immediate answer from the last scan; its sources are marked refreshing. */
  provisional: Schema.optional(Schema.Boolean),
  /** Reuse a completed scan covering this window when it finished within this many milliseconds. */
  maxStaleMs: Schema.optional(NonNegativeInt),
  modelFilter: Schema.optional(UsageModelFilter),
  /** Optional durable-accounting mode filter (Normal / Native Goal / Persistent). */
  modeFilter: Schema.optional(UsageExecutionMode),
  /** Revision from a previous summary; when matched, the server omits `buckets` and sets `notModified`. */
  ifRevision: Schema.optional(TrimmedNonEmptyString),
});
export type UsageSummaryInput = typeof UsageSummaryInput.Type;

/** An enabled provider whose usage files T3 has not been allowed to read yet. Nothing was read. */
export const UsageAccessRequest = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  provider: UsageProviderKind,
  /** Folders a grant would let T3 read; empty when finding them would itself read the provider. */
  paths: Schema.Array(TrimmedNonEmptyString),
});
export type UsageAccessRequest = typeof UsageAccessRequest.Type;

export const DurableUsageCostSource = Schema.Literals([
  "priced",
  "provider_reported",
  "unpriced",
  "unknown",
]);
export type DurableUsageCostSource = typeof DurableUsageCostSource.Type;

export const DurableUsageTotals = Schema.Struct({
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  totalTokens: NonNegativeInt,
  estimatedCostUsd: Schema.Number,
  actualReportedCostUsd: Schema.Number,
  recordCount: NonNegativeInt,
  hasEstimatedCost: Schema.Boolean,
  hasActualReportedCost: Schema.Boolean,
  hasUnknownPricing: Schema.Boolean,
  incompleteRecords: NonNegativeInt,
});
export type DurableUsageTotals = typeof DurableUsageTotals.Type;

export const DurableUsageBreakdown = Schema.Struct({
  key: TrimmedNonEmptyString,
  ...DurableUsageTotals.fields,
});
export type DurableUsageBreakdown = typeof DurableUsageBreakdown.Type;

export const DurableUsageWindow = Schema.Struct({
  totals: DurableUsageTotals,
  byProvider: ForwardCompatibleArray(DurableUsageBreakdown),
  byModel: ForwardCompatibleArray(DurableUsageBreakdown),
  byAccount: ForwardCompatibleArray(DurableUsageBreakdown),
  byEnvironment: ForwardCompatibleArray(DurableUsageBreakdown),
  byConversation: ForwardCompatibleArray(DurableUsageBreakdown),
  persistentMode: Schema.Struct({
    persistent: DurableUsageTotals,
    normal: DurableUsageTotals,
    nativeGoal: Schema.optional(DurableUsageTotals),
    unknown: DurableUsageTotals,
  }),
});
export type DurableUsageWindow = typeof DurableUsageWindow.Type;

export const DurableInferenceAccounting = Schema.Struct({
  source: Schema.Literal("projection_provider_turns"),
  windows: Schema.Struct({
    today: DurableUsageWindow,
    last7Days: DurableUsageWindow,
    last30Days: DurableUsageWindow,
    allTime: DurableUsageWindow,
  }),
  dataCompleteness: Schema.Struct({
    totalRecords: NonNegativeInt,
    recordsWithEstimatedCost: NonNegativeInt,
    recordsWithActualReportedCost: NonNegativeInt,
    recordsWithUnknownCost: NonNegativeInt,
    recordsWithIncompleteUsage: NonNegativeInt,
    pricingSnapshotRecords: NonNegativeInt,
  }),
});
export type DurableInferenceAccounting = typeof DurableInferenceAccounting.Type;

export const PersistentModeStatsWindow = Schema.Struct({
  activeMs: NonNegativeInt,
  sessionCount: NonNegativeInt,
  completedCount: NonNegativeInt,
  cancelledCount: NonNegativeInt,
  failedCount: NonNegativeInt,
  blockedCount: NonNegativeInt,
  interruptedCount: NonNegativeInt,
  continuationCount: NonNegativeInt,
  retryCount: NonNegativeInt,
  recoveryCount: NonNegativeInt,
  averageSessionMs: Schema.NullOr(NonNegativeInt),
  longestSessionMs: Schema.NullOr(NonNegativeInt),
});
export type PersistentModeStatsWindow = typeof PersistentModeStatsWindow.Type;

export const PersistentModeDashboardStats = Schema.Struct({
  source: Schema.Literal("persistent_mode_session_stats"),
  windows: Schema.Struct({
    today: PersistentModeStatsWindow,
    last7Days: PersistentModeStatsWindow,
    last30Days: PersistentModeStatsWindow,
    allTime: PersistentModeStatsWindow,
  }),
  totals: Schema.Struct({
    activeMs: NonNegativeInt,
    sessionCount: NonNegativeInt,
    continuationCount: NonNegativeInt,
    retryCount: NonNegativeInt,
    recoveryCount: NonNegativeInt,
    unavailableTokenCostAttribution: Schema.Boolean,
  }),
});
export type PersistentModeDashboardStats = typeof PersistentModeDashboardStats.Type;

export const UsageSummary = Schema.Struct({
  contractVersion: Schema.Number,
  readAt: Schema.String,
  timeZone: TrimmedNonEmptyString,
  sinceDay: UsageDay,
  untilDay: UsageDay,
  buckets: ForwardCompatibleArray(UsageBucket),
  sources: ForwardCompatibleArray(UsageSource),
  pricing: UsagePricing,
  scanDurationMs: NonNegativeInt,
  /** The filter the server applied; absent means unfiltered, including servers that predate filters. */
  modelFilter: Schema.optional(UsageModelFilter),
  /** Absent from servers that read every provider without asking. */
  accessRequests: Schema.optional(ForwardCompatibleArray(UsageAccessRequest)),
  /** Content digest of this summary's bucket payload for conditional `ifRevision` re-reads. */
  revision: Schema.optional(TrimmedNonEmptyString),
  /** True when `ifRevision` matched `revision`; `buckets` is empty and the caller reuses cached buckets. */
  notModified: Schema.optional(Schema.Literal(true)),
  /** Durable inference accounting from provider-turn storage; absent on older servers. */
  durableInference: Schema.optional(DurableInferenceAccounting),
  /** Durable persistent-mode session statistics; absent on older servers. */
  persistentMode: Schema.optional(PersistentModeDashboardStats),
});
export type UsageSummary = typeof UsageSummary.Type;

export class UsageReadError extends Schema.TaggedError<UsageReadError>()("UsageReadError", {
  reason: Schema.Literals(["scanFailed", "invalidWindow"]),
  detail: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Usage read failed (${this.reason}): ${this.detail}`;
  }
}
