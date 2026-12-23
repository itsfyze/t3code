import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readDurableInferenceAccounting } from "./durableUsageDb.ts";

const layer = Layer.mergeAll(NodeServices.layer, SqlitePersistence.layerMemory);

describe("durableUsageDb projection-backed fixture", () => {
  it.effect("reads mode-filtered durable accounting from real migrated projection tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-23T00:00:00.000Z";

      // Real migrated schema (projection-backed): insert threads/provider_threads/provider_turns.
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          ${"thread-normal"}, ${"project-1"}, ${"Normal"}, ${"codex"}, ${"approval-required"}, ${"default"},
          ${now}, ${now}, ${JSON.stringify({ runtimeMode: "approval-required" })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          ${"thread-persistent"}, ${"project-1"}, ${"Persistent"}, ${"codex"}, ${"persistent"}, ${"default"},
          ${now}, ${now}, ${JSON.stringify({ runtimeMode: "persistent" })}
        )
      `;

      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES (${"pth-1"}, ${"thread-normal"}, ${"codex"}, ${"idle"}, ${now}, ${JSON.stringify({ providerInstanceId: "acc-1" })})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES (${"pth-2"}, ${"thread-persistent"}, ${"codex"}, ${"running"}, ${now}, ${JSON.stringify({ providerInstanceId: "acc-1" })})
      `;

      const normalTurn = JSON.stringify({
        model: "gpt-5",
        tokenUsage: {
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 100,
          outputTokens: 50,
          estimatedCostUsd: 0.01,
          actualReportedCostUsd: 0.009,
          costSource: "priced",
          pricingVersion: "fixture-v1",
        },
      });
      const persistentTurn = JSON.stringify({
        model: "gpt-5",
        tokenUsage: {
          usageStatus: "complete",
          usageScope: "main_agent",
          hasSubagents: false,
          inputTokens: 200,
          outputTokens: 100,
          estimatedCostUsd: 0.02,
          costSource: "priced",
          pricingVersion: "fixture-v1",
        },
      });

      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json)
        VALUES (${"turn-normal"}, ${"thread-normal"}, ${"pth-1"}, ${"node-1"}, ${null}, ${1}, ${"completed"}, ${now}, ${now}, ${normalTurn})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json)
        VALUES (${"turn-persistent"}, ${"thread-persistent"}, ${"pth-2"}, ${"node-1"}, ${null}, ${1}, ${"completed"}, ${now}, ${now}, ${persistentTurn})
      `;

      const all = yield* readDurableInferenceAccounting({
        timeZone: "UTC",
        nowMs: Date.parse("2026-12-23T12:00:00.000Z"),
      });
      expect(all.windows.allTime.totals.totalTokens).toBe(450);
      expect(all.windows.allTime.persistentMode.normal.totalTokens).toBe(150);
      expect(all.windows.allTime.persistentMode.persistent.totalTokens).toBe(300);
      expect(all.dataCompleteness.pricingSnapshotRecords).toBe(2);
      expect(all.dataCompleteness.recordsWithActualReportedCost).toBe(1);

      const persistentOnly = yield* readDurableInferenceAccounting({
        timeZone: "UTC",
        nowMs: Date.parse("2026-12-23T12:00:00.000Z"),
        modeFilter: "persistent",
      });
      expect(persistentOnly.windows.allTime.totals.totalTokens).toBe(300);
      expect(persistentOnly.windows.allTime.byConversation[0]?.key).toBe("thread-persistent");
    }).pipe(Effect.provide(layer)),
  );
});
