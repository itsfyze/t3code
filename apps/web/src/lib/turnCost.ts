import type { TurnTokenUsage } from "@t3tools/contracts";

export interface TurnCostAggregate {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
  readonly hasCost: boolean;
  readonly hasUnknownCost: boolean;
  readonly hasUsage: boolean;
}

export function aggregateTurnTokenUsage(
  usages: ReadonlyArray<TurnTokenUsage | undefined | null>,
): TurnCostAggregate {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;
  let hasCost = false;
  let hasUnknownCost = false;
  let hasUsage = false;

  for (const usage of usages) {
    if (!usage) continue;
    hasUsage = true;
    if (typeof usage.inputTokens === "number") inputTokens += usage.inputTokens;
    if (typeof usage.outputTokens === "number") outputTokens += usage.outputTokens;
    if (typeof usage.inputTokens === "number" || typeof usage.outputTokens === "number") {
      totalTokens += (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    }
    if (typeof usage.estimatedCostUsd === "number" && Number.isFinite(usage.estimatedCostUsd)) {
      estimatedCostUsd += usage.estimatedCostUsd;
      hasCost = true;
    } else if (usage.costSource === "unpriced" || usage.usageStatus !== "complete") {
      hasUnknownCost = true;
    }
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd,
    hasCost,
    hasUnknownCost,
    hasUsage,
  };
}

export function formatUsdCost(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "n/a";
  if (value === 0) return "$0.00";
  if (value < 0.0001) return "<$0.0001";
  if (value < 0.01) return `~$${value.toFixed(4)}`;
  if (value < 1) return `~$${value.toFixed(3)}`;
  return `~$${value.toFixed(2)}`;
}
