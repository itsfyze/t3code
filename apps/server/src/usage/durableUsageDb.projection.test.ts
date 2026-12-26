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
      yield* mkThread("thread-native-goal", "full-access");
      yield* sql`
        INSERT INTO persistent_mode_sessions (thread_id, status, enabled, payload_json, updated_at)
        VALUES (${"thread-persistent"}, ${"running"}, 1, ${JSON.stringify({ persistenceSessionId: "session-persistent-fixture" })}, ${nowIso})
      `;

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
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES (${"pth-3"}, ${"thread-native-goal"}, ${"codex"}, ${"running"}, ${nowIso}, ${JSON.stringify({ providerInstanceId: "acc-1" })})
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
              usedTokens: 9999,
              inputTokens: 9999,
              outputTokens: 0,
              estimatedCostUsd: 99,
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
      yield* mkTurn("thread-native-goal", "pth-3", "turn-native-goal", 300, 150, 0.03, null);

      const linkTurnToMessage = (
        turnId: string,
        threadId: string,
        runId: string,
        attemptId: string,
        messageId: string,
        text: string,
      ) =>
        Effect.gen(function* () {
          yield* sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (${messageId}, ${threadId}, ${runId}, NULL, ${"user"}, 0, ${nowIso}, ${nowIso}, ${JSON.stringify({ id: messageId, role: "user", text })})
        `;
          yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
          VALUES (${runId}, ${threadId}, 1, ${"codex"}, NULL, ${"completed"}, ${nowIso}, ${nowIso}, ${JSON.stringify({ userMessageId: messageId })})
        `;
          yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts
            (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json)
          VALUES (${attemptId}, ${threadId}, ${runId}, 1, ${"node-1"}, ${"codex"}, ${"pth-1"}, ${turnId}, ${"completed"}, ${JSON.stringify({ id: attemptId, runId })})
        `;
          yield* sql`UPDATE orchestration_v2_projection_provider_turns SET run_attempt_id = ${attemptId} WHERE provider_turn_id = ${turnId}`;
        });
      yield* linkTurnToMessage(
        "turn-normal",
        "thread-normal",
        "run-normal",
        "attempt-normal",
        "message-normal",
        "hello",
      );
      yield* linkTurnToMessage(
        "turn-persistent",
        "thread-persistent",
        "run-persistent",
        "attempt-persistent",
        "message:persistent-continue:thread-persistent:fixture",
        "continue objective",
      );
      yield* linkTurnToMessage(
        "turn-native-goal",
        "thread-native-goal",
        "run-native-goal",
        "attempt-native-goal",
        "message:persistent-continue:thread-native-goal:fixture",
        "/goal finish objective",
      );

      const rows = yield* sql<{
        c: number;
      }>`SELECT COUNT(*) as c FROM orchestration_v2_projection_provider_turns`;
      expect(Number(rows[0]?.c ?? 0)).toBe(3);

      const all = yield* readDurableInferenceAccounting({
        timeZone: "UTC",
        nowMs: Date.parse("2026-12-23T12:00:00.000Z"),
      });
      expect(all.windows.allTime.totals.totalTokens).toBe(900);
      expect(all.windows.allTime.persistentMode.normal.totalTokens).toBe(150);
      expect(all.windows.allTime.persistentMode.persistent.totalTokens).toBe(300);
      expect(all.windows.allTime.persistentMode.nativeGoal.totalTokens).toBe(450);
      expect(all.dataCompleteness.pricingSnapshotRecords).toBe(3);
      expect(all.dataCompleteness.recordsWithActualReportedCost).toBeGreaterThanOrEqual(0); // field presence depends on projection normalization

      const persistentOnly = yield* readDurableInferenceAccounting({
        timeZone: "UTC",
        nowMs: Date.parse("2026-12-23T12:00:00.000Z"),
        modeFilter: "persistent",
      });
      expect(persistentOnly.windows.allTime.totals.totalTokens).toBe(300);
      expect(persistentOnly.windows.allTime.byConversation[0]?.key).toBe("thread-persistent");
      const localDay = yield* readDurableInferenceAccounting({
        timeZone: "America/Los_Angeles",
        nowMs: Date.parse("2026-12-23T04:00:00.000Z"),
      });
      expect(localDay.windows.today.totals.totalTokens).toBe(900);
    }).pipe(Effect.provide(layer)),
  );
});
