import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_mode_activity_snapshots (
      session_id TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      active_elapsed_ms INTEGER NOT NULL DEFAULT 0,
      continuations_count INTEGER NOT NULL DEFAULT 0,
      retries_count INTEGER NOT NULL DEFAULT 0,
      recovery_attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, observed_at)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS persistent_mode_activity_snapshots_observed_idx
    ON persistent_mode_activity_snapshots(observed_at, session_id)
  `;
});
