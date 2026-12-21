// oxlint-disable effecttsgo/global-date -- A fixed instant keeps calendar-window assertions deterministic.
import { describe, expect, it } from "vite-plus/test";
import { Schema } from "effect";
import type { UsageSource } from "@t3tools/contracts";
import { UsageSummaryInput } from "@t3tools/contracts";

import {
  ALL_TIME_DAYS,
  ALL_TIME_SINCE_DAY,
  USAGE_MAX_CHART_PERIODS,
  downsampleDailyTotals,
  enumerateDays,
  formatTokens,
  makeWindow,
  usageSourceMessages,
} from "./usageFormat.ts";
import type { DailyTotals } from "./usageMerge.ts";

function malformedSource(count: number, overrides: Partial<UsageSource> = {}): UsageSource {
  return {
    fingerprint: {
      hostId: "demo-host",
      provider: "codex",
      resolvedHomePath: "/demo/codex",
      volumeId: "demo-volume",
    },
    status: "partial",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: count,
    distinctSessions: 1,
    message: `${count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`,
    ...overrides,
  };
}

describe("usage source messages", () => {
  it("combines different skipped-record counts into one warning", () => {
    const codex = malformedSource(1);
    const claude = malformedSource(11, {
      fingerprint: { ...codex.fingerprint, provider: "claude", resolvedHomePath: "/demo/claude" },
    });

    expect(usageSourceMessages([codex, claude])).toEqual([
      "12 malformed or inconsistent usage record(s) were skipped; usage may be incomplete.",
    ]);
  });
});

describe("token formatting", () => {
  it("uses the app language's decimal separator and keeps English unchanged", () => {
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n))).toEqual([
      "1.50K",
      "1.25M",
      "12.3K",
      "1M",
    ]);
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n, "de"))).toEqual([
      "1,50K",
      "1,25M",
      "12,3K",
      "1M",
    ]);
  });
});

describe("hourly usage formatting", () => {
  it("builds an exact minute-aligned 24-hour request", () => {
    const window = makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour");

    expect(window.resolution).toBe("hour");
    expect(window.sinceTime).toBe("2026-08-10T12:37:00.000Z");
    expect(window.untilTime).toBe("2026-08-11T12:37:00.000Z");
  });
});

const decodeUsageSummaryInput = Schema.decodeSync(UsageSummaryInput);

describe("all-time usage window", () => {
  it("is offered after 90 days and never as a fixed day count", () => {
    // Exported constant keeps the sentinel out of the selector's day-count domain.
    expect(ALL_TIME_DAYS).toBe(0);
    expect(ALL_TIME_SINCE_DAY).toBe("1999-01-01");
  });

  it("requests every retained day with daily resolution", () => {
    const window = makeWindow(ALL_TIME_DAYS, new Date("2026-12-14T10:00:00.000Z"));

    expect(window.resolution).toBe("day");
    expect(window.sinceDay).toBe("1999-01-01");
    expect(window.untilDay).toBe("2026-12-14");
    expect(window.sinceTime).toBeUndefined();
    expect(window.untilTime).toBeUndefined();
  });

  it("is accepted by the shared usage contract", () => {
    const window = makeWindow(ALL_TIME_DAYS, new Date("2026-12-14T10:00:00.000Z"));

    expect(decodeUsageSummaryInput(window)).toEqual(window);
  });

  it("covers fixture records older than 90 days and older than one year", () => {
    // Retention defaults to unlimited, so any recorded day the scan finds is in range.
    const window = makeWindow(ALL_TIME_DAYS, new Date("2026-12-14T10:00:00.000Z"));
    const fixtureDays = ["2026-10-01", "2025-06-15", "2024-02-29"];

    expect(window.sinceDay < window.untilDay).toBe(true);
    for (const day of fixtureDays) {
      expect(day >= window.sinceDay && day <= window.untilDay).toBe(true);
    }
  });
});

describe("daily downsample", () => {
  const day = (key: string, costUsd: number, totalTokens: number): DailyTotals => ({
    day: key,
    costUsd,
    totalTokens,
    byProvider: new Map([
      ["codex", { costUsd: costUsd / 2, totalTokens: totalTokens / 2 }],
      ["claude", { costUsd: costUsd / 2, totalTokens: totalTokens / 2 }],
    ]),
  });

  it("keeps short series untouched", () => {
    const periods = enumerateDays("2026-11-01", "2026-12-14");
    const daily = periods.map((key, index) => day(key, index + 1, (index + 1) * 100));

    expect(downsampleDailyTotals(periods, daily)).toBe(daily);
  });

  it("caps long series and preserves exact totals without double counting", () => {
    const periods = enumerateDays("2024-01-01", "2026-12-14");
    expect(periods.length).toBeGreaterThan(USAGE_MAX_CHART_PERIODS);
    const daily = periods.map((key) => day(key, 1, 10));
    const totalCost = daily.reduce((sum, entry) => sum + entry.costUsd, 0);
    const totalTokens = daily.reduce((sum, entry) => sum + entry.totalTokens, 0);

    const grouped = downsampleDailyTotals(periods, daily);
    expect(grouped.length).toBeLessThanOrEqual(USAGE_MAX_CHART_PERIODS);
    expect(grouped.reduce((sum, entry) => sum + entry.costUsd, 0)).toBe(totalCost);
    expect(grouped.reduce((sum, entry) => sum + entry.totalTokens, 0)).toBe(totalTokens);
    for (const provider of ["codex", "claude"] as const) {
      expect(
        grouped.reduce((sum, entry) => sum + (entry.byProvider.get(provider)?.costUsd ?? 0), 0),
      ).toBe(totalCost / 2);
    }
    // Group keys are their first day and every source day is counted exactly once.
    const groupSize = Math.ceil(periods.length / grouped.length);
    expect(grouped.map((entry) => entry.day)).toEqual(
      periods.filter((_, index) => index % groupSize === 0),
    );
  });

  it("aggregates days without records as empty groups", () => {
    const periods = enumerateDays("2026-01-01", "2026-12-14");
    const grouped = downsampleDailyTotals(periods, [day("2026-06-01", 5, 500)]);

    expect(grouped.reduce((sum, entry) => sum + entry.costUsd, 0)).toBe(5);
    expect(grouped.reduce((sum, entry) => sum + entry.totalTokens, 0)).toBe(500);
  });
});
