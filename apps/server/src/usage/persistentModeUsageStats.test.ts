import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import { readPersistentModeDashboardStats } from "./persistentModeUsageStats.ts";

describe("persistent mode usage stats", () => {
  it.effect("attributes active-time deltas to their actual days", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const nowMs = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-25T12:00:00.000Z"));
      yield* TestClock.setTime(nowMs);
      const iso = (offset: number) => DateTime.formatIso(DateTime.makeUnsafe(nowMs + offset));
      yield* sql`
        INSERT INTO persistent_mode_session_stats
          (session_id, thread_id, status, objective, started_at, active_elapsed_ms, updated_at, payload_json)
        VALUES (${"session-1"}, ${"thread-1"}, ${"running"}, ${"objective"}, ${iso(-9 * 86_400_000)}, ${160_000}, ${iso(0)}, ${"{}"})
      `;
      yield* sql`
        INSERT INTO persistent_mode_activity_snapshots
          (session_id, observed_at, active_elapsed_ms, continuations_count, retries_count, recovery_attempts)
        VALUES
          (${"session-1"}, ${iso(-8 * 86_400_000)}, ${60_000}, 0, 0, 0),
          (${"session-1"}, ${iso(-1 * 86_400_000)}, ${120_000}, 0, 0, 0),
          (${"session-1"}, ${iso(0)}, ${160_000}, 0, 0, 0)
      `;

      const result = yield* readPersistentModeDashboardStats({ timeZone: "UTC" });
      expect(result.windows.today.activeMs).toBe(40_000);
      expect(result.windows.last7Days.activeMs).toBe(100_000);
      expect(result.windows.last30Days.activeMs).toBe(160_000);
      expect(result.windows.allTime.activeMs).toBe(160_000);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );
});
