import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectionReplay from "./ProjectionReplay.ts";

/**
 * Projection-backed integration fixture: real migrated SQLite + EventStore + ProjectionStore.
 * Use for deterministic tests that must exercise actual projection/runtime read paths (not raw ad-hoc DB seeds).
 */
export const projectionBackedFixtureLayer = ProjectionReplay.layer.pipe(
  Layer.provideMerge(ProjectionStore.layer),
  Layer.provideMerge(EventStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);

export const runProjectionBackedFixture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(projectionBackedFixtureLayer));
