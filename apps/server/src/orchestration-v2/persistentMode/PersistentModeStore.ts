import { PersistentModeSession, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeSession = Schema.decodeUnknownSync(Schema.fromJsonString(PersistentModeSession));
const encodeSession = Schema.encodeSync(Schema.fromJsonString(PersistentModeSession));
const encodeStatsPayload = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface PersistentModeSessionStatsRow {
  readonly sessionId: string;
  readonly threadId: string;
  readonly status: string;
  readonly objective: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly activeElapsedMs: number;
  readonly continuationsCount: number;
  readonly retriesCount: number;
  readonly recoveryAttempts: number;
  readonly tokenInput: number | null;
  readonly tokenOutput: number | null;
  readonly tokenCached: number | null;
  readonly tokenReasoning: number | null;
  readonly estimatedCostUsd: number | null;
  readonly actualReportedCostUsd: number | null;
  readonly providerName: string | null;
  readonly accountKey: string | null;
  readonly model: string | null;
  readonly environmentId: string | null;
  readonly updatedAt: string;
}

export class PersistentModeStore extends Context.Service<
  PersistentModeStore,
  {
    readonly get: (threadId: ThreadId) => Effect.Effect<PersistentModeSession | null>;
    readonly upsert: (session: PersistentModeSession) => Effect.Effect<void>;
    readonly remove: (threadId: ThreadId) => Effect.Effect<void>;
    readonly listActive: () => Effect.Effect<ReadonlyArray<PersistentModeSession>>;
    readonly listAll: () => Effect.Effect<ReadonlyArray<PersistentModeSession>>;
    readonly upsertStats: (session: PersistentModeSession) => Effect.Effect<void>;
    readonly listStats: () => Effect.Effect<ReadonlyArray<PersistentModeSessionStatsRow>>;
  }
>()("t3/orchestration-v2/persistentMode/PersistentModeStore") {}

function parseRow(raw: unknown): PersistentModeSession | null {
  if (typeof raw !== "object" || raw === null || !("payload_json" in raw)) {
    return null;
  }
  const payloadJson = (raw as { readonly payload_json?: unknown }).payload_json;
  if (typeof payloadJson !== "string") return null;
  try {
    return decodeSession(payloadJson);
  } catch {
    return null;
  }
}

export const layer = Layer.effect(
  PersistentModeStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Defensive ensure so isolated unit tests or partial setups work seamlessly.
    yield* sql`
      CREATE TABLE IF NOT EXISTS persistent_mode_sessions (
        thread_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `.pipe(Effect.ignoreCause);

    const get: PersistentModeStore["Service"]["get"] = (threadId) =>
      sql`
        SELECT payload_json
        FROM persistent_mode_sessions
        WHERE thread_id = ${threadId}
        LIMIT 1
      `.pipe(
        Effect.map((rows) => (rows.length > 0 ? parseRow(rows[0]) : null)),
        Effect.catchCause((cause) =>
          Effect.logWarning("persistent-mode.store.get-failed", { threadId, cause }).pipe(
            Effect.as(null),
          ),
        ),
      );

    const upsert: PersistentModeStore["Service"]["upsert"] = Effect.fn(
      "PersistentModeStore.upsert",
    )(function* (session) {
      const json = encodeSession(session);
      const enabledInt = session.config.enabled ? 1 : 0;
      yield* sql`
          INSERT INTO persistent_mode_sessions (thread_id, status, enabled, payload_json, updated_at)
          VALUES (${session.threadId}, ${session.status}, ${enabledInt}, ${json}, ${session.updatedAt})
          ON CONFLICT(thread_id) DO UPDATE SET
            status = excluded.status,
            enabled = excluded.enabled,
            payload_json = excluded.payload_json,
            updated_at = excluded.updated_at
        `.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("persistent-mode.store.upsert-failed", {
            threadId: session.threadId,
            cause,
          }),
        ),
      );
    });

    const remove: PersistentModeStore["Service"]["remove"] = (threadId) =>
      sql`
        DELETE FROM persistent_mode_sessions
        WHERE thread_id = ${threadId}
      `.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("persistent-mode.store.remove-failed", { threadId, cause }),
        ),
      );

    const listActive: PersistentModeStore["Service"]["listActive"] = () =>
      sql`
        SELECT payload_json
        FROM persistent_mode_sessions
        WHERE enabled = 1
          AND status NOT IN ('idle', 'completed', 'cancelled', 'failed', 'runtime_limit_reached')
        ORDER BY updated_at DESC
      `.pipe(
        Effect.map((rows) =>
          rows.map(parseRow).filter((s): s is PersistentModeSession => s !== null),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("persistent-mode.store.list-active-failed", { cause }).pipe(
            Effect.as([] as ReadonlyArray<PersistentModeSession>),
          ),
        ),
      );

    const listAll: PersistentModeStore["Service"]["listAll"] = () =>
      sql`
        SELECT payload_json
        FROM persistent_mode_sessions
        ORDER BY updated_at DESC
      `.pipe(
        Effect.map((rows) =>
          rows.map(parseRow).filter((s): s is PersistentModeSession => s !== null),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("persistent-mode.store.list-all-failed", { cause }).pipe(
            Effect.as([] as ReadonlyArray<PersistentModeSession>),
          ),
        ),
      );

    const upsertStats: PersistentModeStore["Service"]["upsertStats"] = Effect.fn(
      "PersistentModeStore.upsertStats",
    )(function* (session) {
      const sessionId = session.persistenceSessionId ?? `legacy:${session.threadId}`;
      const payload = yield* encodeStatsPayload({
        sessionId,
        threadId: session.threadId,
        status: session.status,
        objective: session.objective,
        startedAt: session.wallClockStartedAt,
        endedAt: session.completedAt,
        activeElapsedMs: session.activeElapsedMs,
        continuationsCount: Math.max(0, session.iteration),
        retriesCount: Math.max(0, session.consecutiveFailures),
        recoveryAttempts: Math.max(0, session.recoveryAttempts ?? 0),
        providerName: session.providerCompatibility?.driver ?? null,
        accountKey: session.modelSelection?.instanceId ?? null,
        model: session.modelSelection?.model ?? null,
        environmentId: null,
        updatedAt: session.updatedAt,
      }).pipe(Effect.orElseSucceed(() => "{}"));
      const activeElapsedMs = Math.max(0, Math.floor(session.activeElapsedMs ?? 0));
      const continuationsCount = Math.max(0, Math.floor(session.iteration ?? 0));
      const retriesCount = Math.max(0, Math.floor(session.consecutiveFailures ?? 0));
      const recoveryAttempts = Math.max(0, Math.floor(session.recoveryAttempts ?? 0));
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const previous = yield* sql<{
              updated_at: string | null;
              active_elapsed_ms: number | null;
              continuations_count: number | null;
              retries_count: number | null;
              recovery_attempts: number | null;
            }>`
          SELECT updated_at, active_elapsed_ms, continuations_count, retries_count, recovery_attempts
          FROM persistent_mode_session_stats WHERE session_id = ${sessionId} LIMIT 1
        `;
            const previousRow = previous[0];
            if (previousRow?.updated_at) {
              yield* sql`
            INSERT INTO persistent_mode_activity_snapshots
              (session_id, observed_at, active_elapsed_ms, continuations_count, retries_count, recovery_attempts)
            VALUES (
              ${sessionId}, ${previousRow.updated_at}, ${Math.max(0, Number(previousRow.active_elapsed_ms ?? 0))},
              ${Math.max(0, Number(previousRow.continuations_count ?? 0))},
              ${Math.max(0, Number(previousRow.retries_count ?? 0))},
              ${Math.max(0, Number(previousRow.recovery_attempts ?? 0))}
            )
            ON CONFLICT(session_id, observed_at) DO UPDATE SET
              active_elapsed_ms = MAX(active_elapsed_ms, excluded.active_elapsed_ms),
              continuations_count = MAX(continuations_count, excluded.continuations_count),
              retries_count = MAX(retries_count, excluded.retries_count),
              recovery_attempts = MAX(recovery_attempts, excluded.recovery_attempts)
          `;
            }
            yield* sql`
          INSERT INTO persistent_mode_activity_snapshots
            (session_id, observed_at, active_elapsed_ms, continuations_count, retries_count, recovery_attempts)
          VALUES (${sessionId}, ${session.updatedAt}, ${activeElapsedMs}, ${continuationsCount}, ${retriesCount}, ${recoveryAttempts})
          ON CONFLICT(session_id, observed_at) DO UPDATE SET
            active_elapsed_ms = MAX(active_elapsed_ms, excluded.active_elapsed_ms),
            continuations_count = MAX(continuations_count, excluded.continuations_count),
            retries_count = MAX(retries_count, excluded.retries_count),
            recovery_attempts = MAX(recovery_attempts, excluded.recovery_attempts)
        `;
          }).pipe(
            Effect.flatMap(
              () => sql`
        INSERT INTO persistent_mode_session_stats (
          session_id, thread_id, status, objective, started_at, ended_at, active_elapsed_ms,
          continuations_count, retries_count, recovery_attempts,
          token_input, token_output, token_cached, token_reasoning,
          estimated_cost_usd, actual_reported_cost_usd,
          provider_name, account_key, model, environment_id, updated_at, payload_json
        ) VALUES (
          ${sessionId}, ${session.threadId}, ${session.status}, ${session.objective ?? ""},
          ${session.wallClockStartedAt ?? null}, ${session.completedAt ?? null}, ${activeElapsedMs},
          ${continuationsCount}, ${retriesCount}, ${recoveryAttempts},
          NULL, NULL, NULL, NULL,
          NULL, NULL,
          ${session.providerCompatibility?.driver ?? null}, ${session.modelSelection?.instanceId ?? null}, ${session.modelSelection?.model ?? null}, NULL, ${session.updatedAt}, ${payload}
        )
        ON CONFLICT(session_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          status = excluded.status,
          objective = excluded.objective,
          started_at = excluded.started_at,
          ended_at = excluded.ended_at,
          active_elapsed_ms = excluded.active_elapsed_ms,
          continuations_count = excluded.continuations_count,
          retries_count = excluded.retries_count,
          recovery_attempts = excluded.recovery_attempts,
          provider_name = COALESCE(excluded.provider_name, persistent_mode_session_stats.provider_name),
          account_key = COALESCE(excluded.account_key, persistent_mode_session_stats.account_key),
          model = COALESCE(excluded.model, persistent_mode_session_stats.model),
          environment_id = COALESCE(excluded.environment_id, persistent_mode_session_stats.environment_id),
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json
        `,
            ),
          ),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("persistent-mode.store.upsert-stats-failed", {
              threadId: session.threadId,
              sessionId,
              cause,
            }),
          ),
        );
    });

    const listStats: PersistentModeStore["Service"]["listStats"] = () =>
      (
        sql<Record<string, unknown>>`
        SELECT session_id, thread_id, status, objective, started_at, ended_at, active_elapsed_ms,
               continuations_count, retries_count, recovery_attempts,
               token_input, token_output, token_cached, token_reasoning,
               estimated_cost_usd, actual_reported_cost_usd,
               provider_name, account_key, model, environment_id, updated_at
        FROM persistent_mode_session_stats
        ORDER BY updated_at DESC
      ` as unknown as Effect.Effect<ReadonlyArray<Record<string, unknown>>>
      ).pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            sessionId: String(row.session_id),
            threadId: String(row.thread_id),
            status: String(row.status),
            objective: String(row.objective ?? ""),
            startedAt: row.started_at == null ? null : String(row.started_at),
            endedAt: row.ended_at == null ? null : String(row.ended_at),
            activeElapsedMs: Number(row.active_elapsed_ms ?? 0),
            continuationsCount: Number(row.continuations_count ?? 0),
            retriesCount: Number(row.retries_count ?? 0),
            recoveryAttempts: Number(row.recovery_attempts ?? 0),
            tokenInput: row.token_input == null ? null : Number(row.token_input),
            tokenOutput: row.token_output == null ? null : Number(row.token_output),
            tokenCached: row.token_cached == null ? null : Number(row.token_cached),
            tokenReasoning: row.token_reasoning == null ? null : Number(row.token_reasoning),
            estimatedCostUsd:
              row.estimated_cost_usd == null ? null : Number(row.estimated_cost_usd),
            actualReportedCostUsd:
              row.actual_reported_cost_usd == null ? null : Number(row.actual_reported_cost_usd),
            providerName: row.provider_name == null ? null : String(row.provider_name),
            accountKey: row.account_key == null ? null : String(row.account_key),
            model: row.model == null ? null : String(row.model),
            environmentId: row.environment_id == null ? null : String(row.environment_id),
            updatedAt: String(row.updated_at),
          })),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("persistent-mode.store.list-stats-failed", { cause }).pipe(
            Effect.as([] as ReadonlyArray<PersistentModeSessionStatsRow>),
          ),
        ),
      );

    return PersistentModeStore.of({
      get,
      upsert,
      remove,
      listActive,
      listAll,
      upsertStats,
      listStats,
    });
  }),
);
