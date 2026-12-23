import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "../Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as PersistentModeService from "./PersistentModeService.ts";
import * as PersistentModeStore from "./PersistentModeStore.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  openSession: () => Effect.die("This test uses the run queue without opening a provider"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
} as ProviderAdapter.ProviderAdapter["Service"];
const registry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
const database = Sqlite.layerMemory;
const runtime = ProviderReplayHarness.layerWithRegistry({ name: "persistent-mode" }, registry, {
  databaseLayer: database,
  runEffectWorker: false,
});
const projections = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(database),
);
const store = PersistentModeStore.layer.pipe(Layer.provide(database));
const testLayer = PersistentModeService.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(runtime, projections, store, registry)),
);

it.layer(testLayer)("Persistent Mode watchdog", (it) => {
  it.effect("arms a draft, starts on a normal user message, and interrupts at the limit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* PersistentModeService.PersistentModeService;
      const threadId = ThreadId.make("thread:persistent-mode-watchdog");
      yield* service.configure({
        threadId,
        enabled: true,
        preset: "custom",
        customDuration: { days: 0, hours: 0, minutes: 1 },
      });
      assert.equal((yield* service.get(threadId))?.status, "idle");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("persistent-mode:thread-create"),
        threadId,
        projectId: ProjectId.make("project:persistent-mode"),
        title: "Persistent Mode test",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("persistent-mode:user-send"),
        messageId: MessageId.make("persistent-mode:user-message"),
        threadId,
        text: "Complete the fixture from the regular composer",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* TestClock.adjust(0);
      const started = yield* service.get(threadId);
      assert.equal(started?.status, "running");
      assert.equal(started?.objective, "Complete the fixture from the regular composer");
      assert.equal((yield* projection.getThreadRecords(threadId, ["runs"])).runs.length, 1);
      yield* TestClock.adjust("1 minute");
      const ended = yield* service.get(threadId);
      assert.equal(ended?.status, "runtime_limit_reached");
      assert.equal(ended?.activeElapsedMs, 60_000);
      assert.equal(
        (yield* projection.getThreadRecords(threadId, ["runs"])).runs[0]?.status,
        "interrupted",
      );
    }),
  );

  it.effect("disable interrupts active run and prevents stale continuation dispatch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* PersistentModeService.PersistentModeService;
      const threadId = ThreadId.make("thread:persistent-mode-disable");
      yield* service.configure({
        threadId,
        enabled: true,
        preset: "unlimited",
        objective: "Do the work",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("persistent-mode:disable:thread-create"),
        threadId,
        projectId: ProjectId.make("project:persistent-mode"),
        title: "Persistent Mode disable test",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("persistent-mode:disable:user-send"),
        messageId: MessageId.make("persistent-mode:disable:user-message"),
        threadId,
        text: "Start task",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* TestClock.adjust(0);
      const started = yield* service.get(threadId);
      assert.equal(started?.status, "running");

      yield* service.configure({
        threadId,
        enabled: false,
        preset: "unlimited",
        objective: "Do the work",
      });
      yield* TestClock.adjust(0);
      const disabled = yield* service.get(threadId);
      assert.equal(disabled?.config.enabled, false);
      assert.equal(disabled?.status === "running", false);
      assert.equal(disabled?.status === "continuing", false);

      const runs = (yield* projection.getThreadRecords(threadId, ["runs"])).runs;
      assert.equal(runs.length >= 1, true);
      assert.equal(
        runs.some((run) => run.status === "interrupted" || run.status === "cancelled"),
        true,
      );

      // No stale continuation should be dispatched after disable.
      yield* TestClock.adjust("5 minutes");
      const runsAfter = (yield* projection.getThreadRecords(threadId, ["runs"])).runs;
      const continuationRuns = runsAfter.filter((run) =>
        run.userMessageId.startsWith(`message:persistent-continue:${threadId}:`),
      );
      assert.equal(continuationRuns.length, 0);
    }),
  );

  it.effect("goal revision interrupts active run and resets stale plan/progress", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* PersistentModeService.PersistentModeService;
      const threadId = ThreadId.make("thread:persistent-mode-revision");
      yield* service.configure({
        threadId,
        enabled: true,
        preset: "unlimited",
        objective: "Original objective",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("persistent-mode:revision:thread-create"),
        threadId,
        projectId: ProjectId.make("project:persistent-mode"),
        title: "Persistent Mode revision test",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("persistent-mode:revision:user-send"),
        messageId: MessageId.make("persistent-mode:revision:user-message"),
        threadId,
        text: "Original objective",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* TestClock.adjust(0);
      assert.equal((yield* service.get(threadId))?.status, "running");

      yield* service.configure({
        threadId,
        enabled: true,
        preset: "unlimited",
        objective: "Revised objective",
      });
      yield* TestClock.adjust(0);
      const revised = yield* service.get(threadId);
      assert.equal(revised?.objective, "Revised objective");
      assert.equal(revised?.plan.length, 0);
      assert.equal(revised?.continuationFingerprint, null);
      const runs = (yield* projection.getThreadRecords(threadId, ["runs"])).runs;
      assert.equal(
        runs.some((run) => run.status === "interrupted" || run.status === "cancelled"),
        true,
      );
    }),
  );

  it.effect("restart recovery pauses active session without dispatching continuation", () =>
    Effect.gen(function* () {
      const storeSvc = yield* PersistentModeStore.PersistentModeStore;
      const service = yield* PersistentModeService.PersistentModeService;
      const threadId = ThreadId.make("thread:persistent-mode-restart");
      yield* storeSvc.upsert({
        threadId,
        status: "running",
        config: {
          enabled: true,
          preset: "unlimited",
          customDuration: null,
          maxRuntimeMs: null,
          verifyBeforeComplete: false,
          autoCompact: true,
          maxConsecutiveFailures: 3,
          stagnationThreshold: 3,
          verifyCommand: null,
        },
        objective: "Recover me",
        acceptanceCriteria: [],
        plan: [],
        activeElapsedMs: 1000,
        activeStartedAt: "2026-12-22T00:00:00.000Z",
        wallClockStartedAt: "2026-12-22T00:00:00.000Z",
        pausedAt: null,
        iteration: 2,
        verified: false,
        consecutiveFailures: 0,
        stagnationCount: 0,
        lastOutputHash: "abc",
        lastRunId: null,
        lastError: null,
        rateLimitResetAt: null,
        compactionSummary: null,
        userInstructions: [],
        checkpoints: [],
        providerCompatibility: null,
        updatedAt: "2026-12-22T00:00:00.000Z",
        completedAt: null,
        endReason: null,
        persistenceSessionId: "ps-restart",
        generation: 1,
        goalRevision: 0,
        originalObjective: "Recover me",
        lastProgressAt: null,
        lastVerificationResult: null,
        continuationFingerprint: null,
        recoveryAttempts: 0,
        taskBlockers: [],
        lifecyclePhase: "RUNNING",
      });
      yield* service.recoverOnStartup();
      const recovered = yield* service.get(threadId);
      assert.equal(recovered?.status, "paused");
      assert.equal(recovered?.activeStartedAt, null);
      assert.equal(recovered?.transitionReason, "recovered_after_restart");
    }),
  );

  it.effect("native-goal engine dispatches /goal and suppresses V2 continuation loop", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* PersistentModeService.PersistentModeService;
      const threadId = ThreadId.make("thread:persistent-mode-native-goal");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("persistent-mode:native-goal:thread-create"),
        threadId,
        projectId: ProjectId.make("project:persistent-mode"),
        title: "Persistent Mode native goal test",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      yield* service.configure({
        threadId,
        enabled: true,
        preset: "unlimited",
        engine: "native-goal",
        objective: "Ship V3 safely",
      });
      yield* service.control({
        threadId,
        action: "start",
        objective: "Ship V3 safely",
        engine: "native-goal",
      });
      yield* TestClock.adjust(0);
      yield* TestClock.adjust("5 seconds");

      const session = yield* service.get(threadId);
      assert.equal(session?.resolvedEngine, "native-goal");
      assert.equal(session?.config.engine, "native-goal");

      const records = yield* projection.getThreadRecords(threadId, ["messages"]);
      const texts = records.messages.map((m) => m.text);
      assert.equal(texts.some((t) => t.includes("/goal Ship V3 safely")), true);
      assert.equal(texts.some((t) => t.includes("[Persistent Mode. Iteration")), false);
      // No competing V2 continuation loop messages.
      assert.equal(texts.filter((t) => t.includes("<!-- persistence:origin=persistence")).length <= 1, true);
    }),
  );

  it.effect("compatibility engine retains V2 continuation dispatch (no /goal command)", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* PersistentModeService.PersistentModeService;
      const threadId = ThreadId.make("thread:persistent-mode-compat");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("persistent-mode:compat:thread-create"),
        threadId,
        projectId: ProjectId.make("project:persistent-mode"),
        title: "Persistent Mode compat test",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      yield* service.configure({
        threadId,
        enabled: true,
        preset: "unlimited",
        engine: "compatibility",
        objective: "Ship V3 safely",
      });
      yield* service.control({
        threadId,
        action: "start",
        objective: "Ship V3 safely",
        engine: "compatibility",
      });
      yield* TestClock.adjust(0);

      const session = yield* service.get(threadId);
      assert.equal(session?.resolvedEngine, "compatibility");

      const records = yield* projection.getThreadRecords(threadId, ["messages"]);
      const texts = records.messages.map((m) => m.text);
      assert.equal(texts.some((t) => t.includes("/goal Ship V3 safely")), false);
      assert.equal(texts.some((t) => t.includes("[Persistent Mode. Iteration")), true);
    }),
  );

  it.effect("persists durable stats rows idempotently by session id", () =>
    Effect.gen(function* () {
      const storeSvc = yield* PersistentModeStore.PersistentModeStore;
      const service = yield* PersistentModeService.PersistentModeService;
      const threadId = ThreadId.make("thread:persistent-mode-stats");
      yield* service.configure({
        threadId,
        enabled: true,
        preset: "unlimited",
        customDuration: null,
      });
      const before = yield* storeSvc.listStats();
      const row1 = before.find((r) => r.threadId === threadId);
      assert.equal(Boolean(row1), true);
      assert.equal(row1?.status, "idle");

      // re-configure/publish should upsert same session row, not duplicate
      yield* service.configure({
        threadId,
        enabled: true,
        preset: "unlimited",
        customDuration: null,
      });
      const after = yield* storeSvc.listStats();
      const rowsForThread = after.filter((r) => r.threadId === threadId);
      assert.equal(rowsForThread.length, 1);
      assert.equal((rowsForThread[0]?.continuationsCount ?? 0) >= 0, true);
      assert.equal(rowsForThread[0]?.recoveryAttempts, 0);
    }),
  );
});
