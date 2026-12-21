import { PersistentModeSession, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeSession = Schema.decodeUnknownSync(Schema.fromJsonString(PersistentModeSession));
const encodeSession = Schema.encodeSync(Schema.fromJsonString(PersistentModeSession));

export class PersistentModeStore extends Context.Service<
  PersistentModeStore,
  {
    readonly get: (threadId: ThreadId) => Effect.Effect<PersistentModeSession | null>;
    readonly upsert: (session: PersistentModeSession) => Effect.Effect<void>;
    readonly remove: (threadId: ThreadId) => Effect.Effect<void>;
    readonly listActive: () => Effect.Effect<ReadonlyArray<PersistentModeSession>>;
    readonly listAll: () => Effect.Effect<ReadonlyArray<PersistentModeSession>>;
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

    return PersistentModeStore.of({ get, upsert, remove, listActive, listAll });
  }),
);
