import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { PersistentModeDashboardStats, PersistentModeStatsWindow } from "@t3tools/contracts";
import { makeUsageDayFormatter } from "./usageAggregation.ts";

type StatsRow = {
  session_id: string;
  thread_id: string;
  status: string;
  started_at: string | null;
  ended_at: string | null;
  active_elapsed_ms: number | null;
  continuations_count: number | null;
  retries_count: number | null;
  recovery_attempts: number | null;
  updated_at: string;
};

function emptyWindow(): PersistentModeStatsWindow {
  return {
    activeMs: 0,
    sessionCount: 0,
    completedCount: 0,
    cancelledCount: 0,
    failedCount: 0,
    blockedCount: 0,
    interruptedCount: 0,
    continuationCount: 0,
    retryCount: 0,
    recoveryCount: 0,
    averageSessionMs: null,
    longestSessionMs: null,
  };
}

function isInWindow(startedAt: string | null, nowMs: number, windowMs: number): boolean {
  const ts = Date.parse(startedAt ?? "");
  if (!Number.isFinite(ts)) return false;
  return ts >= nowMs - windowMs;
}

function dayOrdinal(day: string | null): number | null {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [year, month, date] = day.split("-").map(Number);
  return Math.floor(Date.UTC(year!, month! - 1, date!) / 86_400_000);
}

function addToWindow(win: PersistentModeStatsWindow, row: StatsRow): PersistentModeStatsWindow {
  const activeMs = Math.max(0, Number(row.active_elapsed_ms ?? 0));
  const status = String(row.status ?? "");
  return {
    activeMs: win.activeMs + activeMs,
    sessionCount: win.sessionCount + 1,
    completedCount: win.completedCount + (status === "completed" ? 1 : 0),
    cancelledCount: win.cancelledCount + (status === "cancelled" ? 1 : 0),
    failedCount: win.failedCount + (status === "failed" ? 1 : 0),
    blockedCount: win.blockedCount + (status === "blocked" ? 1 : 0),
    interruptedCount: win.interruptedCount + (status === "interrupted" ? 1 : 0),
    continuationCount: win.continuationCount + Math.max(0, Number(row.continuations_count ?? 0)),
    retryCount: win.retryCount + Math.max(0, Number(row.retries_count ?? 0)),
    recoveryCount: win.recoveryCount + Math.max(0, Number(row.recovery_attempts ?? 0)),
    averageSessionMs: null,
    longestSessionMs:
      win.longestSessionMs == null ? activeMs : Math.max(win.longestSessionMs, activeMs),
  };
}

function finalizeWindow(win: PersistentModeStatsWindow): PersistentModeStatsWindow {
  return {
    ...win,
    averageSessionMs: win.sessionCount > 0 ? Math.round(win.activeMs / win.sessionCount) : null,
    longestSessionMs: win.sessionCount > 0 ? (win.longestSessionMs ?? 0) : null,
  };
}

