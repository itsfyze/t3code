import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "../Adapters/CodexAdapterSupport.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as PersistentModeService from "./PersistentModeService.ts";
import * as PersistentModeStore from "./PersistentModeStore.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  openSession: () => Effect.die("unused"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
} as ProviderAdapter.ProviderAdapter["Service"];
const registry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
const database = Sqlite.layerMemory;
const runtime = ProviderReplayHarness.layerWithRegistry(
  { name: "persistent-mode-control" },
  registry,
  {
    databaseLayer: database,
    runEffectWorker: false,
  },
);
const projections = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(database),
);
const store = PersistentModeStore.layer.pipe(Layer.provide(database));
const testLayer = PersistentModeService.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(runtime, projections, store, registry)),
);

it.layer(testLayer)("Persistent Mode controls", (it) => {
  it.effect("pause/cancel bump generation and disable clears config", () =>
    Effect.gen(function* () {
      const service = yield* PersistentModeService.PersistentModeService;
      const threadId = ThreadId.make("thread-pm-control");
      yield* service.configure({
        threadId,
        enabled: true,
        preset: "unlimited",
        objective: "Goal A",
        acceptanceCriteria: ["done"],
      });
      const started = yield* service.get(threadId);
      assert.equal(started?.config.enabled, true);

      const paused = yield* service.control({ threadId, action: "pause" });
      assert.equal(paused.status, "paused");
      assert.equal(paused.transitionReason, "paused_by_user");
      assert.equal(paused.generation, (started?.generation ?? 0) + 1);

      const cancelled = yield* service.control({ threadId, action: "cancel" });
      assert.equal(cancelled.status, "cancelled");
      assert.equal(cancelled.transitionReason, "cancelled_by_user");

      // Goal revision while enabled should reset plan/fingerprint and bump revision/generation.
      yield* service.configure({
        threadId,
        enabled: true,
        preset: "unlimited",
        objective: "Goal B",
        acceptanceCriteria: ["done"],
      });
      const revised = yield* service.get(threadId);
      assert.equal(revised?.objective, "Goal B");
      assert.equal((revised?.goalRevision ?? 0) > 0, true);
      assert.equal(revised?.plan.length, 0);
      assert.equal(revised?.continuationFingerprint, null);

      yield* service.configure({
        threadId,
        enabled: false,
        preset: "unlimited",
        objective: "Goal B",
        acceptanceCriteria: ["done"],
      });
      const disabled = yield* service.get(threadId);
      assert.equal(disabled?.config.enabled, false);
      assert.equal(disabled?.status, "paused");
      assert.equal(disabled?.transitionReason, "disabled_by_user");
      assert.equal(disabled?.continuationFingerprint, null);
    }),
  );
});
