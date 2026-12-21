import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_mode_sessions (
      thread_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS persistent_mode_sessions_status_enabled_idx
    ON persistent_mode_sessions(status, enabled)
  `;
});
