import type { TurnTokenUsage } from "@t3tools/contracts";

export interface DurableInferenceUsageRecord {
  readonly inferenceId: string;
  readonly threadId: string;
  readonly providerThreadId: string | null;
  readonly providerName: string | null;
  readonly model: string | null;
  readonly environmentId: string | null;
  readonly accountKey: string | null;
  readonly persistentModeSessionId: string | null;
  readonly executionMode: "normal" | "persistent" | "native-goal" | "unknown";
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly estimatedCostUsd: number | null;
  readonly actualReportedCostUsd: number | null;
  readonly costSource: "priced" | "provider_reported" | "unpriced" | "unknown";
  readonly pricingModel: string | null;
  readonly pricingVersion: string | null;
  readonly usageStatus: "complete" | "partial" | "unavailable";
  readonly recordedAt: string | null;
  readonly dataCompleteness: "complete" | "partial" | "unavailable";
  readonly usageProvenance: "provider_turn";
}

export interface DurableUsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
  readonly actualReportedCostUsd: number;
  readonly hasEstimatedCost: boolean;
  readonly hasActualReportedCost: boolean;
  readonly hasUnknownPricing: boolean;
  readonly hasUsage: boolean;
  readonly recordCount: number;
}

export interface DurableUsageBreakdownBucket extends DurableUsageTotals {
  readonly key: string;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function normalizeTurnUsageRecord(input: {
  readonly inferenceId: string;
  readonly threadId: string;
  readonly providerThreadId: string | null;
  readonly providerName?: string | null;
  readonly model?: string | null;
  readonly environmentId?: string | null;
  readonly accountKey?: string | null;
  readonly persistentModeSessionId?: string | null;
  readonly executionMode?: "normal" | "persistent" | "native-goal" | "unknown";
  readonly turnTokenUsage: TurnTokenUsage | undefined;
  readonly recordedAt: string | null;
}): DurableInferenceUsageRecord | null {
  const usage = input.turnTokenUsage;
  if (!usage) return null;
  const usageAny = usage as unknown as Record<string, unknown>;
  const model = asString(input.model) ?? usage.models?.[0] ?? null;
  const estimatedCostUsd = asFiniteNumber(usage.estimatedCostUsd);
  // Actual provider-reported charges are separate from API-equivalent estimates.
  const actualReportedCostUsd =
    asFiniteNumber(usageAny["actualReportedCostUsd"]) ?? asFiniteNumber(usageAny["actualCostUsd"]);
  const usageStatus =
    usage.usageStatus === "complete" || usage.usageStatus === "partial"
      ? usage.usageStatus
      : "unavailable";
  const costSource =
    usage.costSource === "priced" ||
    usage.costSource === "provider_reported" ||
    usage.costSource === "unpriced"
      ? usage.costSource
      : actualReportedCostUsd !== null
        ? "provider_reported"
        : "unknown";
  return {
    inferenceId: input.inferenceId,
    threadId: input.threadId,
    providerThreadId: input.providerThreadId,
    providerName: asString(input.providerName),
    model,
    environmentId: asString(input.environmentId),
    accountKey: asString(input.accountKey),
    persistentModeSessionId: asString(input.persistentModeSessionId),
    executionMode: input.executionMode ?? "unknown",
    inputTokens: asFiniteNumber(usage.inputTokens),
    cachedInputTokens: asFiniteNumber(usage.cachedInputTokens),
    cacheCreationTokens: asFiniteNumber(usage.cacheCreationTokens),
    outputTokens: asFiniteNumber(usage.outputTokens),
    reasoningTokens: asFiniteNumber(usage.reasoningTokens),
    estimatedCostUsd,
    actualReportedCostUsd,
    costSource,
    pricingModel: asString(usage.pricingModel) ?? model,
    pricingVersion: asString(usage.pricingVersion),
    usageStatus,
    recordedAt: asString(input.recordedAt),
    dataCompleteness: usageStatus,
    usageProvenance: "provider_turn",
  };
}

export function aggregateDurableUsageRecords(
  records: ReadonlyArray<DurableInferenceUsageRecord>,
): DurableUsageTotals {
  const seen = new Set<string>();
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;
  let actualReportedCostUsd = 0;
  let hasEstimatedCost = false;
  let hasActualReportedCost = false;
  let hasUnknownPricing = false;
  let hasUsage = false;

  for (const record of records) {
    if (seen.has(record.inferenceId)) continue;
    seen.add(record.inferenceId);
    hasUsage = true;
    if (record.inputTokens !== null) inputTokens += record.inputTokens;
    if (record.outputTokens !== null) outputTokens += record.outputTokens;
    if (record.inputTokens !== null || record.outputTokens !== null) {
      totalTokens += (record.inputTokens ?? 0) + (record.outputTokens ?? 0);
    }
    if (record.estimatedCostUsd !== null) {
      estimatedCostUsd += record.estimatedCostUsd;
      hasEstimatedCost = true;
    } else if (record.costSource !== "provider_reported") {
      hasUnknownPricing = true;
    }
    if (record.actualReportedCostUsd !== null) {
      actualReportedCostUsd += record.actualReportedCostUsd;
      hasActualReportedCost = true;
    }
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd,
    actualReportedCostUsd,
    hasEstimatedCost,
    hasActualReportedCost,
    hasUnknownPricing,
    hasUsage,
    recordCount: seen.size,
  };
}

export function aggregateDurableUsageByKey(
  records: ReadonlyArray<DurableInferenceUsageRecord>,
  keyOf: (record: DurableInferenceUsageRecord) => string | null,
): ReadonlyArray<DurableUsageBreakdownBucket> {
  const groups = new Map<string, DurableInferenceUsageRecord[]>();
  for (const record of records) {
    const key = keyOf(record);
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(record);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .map(([key, group]) => ({ key, ...aggregateDurableUsageRecords(group) }))
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens);
}
