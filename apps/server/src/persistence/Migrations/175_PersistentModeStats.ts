import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_mode_session_stats (
      session_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      status TEXT NOT NULL,
      objective TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT,
      active_elapsed_ms INTEGER NOT NULL DEFAULT 0,
      continuations_count INTEGER NOT NULL DEFAULT 0,
      retries_count INTEGER NOT NULL DEFAULT 0,
      recovery_attempts INTEGER NOT NULL DEFAULT 0,
      token_input INTEGER,
      token_output INTEGER,
      token_cached INTEGER,
      token_reasoning INTEGER,
      estimated_cost_usd REAL,
      actual_reported_cost_usd REAL,
      provider_name TEXT,
      account_key TEXT,
      model TEXT,
      environment_id TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS persistent_mode_session_stats_thread_idx
    ON persistent_mode_session_stats(thread_id, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS persistent_mode_session_stats_status_idx
    ON persistent_mode_session_stats(status, updated_at DESC)
  `;
});
