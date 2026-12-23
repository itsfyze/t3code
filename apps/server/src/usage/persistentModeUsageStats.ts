import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { PersistentModeDashboardStats, PersistentModeStatsWindow } from "@t3tools/contracts";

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

function isInWindow(updatedAt: string | null, startedAt: string | null, nowMs: number, windowMs: number): boolean {
  const ts = Date.parse(updatedAt ?? startedAt ?? "");
  if (!Number.isFinite(ts)) return false;
  return ts >= nowMs - windowMs;
}

function isToday(ts: string | null, nowMs: number, timeZone: string): boolean {
  if (!ts) return false;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return false;
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return fmt.format(ms) === fmt.format(nowMs);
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
    longestSessionMs: win.longestSessionMs == null ? activeMs : Math.max(win.longestSessionMs, activeMs),
  };
}

function finalizeWindow(win: PersistentModeStatsWindow): PersistentModeStatsWindow {
  return {
    ...win,
    averageSessionMs: win.sessionCount > 0 ? Math.round(win.activeMs / win.sessionCount) : null,
    longestSessionMs: win.sessionCount > 0 ? (win.longestSessionMs ?? 0) : null,
  };
}

export const readPersistentModeDashboardStats = Effect.fn("readPersistentModeDashboardStats")(function* (input: { timeZone: string }) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* (sql<StatsRow>`
      SELECT session_id, thread_id, status, started_at, ended_at, active_elapsed_ms,
             continuations_count, retries_count, recovery_attempts, updated_at
      FROM persistent_mode_session_stats
      ORDER BY updated_at DESC
    ` as unknown as Effect.Effect<ReadonlyArray<StatsRow>>).pipe(
      Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<StatsRow>)),
    );

    const nowMs = Number(yield* Clock.currentTimeMillis);
    let today = emptyWindow();
    let last7 = emptyWindow();
    let last30 = emptyWindow();
    let all = emptyWindow();

    for (const row of rows) {
      all = addToWindow(all, row);
      if (isToday(row.updated_at ?? row.started_at, nowMs, input.timeZone)) today = addToWindow(today, row);
      if (isInWindow(row.updated_at, row.started_at, nowMs, 7 * 24 * 60 * 60 * 1000)) last7 = addToWindow(last7, row);
      if (isInWindow(row.updated_at, row.started_at, nowMs, 30 * 24 * 60 * 60 * 1000)) last30 = addToWindow(last30, row);
    }

    const allFinal = finalizeWindow(all);
    return {
      source: "persistent_mode_session_stats",
      windows: {
        today: finalizeWindow(today),
        last7Days: finalizeWindow(last7),
        last30Days: finalizeWindow(last30),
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
});
