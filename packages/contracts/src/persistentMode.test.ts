import { describe, expect, it } from "@effect/vitest";
import { IsoDateTime } from "./baseSchemas.ts";
import {
  PERSISTENT_MODE_PRESET_MS,
  PERSISTENT_MODE_PRESETS,
  computePersistentActiveElapsedMs,
  formatPersistentElapsed,
  formatPersistentRuntimeLimit,
  isPersistentActiveClockStatus,
  isPersistentPillVisibleStatus,
  isPersistentTerminalStatus,
  persistentStatusLabel,
  resolvePersistentMaxRuntimeMs,
} from "./persistentMode.ts";

describe("persistentMode contracts", () => {
  it("supports every requested runtime preset including custom and unlimited", () => {
    expect(PERSISTENT_MODE_PRESETS).toEqual([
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
    ]);
    expect(resolvePersistentMaxRuntimeMs("15m")).toBe(15 * 60 * 1000);
    expect(resolvePersistentMaxRuntimeMs("72h")).toBe(72 * 60 * 60 * 1000);
    expect(resolvePersistentMaxRuntimeMs("unlimited")).toBeNull();
    expect(PERSISTENT_MODE_PRESET_MS["24h"]).toBe(24 * 60 * 60 * 1000);
  });

  it("computes custom duration from separate days, hours, and minutes inputs", () => {
    expect(resolvePersistentMaxRuntimeMs("custom", { days: 7, hours: 0, minutes: 0 })).toBe(
      7 * 24 * 60 * 60 * 1000,
    );
    expect(resolvePersistentMaxRuntimeMs("custom", { days: 1, hours: 4, minutes: 30 })).toBe(
      ((24 + 4) * 60 + 30) * 60 * 1000,
    );
    expect(resolvePersistentMaxRuntimeMs("custom", { days: 0, hours: 0, minutes: 0 })).toBeNull();
    expect(resolvePersistentMaxRuntimeMs("custom", null)).toBeNull();
  });

  it("formats elapsed active execution time according to spec", () => {
    expect(formatPersistentElapsed(34 * 1000)).toBe("34s");
    expect(formatPersistentElapsed((12 * 60 + 46) * 1000)).toBe("12min 46s");
    expect(formatPersistentElapsed((2 * 3600 + 34 * 60 + 18) * 1000)).toBe("2h 34min 18s");
    expect(formatPersistentElapsed((86400 + 4 * 3600 + 12 * 60 + 55) * 1000)).toBe("1d 4h 12min");
    expect(formatPersistentElapsed(0)).toBe("0s");
  });

  it("formats maximum runtime limits cleanly", () => {
    expect(formatPersistentRuntimeLimit(null)).toBe("Unlimited");
    expect(formatPersistentRuntimeLimit(15 * 60 * 1000)).toBe("15min");
    expect(formatPersistentRuntimeLimit(2 * 60 * 60 * 1000)).toBe("2h");
    expect(formatPersistentRuntimeLimit((24 + 4) * 60 * 60 * 1000 + 12 * 60 * 1000)).toBe(
      "1d 4h 12min",
    );
  });

  it("only counts active execution time when clock status is active", () => {
    const startMs = Date.parse("2026-12-20T12:00:00.000Z");
    const startedAt = IsoDateTime.make("2026-12-20T12:00:00.000Z");
    expect(
      computePersistentActiveElapsedMs(
        { status: "running", activeElapsedMs: 60_000, activeStartedAt: startedAt },
        startMs + 30_000,
      ),
    ).toBe(90_000);
    expect(
      computePersistentActiveElapsedMs(
        { status: "paused", activeElapsedMs: 60_000, activeStartedAt: startedAt },
        startMs + 600_000,
      ),
    ).toBe(60_000);
    expect(
      computePersistentActiveElapsedMs(
        { status: "rate_limited", activeElapsedMs: 60_000, activeStartedAt: startedAt },
        startMs + 600_000,
      ),
    ).toBe(60_000);
    expect(
      computePersistentActiveElapsedMs(
        { status: "waiting_for_approval", activeElapsedMs: 60_000, activeStartedAt: startedAt },
        startMs + 600_000,
      ),
    ).toBe(60_000);
  });

  it("classifies lifecycle statuses accurately", () => {
    expect(isPersistentActiveClockStatus("running")).toBe(true);
    expect(isPersistentActiveClockStatus("verifying")).toBe(true);
    expect(isPersistentActiveClockStatus("continuing")).toBe(true);
    expect(isPersistentActiveClockStatus("paused")).toBe(false);
    expect(isPersistentActiveClockStatus("rate_limited")).toBe(false);
    expect(isPersistentActiveClockStatus("waiting_for_approval")).toBe(false);

    expect(isPersistentTerminalStatus("completed")).toBe(true);
    expect(isPersistentTerminalStatus("cancelled")).toBe(true);
    expect(isPersistentTerminalStatus("failed")).toBe(true);
    expect(isPersistentTerminalStatus("runtime_limit_reached")).toBe(true);
    expect(isPersistentTerminalStatus("running")).toBe(false);

    expect(isPersistentPillVisibleStatus("idle")).toBe(false);
    expect(isPersistentPillVisibleStatus("running")).toBe(true);
    expect(persistentStatusLabel("running")).toBe("Working");
    expect(persistentStatusLabel("runtime_limit_reached")).toBe("Limit reached");
  });
});