export const readPersistentModeDashboardStats = Effect.fn("readPersistentModeDashboardStats")(
  function* (input: { timeZone: string }) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* (
      sql<StatsRow>`
      SELECT session_id, thread_id, status, started_at, ended_at, active_elapsed_ms,
             continuations_count, retries_count, recovery_attempts, updated_at
      FROM persistent_mode_session_stats
      ORDER BY updated_at DESC
    ` as unknown as Effect.Effect<ReadonlyArray<StatsRow>>
    ).pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<StatsRow>)));

    const nowMs = Number(yield* Clock.currentTimeMillis);
    const toDay = makeUsageDayFormatter(input.timeZone);
    const todayOrdinal = dayOrdinal(toDay(nowMs));
    let today = emptyWindow();
    let last7 = emptyWindow();
    let last30 = emptyWindow();
    let all = emptyWindow();

    for (const row of rows) {
      all = addToWindow(all, row);
      if (isInWindow(row.started_at, nowMs, 7 * 24 * 60 * 60 * 1000))
        last7 = addToWindow(last7, { ...row, active_elapsed_ms: 0 });
      if (isInWindow(row.started_at, nowMs, 30 * 24 * 60 * 60 * 1000))
        last30 = addToWindow(last30, { ...row, active_elapsed_ms: 0 });
      const startDay = dayOrdinal(toDay(Date.parse(row.started_at ?? "")));
      if (todayOrdinal !== null && startDay === todayOrdinal)
        today = addToWindow(today, { ...row, active_elapsed_ms: 0 });
    }

    const snapshots = yield* (
      sql<{
        session_id: string;
        observed_at: string;
        active_elapsed_ms: number | null;
      }>`
      SELECT session_id, observed_at, active_elapsed_ms
      FROM persistent_mode_activity_snapshots
      ORDER BY session_id, observed_at
    ` as unknown as Effect.Effect<
        ReadonlyArray<{
          session_id: string;
          observed_at: string;
          active_elapsed_ms: number | null;
        }>
      >
    ).pipe(Effect.catchCause(() => Effect.succeed([])));
    const previousBySession = new Map<string, number>();
    const deltaByWindow = {
      today: new Map<string, number>(),
      last7: new Map<string, number>(),
      last30: new Map<string, number>(),
      all: new Map<string, number>(),
    };
    for (const snapshot of snapshots) {
      const active = Math.max(0, Number(snapshot.active_elapsed_ms ?? 0));
      const previous = previousBySession.get(snapshot.session_id) ?? 0;
      const delta = Math.max(0, active - previous);
      previousBySession.set(snapshot.session_id, Math.max(previous, active));
      const ordinal = dayOrdinal(toDay(Date.parse(snapshot.observed_at)));
      if (ordinal === null || todayOrdinal === null) continue;
      deltaByWindow.all.set(
        snapshot.session_id,
        (deltaByWindow.all.get(snapshot.session_id) ?? 0) + delta,
      );
      if (ordinal === todayOrdinal)
        deltaByWindow.today.set(
          snapshot.session_id,
          (deltaByWindow.today.get(snapshot.session_id) ?? 0) + delta,
        );
      if (ordinal >= todayOrdinal - 6 && ordinal <= todayOrdinal)
        deltaByWindow.last7.set(
          snapshot.session_id,
          (deltaByWindow.last7.get(snapshot.session_id) ?? 0) + delta,
        );
      if (ordinal >= todayOrdinal - 29 && ordinal <= todayOrdinal)
        deltaByWindow.last30.set(
          snapshot.session_id,
          (deltaByWindow.last30.get(snapshot.session_id) ?? 0) + delta,
        );
    }
    for (const row of rows) {
      if (!deltaByWindow.all.has(row.session_id))
        deltaByWindow.all.set(row.session_id, Math.max(0, Number(row.active_elapsed_ms ?? 0)));
    }
    const applyActivity = (win: PersistentModeStatsWindow, values: Map<string, number>) => {
      const perSession = [...values.values()];
      const activeMs = perSession.reduce((total, value) => total + value, 0);
      const longestSessionMs =
        perSession.length > 0
          ? perSession.reduce((longest, value) => Math.max(longest, value), 0)
          : null;
      return finalizeWindow({ ...win, activeMs, longestSessionMs });
    };

    const allFinal = applyActivity(all, deltaByWindow.all);
    return {
      source: "persistent_mode_session_stats",
      windows: {
        today: applyActivity(today, deltaByWindow.today),
        last7Days: applyActivity(last7, deltaByWindow.last7),
        last30Days: applyActivity(last30, deltaByWindow.last30),
        allTime: allFinal,
      },
      totals: {
        activeMs: allFinal.activeMs,
        sessionCount: allFinal.sessionCount,
        continuationCount: allFinal.continuationCount,
        retryCount: allFinal.retryCount,
        recoveryCount: allFinal.recoveryCount,
        unavailableTokenCostAttribution: true,
      },
    } satisfies PersistentModeDashboardStats;
  },
);
