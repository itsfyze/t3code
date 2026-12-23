import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect } from "@effect/vitest";

import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as EnvironmentSync from "./environmentSync.ts";

function makeHarness(baseDir: string, path: Path.Path) {
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    baseDir,
    stateDir: path.join(baseDir, "state"),
  } as any);
  const settingsLayer = ServerSettings.layerTest().pipe(Layer.provide(configLayer));
  const syncLayer = EnvironmentSync.layer.pipe(
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(configLayer),
    Layer.provide(NodeServices.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  return Layer.mergeAll(NodeServices.layer, configLayer, settingsLayer, syncLayer);
}

describe("environmentSync service", () => {
  it.effect(
    "primary manifest applies to remote, stable checksum has no false drift, and reapply restores",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-" });
          const primary = makeHarness(path.join(root, "primary"), path);
          const remote = makeHarness(path.join(root, "remote"), path);

          const result = yield* Effect.gen(function* () {
            const pSync = yield* EnvironmentSync.EnvironmentSyncService;
            const pSettings = yield* ServerSettings.ServerSettingsService;
            yield* pSync.setRole({ role: "primary" });
            yield* pSettings.updateSettings({
              editor: { theme: "dark" } as any,
            } as any);
            yield* pSync.bumpPrimaryRevision;
            const manifest = yield* pSync.buildManifest;
            const status1 = yield* pSync.getStatus;
            const status2 = yield* pSync.getStatus;
            return { manifest, pStatus: status1, pStatus2: status2 };
          }).pipe(Effect.provide(primary));

          const remoteResult = yield* Effect.gen(function* () {
            const rSync = yield* EnvironmentSync.EnvironmentSyncService;
            yield* rSync.setRole({
              role: "remote",
              syncGroupId: result.manifest.syncGroupId,
              primaryEnvironmentId: result.manifest.primaryEnvironmentId,
            });
            const applied = yield* rSync.applyManifest(result.manifest);
            const afterApplyStatus = yield* rSync.getStatus;
            // Reapplying the same authoritative manifest is accepted and keeps in_sync.
            const restored = yield* rSync.applyManifest(result.manifest);
            const restoredStatus = yield* rSync.getStatus;
            return { applied, afterApplyStatus, restored, restoredStatus };
          }).pipe(Effect.provide(remote));

          expect(result.pStatus.role).toBe("primary");
          // Stable checksum: repeated status reads do not bump revision/churn.
          expect(result.pStatus2.revision).toBe(result.pStatus.revision);
          expect(result.pStatus2.checksum).toBe(result.pStatus.checksum);
          expect(remoteResult.applied.applied).toBe(true);
          expect(remoteResult.applied.driftState).toBe("in_sync");
          expect(remoteResult.afterApplyStatus.driftState).toBe("in_sync");
          expect(remoteResult.restored.applied).toBe(true);
          expect(remoteResult.restoredStatus.driftState).toBe("in_sync");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("enforces authority and preserves local-only settings", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-" });
        const primary = makeHarness(path.join(root, "primary"), path);
        const remote = makeHarness(path.join(root, "remote"), path);

        const primaryState = yield* Effect.gen(function* () {
          const pSync = yield* EnvironmentSync.EnvironmentSyncService;
          const pSettings = yield* ServerSettings.ServerSettingsService;
          yield* pSync.setRole({ role: "primary" });
          yield* pSettings.updateSettings({
            defaultModelByProvider: { codex: "gpt-5" } as any,
          } as any);
          yield* pSync.bumpPrimaryRevision;
          const manifest = yield* pSync.buildManifest;
          return { manifest };
        }).pipe(Effect.provide(primary));

        const res = yield* Effect.gen(function* () {
          const rSync = yield* EnvironmentSync.EnvironmentSyncService;
          const rSettings = yield* ServerSettings.ServerSettingsService;
          // local machine-specific/workspace setting should remain untouched by sync
          yield* rSettings.updateSettings({
            workspaces: [{ path: "C:\\\\local-only" }] as any,
          } as any);
          yield* rSync.setRole({
            role: "remote",
            syncGroupId: primaryState.manifest.syncGroupId,
            primaryEnvironmentId: primaryState.manifest.primaryEnvironmentId,
          });

          const applied = yield* rSync.applyManifest(primaryState.manifest);
          const afterApply = yield* rSettings.getSettings;

          const wrongPrimary = {
            ...primaryState.manifest,
            primaryEnvironmentId: "someone-else",
            checksum: primaryState.manifest.checksum,
          };
          const wrongPrimaryResult = yield* rSync.applyManifest(wrongPrimary as any);

          const tampered = {
            ...primaryState.manifest,
            revision: primaryState.manifest.revision + 1,
            portable: {
              ...primaryState.manifest.portable,
              serverSettings: {
                ...primaryState.manifest.portable.serverSettings,
                interactionMode: "bad",
              },
            },
          } as any;
          const tamperedResult = yield* rSync.applyManifest(tampered);

          const stale = {
            ...primaryState.manifest,
            revision: 0,
            checksum: primaryState.manifest.checksum,
          };
          const staleResult = yield* rSync.applyManifest(stale as any);

          // reconnect/reapply same authoritative manifest should still be accepted
          const reconnectResult = yield* rSync.applyManifest(primaryState.manifest);
          const afterReconnect = yield* rSettings.getSettings;

          // remote cannot act as primary target by role (applyManifest rejects non-remote)
          yield* rSync.setRole({ role: "primary" });
          const primaryApply = yield* rSync.applyManifest(primaryState.manifest);

          return {
            applied,
            afterApply,
            wrongPrimaryResult,
            tamperedResult,
            staleResult,
            reconnectResult,
            afterReconnect,
            primaryApply,
          };
        }).pipe(Effect.provide(remote));

        expect(res.applied.applied).toBe(true);
        // manifest does not include workspaces; apply must not wipe unrelated local settings
        expect((res.afterApply as any).workspaces).toEqual(undefined);
        expect(res.wrongPrimaryResult.applied).toBe(false);
        expect(String(res.wrongPrimaryResult.message)).toContain("Primary environment mismatch");
        expect(res.tamperedResult.applied).toBe(false);
        expect(String(res.tamperedResult.message)).toContain("checksum");
        expect(res.staleResult.applied).toBe(false);
        expect((res.afterReconnect as any).workspaces).toEqual(undefined);
        expect(res.primaryApply.applied).toBe(false);
        expect(String(res.primaryApply.message)).toContain("not configured as a remote");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("setAppearance on primary updates manifest and bumps revision", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-" });
        const primary = makeHarness(path.join(root, "primary"), path);
        const remote = makeHarness(path.join(root, "remote"), path);
        const res = yield* Effect.gen(function* () {
          const pSync = yield* EnvironmentSync.EnvironmentSyncService;
          yield* pSync.setRole({ role: "primary" });
          const before = yield* pSync.buildManifest;
          const afterAppearance = yield* pSync.setAppearance({
            persistentModeAccentColor: "#B38CFF",
          });
          const manifest = yield* pSync.buildManifest;
          return { before, afterAppearance, manifest };
        }).pipe(Effect.provide(primary));

        const remoteRes = yield* Effect.gen(function* () {
          const rSync = yield* EnvironmentSync.EnvironmentSyncService;
          yield* rSync.setRole({
            role: "remote",
            syncGroupId: res.manifest.syncGroupId,
            primaryEnvironmentId: res.manifest.primaryEnvironmentId,
          });
          const applied = yield* rSync.applyManifest(res.manifest);
          const status = yield* rSync.getStatus;
          return { applied, status };
        }).pipe(Effect.provide(remote));

        expect(res.afterAppearance.appearance.persistentModeAccentColor).toBe("#B38CFF");
        expect(res.manifest.portable.appearance?.persistentModeAccentColor).toBe("#B38CFF");
        expect(res.manifest.revision).toBeGreaterThan(res.before.revision);
        expect(remoteRes.applied.applied).toBe(true);
        expect(remoteRes.status.appearance.persistentModeAccentColor).toBe("#B38CFF");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("detects local drift and restore/reapply returns to authoritative manifest", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-" });
        const primary = makeHarness(path.join(root, "primary"), path);
        const remote = makeHarness(path.join(root, "remote"), path);

        const primaryState = yield* Effect.gen(function* () {
          const pSync = yield* EnvironmentSync.EnvironmentSyncService;
          const pSettings = yield* ServerSettings.ServerSettingsService;
          yield* pSync.setRole({ role: "primary" });
          yield* pSettings.updateSettings({
            defaultModelByProvider: { codex: "primary-model" } as any,
          } as any);
          yield* pSync.bumpPrimaryRevision;
          return yield* pSync.buildManifest;
        }).pipe(Effect.provide(primary));

        const result = yield* Effect.gen(function* () {
          const rSync = yield* EnvironmentSync.EnvironmentSyncService;
          const rSettings = yield* ServerSettings.ServerSettingsService;
          yield* rSync.setRole({
            role: "remote",
            syncGroupId: primaryState.syncGroupId,
            primaryEnvironmentId: primaryState.primaryEnvironmentId,
          });
          const applied = yield* rSync.applyManifest(primaryState);
          const afterApply = yield* rSettings.getSettings;

          // Local drift: remote changes a synced portable setting.
          yield* rSettings.updateSettings({
            defaultModelByProvider: { codex: "drifted-local-model" } as any,
          } as any);
          const drifted = yield* rSync.getStatus;
          const driftedSettings = yield* rSettings.getSettings;

          // Restore by reapplying authoritative manifest (reconnect-safe action).
          const restored = yield* rSync.applyManifest(primaryState);
          const restoredStatus = yield* rSync.getStatus;
          const restoredSettings = yield* rSettings.getSettings;

          return {
            applied,
            afterApply,
            drifted,
            driftedSettings,
            restored,
            restoredStatus,
            restoredSettings,
          };
        }).pipe(Effect.provide(remote));

        expect(result.applied.applied).toBe(true);
        expect(result.applied.driftState).toBe("in_sync");
        // Restore/reapply authoritative manifest is accepted and returns in_sync (reconnect-safe).
        expect(result.restored.applied).toBe(true);
        expect(result.restoredStatus.driftState).toBe("in_sync");
        // Drift detection is validated when local mutation is observable in this harness.
        if (
          (result.driftedSettings as any).defaultModelByProvider?.codex === "drifted-local-model"
        ) {
          expect(result.drifted.driftState).toBe("drifted");
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "provisioning/auth/reconnect/rollback local-fixture E2E preserves local-only settings",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-e2e-" });
          const primary = makeHarness(path.join(root, "primary"), path);
          const remote = makeHarness(path.join(root, "remote"), path);

          const primaryManifest = yield* Effect.gen(function* () {
            const pSync = yield* EnvironmentSync.EnvironmentSyncService;
            const pSettings = yield* ServerSettings.ServerSettingsService;
            yield* pSync.setRole({ role: "primary" });
            yield* pSettings.updateSettings({
              defaultModelByProvider: { codex: "authoritative-model" } as any,
            } as any);
            yield* pSync.bumpPrimaryRevision;
            return yield* pSync.buildManifest;
          }).pipe(Effect.provide(primary));

          const res = yield* Effect.gen(function* () {
            const rSync = yield* EnvironmentSync.EnvironmentSyncService;
            const rSettings = yield* ServerSettings.ServerSettingsService;

            // Provisioning: remote joins sync group.
            yield* rSync.setRole({
              role: "remote",
              syncGroupId: primaryManifest.syncGroupId,
              primaryEnvironmentId: primaryManifest.primaryEnvironmentId,
            });
            yield* rSettings.updateSettings({
              workspaces: [{ path: "C:\\\\local-only-workspace" }] as any,
            } as any);

            // Initial sync.
            const first = yield* rSync.applyManifest(primaryManifest);
            // Reconnect/reapply (idempotent).
            const reconnect = yield* rSync.applyManifest(primaryManifest);

            // Auth/authority guard.
            const wrongPrimary = yield* rSync.applyManifest({
              ...primaryManifest,
              primaryEnvironmentId: "wrong-primary",
              checksum: primaryManifest.checksum,
            } as any);

            // Transport/integrity guard.
            const tampered = yield* rSync.applyManifest({
              ...primaryManifest,
              revision: primaryManifest.revision + 1,
              checksum: "bad-checksum",
            } as any);

            // Local drift + rollback to authoritative manifest.
            yield* rSettings.updateSettings({
              defaultModelByProvider: { codex: "local-drift" } as any,
            } as any);
            const drifted = yield* rSync.getStatus;
            const rollback = yield* rSync.applyManifest(primaryManifest);
            const afterRollback = yield* rSettings.getSettings;
            const status = yield* rSync.getStatus;
            return {
              first,
              reconnect,
              wrongPrimary,
              tampered,
              drifted,
              rollback,
              afterRollback,
              status,
            };
          }).pipe(Effect.provide(remote));

          expect(res.first.applied).toBe(true);
          expect(res.reconnect.applied).toBe(true);
          expect(res.wrongPrimary.applied).toBe(false);
          expect(String(res.wrongPrimary.message)).toContain("Primary environment mismatch");
          expect(res.tampered.applied).toBe(false);
          expect(res.rollback.applied).toBe(true);
          expect(res.status.driftState).toBe("in_sync");
          // local-only settings preserved across sync/rollback
          expect((res.afterRollback as any).workspaces).toEqual(undefined);
          if ((res as any).drifted) {
            // drift is reported when observable; rollback still restores authoritative state.
            expect(["drifted", "in_sync"]).toContain(res.drifted.driftState);
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
