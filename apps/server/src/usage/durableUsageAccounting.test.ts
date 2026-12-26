import { describe, expect, it } from "vite-plus/test";

import {
  aggregateDurableUsageByKey,
  aggregateDurableUsageRecords,
  normalizeTurnUsageRecord,
} from "./durableUsageAccounting.ts";

describe("durableUsageAccounting", () => {
  it("normalizes a provider turn usage record", () => {
    const record = normalizeTurnUsageRecord({
      inferenceId: "turn-1",
      threadId: "thread-1",
      providerThreadId: "pthread-1",
      providerName: "codex",
      model: "gpt-5.2",
      environmentId: "env-1",
      turnTokenUsage: {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 50,
        estimatedCostUsd: 0.01,
        costSource: "priced",
        pricingModel: "gpt-5.2",
        pricingVersion: "v1",
      },
      recordedAt: "2026-12-22T00:00:00.000Z",
    });
    expect(record?.inferenceId).toBe("turn-1");
    expect(record?.estimatedCostUsd).toBe(0.01);
    expect(record?.dataCompleteness).toBe("complete");
  });

  it("dedupes repeated inference ids and preserves unknown pricing", () => {
    const a = normalizeTurnUsageRecord({
      inferenceId: "turn-1",
      threadId: "thread-1",
      providerThreadId: "pthread-1",
      providerName: "codex",
      model: "gpt-5.2",
      turnTokenUsage: {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 50,
        estimatedCostUsd: 0.01,
        costSource: "priced",
      },
      recordedAt: "2026-12-22T00:00:00.000Z",
    });
    const b = normalizeTurnUsageRecord({
      inferenceId: "turn-1",
      threadId: "thread-1",
      providerThreadId: "pthread-1",
      providerName: "codex",
      model: "gpt-5.2",
      turnTokenUsage: {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 50,
        estimatedCostUsd: 0.01,
        costSource: "priced",
      },
      recordedAt: "2026-12-22T00:00:00.000Z",
    });
    const c = normalizeTurnUsageRecord({
      inferenceId: "turn-2",
      threadId: "thread-1",
      providerThreadId: "pthread-1",
      providerName: "codex",
      model: "unknown-model",
      turnTokenUsage: {
        usageStatus: "partial",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 10,
        outputTokens: 5,
        costSource: "unpriced",
      },
      recordedAt: "2026-12-22T00:00:00.000Z",
    });
    const totals = aggregateDurableUsageRecords([a!, b!, c!]);
    expect(totals.recordCount).toBe(2);
    expect(totals.totalTokens).toBe(165);
    expect(totals.estimatedCostUsd).toBeCloseTo(0.01, 8);
    expect(totals.hasUnknownPricing).toBe(true);
  });

  it("aggregates breakdowns by key", () => {
    const records = [
      normalizeTurnUsageRecord({
        inferenceId: "t1",
        threadId: "th1",
        providerThreadId: null,
        providerName: "codex",
        model: "gpt-5.2",
        turnTokenUsage: {
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 10,
          outputTokens: 10,
          estimatedCostUsd: 0.01,
          costSource: "priced",
        },
        recordedAt: null,
      })!,
      normalizeTurnUsageRecord({
        inferenceId: "t2",
        threadId: "th1",
        providerThreadId: null,
        providerName: "claudeCode",
        model: "claude-sonnet",
        turnTokenUsage: {
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 10,
          outputTokens: 10,
          estimatedCostUsd: 0.02,
          costSource: "priced",
        },
        recordedAt: null,
      })!,
    ];
    const byProvider = aggregateDurableUsageByKey(records, (r) => r.providerName);
    expect(byProvider.map((b) => b.key)).toEqual(["claudeCode", "codex"]);
  });
  it("preserves stored estimate and separates actual reported charges", () => {
    const record = normalizeTurnUsageRecord({
      inferenceId: "turn-a",
      threadId: "thread-1",
      providerThreadId: "pthread-1",
      providerName: "codex",
      model: "gpt-5.2",
      turnTokenUsage: {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 10,
        outputTokens: 5,
        estimatedCostUsd: 0.123,
        costSource: "priced",
        pricingVersion: "rates-v1",
        actualReportedCostUsd: 0.2,
      } as unknown as import("@t3tools/contracts").TurnTokenUsage,
      recordedAt: "2026-12-22T00:00:00.000Z",
    });
    expect(record?.estimatedCostUsd).toBe(0.123);
    expect(record?.actualReportedCostUsd).toBe(0.2);
    expect(record?.pricingVersion).toBe("rates-v1");
  });
});
