import { describe, expect, it } from "vite-plus/test";

import { aggregateTurnTokenUsage, formatUsdCost } from "./turnCost";

describe("aggregateTurnTokenUsage", () => {
  it("sums tokens and estimated cost across turns", () => {
    const agg = aggregateTurnTokenUsage([
      {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 40,
        estimatedCostUsd: 0.01,
        costSource: "priced",
      },
      {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 200,
        outputTokens: 80,
        estimatedCostUsd: 0.02,
        costSource: "priced",
      },
    ]);
    expect(agg.hasUsage).toBe(true);
    expect(agg.hasCost).toBe(true);
    expect(agg.hasUnknownCost).toBe(false);
    expect(agg.inputTokens).toBe(300);
    expect(agg.outputTokens).toBe(120);
    expect(agg.totalTokens).toBe(420);
    expect(agg.estimatedCostUsd).toBeCloseTo(0.03, 8);
  });

  it("marks totals partial when pricing is missing", () => {
    const agg = aggregateTurnTokenUsage([
      {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 40,
        estimatedCostUsd: 0.01,
        costSource: "priced",
      },
      {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 50,
        outputTokens: 10,
        costSource: "unpriced",
      },
    ]);
    expect(agg.hasCost).toBe(true);
    expect(agg.hasUnknownCost).toBe(true);
    expect(agg.totalTokens).toBe(200);
    expect(agg.estimatedCostUsd).toBeCloseTo(0.01, 8);
  });

  it("returns unknown cost when there is no priced usage", () => {
    const agg = aggregateTurnTokenUsage([
      {
        usageStatus: "unavailable",
        usageScope: "main_agent",
        hasSubagents: false,
        costSource: "unpriced",
      },
    ]);
    expect(agg.hasUsage).toBe(true);
    expect(agg.hasCost).toBe(false);
    expect(agg.hasUnknownCost).toBe(true);
  });
});

describe("formatUsdCost", () => {
  it("formats small and normal values", () => {
    expect(formatUsdCost(0.084)).toBe("~$0.084");
    expect(formatUsdCost(0.002)).toBe("~$0.0020");
    expect(formatUsdCost(1.234)).toBe("~$1.23");
  });
});
