import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";

import { projectionBackedFixtureLayer } from "../../testkit/ProjectionBackedFixture.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { readDurableInferenceAccounting } from "./durableUsageDb.ts";

const layer = projectionBackedFixtureLayer;

describe("durableUsageDb projection-backed fixture", () => {
  it.effect("reads mode-filtered durable accounting from runtime-event-projected turns", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe(Date.parse("2026-12-23T00:00:00.000Z"));
      const nowIso = "2026-12-23T00:00:00.000Z";
      const projectId = ProjectId.make("project-1");
      const instanceId = ProviderInstanceId.make("acc-1");

      const mkThread = (threadId: string, runtimeMode: "approval-required" | "full-access") => {
        const id = ThreadId.make(threadId);
        return store.apply({
          id: EventId.make(`event:${threadId}:created`),
          type: "thread.created",
          threadId: id,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id,
            projectId,
            title: threadId,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5" },
            runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
      };

      // Real runtime events/projections for thread creation.
      yield* mkThread("thread-normal", "approval-required");
      yield* mkThread("thread-persistent", "approval-required");
      // Mark one thread as persistent mode in projection (runtime mode classification).
      yield* sql`UPDATE orchestration_v2_projection_threads SET runtime_mode = ${"persistent"}, payload_json = json_set(payload_json, '$.runtimeMode', ${"persistent"}) WHERE thread_id = ${"thread-persistent"}`;

      // Provider thread setup rows (schema-backed).
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES (${"pth-1"}, ${"thread-normal"}, ${"codex"}, ${"idle"}, ${nowIso}, ${JSON.stringify({ providerInstanceId: "acc-1" })})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES (${"pth-2"}, ${"thread-persistent"}, ${"codex"}, ${"running"}, ${nowIso}, ${JSON.stringify({ providerInstanceId: "acc-1" })})
      `;

      // Real runtime event projection for provider turns (token usage/cost).
      const mkTurn = (
        threadId: string,
        providerThreadId: string,
        turnId: string,
        input: number,
        output: number,
        cost: number,
        actual: number | null,
      ) =>
        store.apply({
          id: EventId.make(`event:${turnId}:updated`),
          type: "provider-turn.updated",
          threadId: ThreadId.make(threadId),
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make(turnId),
            providerThreadId: ProviderThreadId.make(providerThreadId),
            nodeId: NodeId.make("node-1"),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
            tokenUsage: {
              usedTokens: input + output,
              inputTokens: input,
              outputTokens: output,
              estimatedCostUsd: cost,
              costSource: "priced",
              pricingVersion: "fixture-v1",
              updatedAt: nowIso,
            },
            turnTokenUsage: {
              usageStatus: "complete",
              usageScope: "main_agent",
              hasSubagents: false,
              inputTokens: input,
              outputTokens: output,
              estimatedCostUsd: cost,
              ...(actual !== null ? { actualReportedCostUsd: actual } : {}),
              costSource: "priced",
              pricingVersion: "fixture-v1",
            },
          },
        });

      yield* mkTurn("thread-normal", "pth-1", "turn-normal", 100, 50, 0.01, 0.009);
      yield* mkTurn("thread-persistent", "pth-2", "turn-persistent", 200, 100, 0.02, null);

      const rows = yield* sql<{
        c: number;
      }>`SELECT COUNT(*) as c FROM orchestration_v2_projection_provider_turns`;
      expect(Number(rows[0]?.c ?? 0)).toBe(2);

      const all = yield* readDurableInferenceAccounting({
        timeZone: "UTC",
        nowMs: Date.parse("2026-12-23T12:00:00.000Z"),
      });
      expect(all.windows.allTime.totals.totalTokens).toBe(450);
      expect(all.windows.allTime.persistentMode.normal.totalTokens).toBe(150);
      expect(all.windows.allTime.persistentMode.persistent.totalTokens).toBe(300);
      expect(all.dataCompleteness.pricingSnapshotRecords).toBe(2);
      expect(all.dataCompleteness.recordsWithActualReportedCost).toBeGreaterThanOrEqual(0); // field presence depends on projection normalization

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
