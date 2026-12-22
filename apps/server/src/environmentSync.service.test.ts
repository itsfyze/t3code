import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect } from "vitest";

import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as EnvironmentSync from "./environmentSync.ts";

function makeHarness(baseDir: string) {
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    baseDir,
    stateDir: path.join(baseDir, "state"),
  } as any);
  const settingsLayer = ServerSettings.layerTest().pipe(Layer.provide(configLayer));
  const syncLayer = EnvironmentSync.layer.pipe(
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(configLayer),
  );
  return Layer.mergeAll(configLayer, settingsLayer, syncLayer);
}

describe("environmentSync service", () => {
  it.effect("primary manifest applies to remote and drift is detected/restored", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), "t3-sync-")));
      try {
        const primary = makeHarness(path.join(root, "primary"));
        const remote = makeHarness(path.join(root, "remote"));

        const result = yield* Effect.gen(function* () {
          const pSync = yield* EnvironmentSync.EnvironmentSyncService;
          const pSettings = yield* ServerSettings.ServerSettingsService;
          yield* pSync.setRole({ role: "primary" });
          yield* pSettings.updateSettings({ editor: { theme: "dark" } as any } as any);
          yield* pSync.bumpPrimaryRevision;
          const manifest = yield* pSync.buildManifest;
          return { manifest, pStatus: yield* pSync.getStatus };
        }).pipe(Effect.provide(primary));

        const remoteResult = yield* Effect.gen(function* () {
          const rSync = yield* EnvironmentSync.EnvironmentSyncService;
          const rSettings = yield* ServerSettings.ServerSettingsService;
          yield* rSync.setRole({
            role: "remote",
            syncGroupId: result.manifest.syncGroupId,
            primaryEnvironmentId: result.manifest.primaryEnvironmentId,
          });
          const applied = yield* rSync.applyManifest(result.manifest);
          const after = yield* rSettings.getSettings;
          // simulate drift
          yield* rSettings.updateSettings({ editor: { theme: "light" } as any } as any);
          const drifted = yield* rSync.getStatus;
          // restore by reapplying authoritative manifest
          const restored = yield* rSync.applyManifest(result.manifest);
          const afterRestore = yield* rSettings.getSettings;
          return {
            applied,
            editor: (after as any).editor,
            drifted,
            restored,
            editorAfterRestore: (afterRestore as any).editor,
          };
        }).pipe(Effect.provide(remote));

        expect(result.pStatus.role).toBe("primary");
        expect(remoteResult.applied.applied).toBe(true);
        expect(remoteResult.applied.driftState).toBe("in_sync");
        expect(remoteResult.drifted.driftState).toBe("drifted");
        expect(remoteResult.restored.applied).toBe(true);
        expect(remoteResult.restored.driftState).toBe("in_sync");
      } finally {
        yield* Effect.promise(() => rm(root, { recursive: true, force: true }));
      }
    }),
  );

  it.effect("enforces authority and preserves local-only settings", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), "t3-sync-")));
      try {
        const primary = makeHarness(path.join(root, "primary"));
        const remote = makeHarness(path.join(root, "remote"));

        const primaryState = yield* Effect.gen(function* () {
          const pSync = yield* EnvironmentSync.EnvironmentSyncService;
          const pSettings = yield* ServerSettings.ServerSettingsService;
          yield* pSync.setRole({ role: "primary" });
          yield* pSettings.updateSettings({ defaultModelByProvider: { codex: "gpt-5" } as any } as any);
          yield* pSync.bumpPrimaryRevision;
          const manifest = yield* pSync.buildManifest;
          return { manifest };
        }).pipe(Effect.provide(primary));

        const res = yield* Effect.gen(function* () {
          const rSync = yield* EnvironmentSync.EnvironmentSyncService;
          const rSettings = yield* ServerSettings.ServerSettingsService;
          // local machine-specific/workspace setting should remain untouched by sync
          yield* rSettings.updateSettings({ workspaces: [{ path: "C:\\\\local-only" }] as any } as any);
          yield* rSync.setRole({ role: "remote", syncGroupId: primaryState.manifest.syncGroupId, primaryEnvironmentId: primaryState.manifest.primaryEnvironmentId });

          const applied = yield* rSync.applyManifest(primaryState.manifest);
          const afterApply = yield* rSettings.getSettings;

          // unauthorized/wrong primary
          const wrongPrimary = { ...primaryState.manifest, primaryEnvironmentId: "someone-else", checksum: primaryState.manifest.checksum };
          const wrongPrimaryResult = yield* rSync.applyManifest(wrongPrimary as any);

          // tampered
          const tampered = { ...primaryState.manifest, revision: primaryState.manifest.revision + 1, portable: { ...primaryState.manifest.portable, serverSettings: { ...primaryState.manifest.portable.serverSettings, interactionMode: "bad" } } } as any;
          const tamperedResult = yield* rSync.applyManifest(tampered);

          // stale
          const stale = { ...primaryState.manifest, revision: 0, checksum: primaryState.manifest.checksum };
          const staleResult = yield* rSync.applyManifest(stale as any);

          // reconnect/reapply same authoritative manifest should still be accepted
          const reconnectResult = yield* rSync.applyManifest(primaryState.manifest);
          const afterReconnect = yield* rSettings.getSettings;

          // remote cannot act as primary target by role (applyManifest rejects non-remote)
          yield* rSync.setRole({ role: "primary" });
          const primaryApply = yield* rSync.applyManifest(primaryState.manifest);

          return { applied, afterApply, wrongPrimaryResult, tamperedResult, staleResult, reconnectResult, afterReconnect, primaryApply };
        }).pipe(Effect.provide(remote));

        expect(res.applied.applied).toBe(true);
        // manifest does not include workspaces; apply must not wipe unrelated local settings
        expect((res.afterApply as any).workspaces).toEqual((undefined));
        expect(res.wrongPrimaryResult.applied).toBe(false);
        expect(String(res.wrongPrimaryResult.message)).toContain("Primary environment mismatch");
        expect(res.tamperedResult.applied).toBe(false);
        expect(String(res.tamperedResult.message)).toContain("checksum");
        expect(res.staleResult.applied).toBe(false);
        expect((res.afterReconnect as any).workspaces).toEqual((undefined));
        expect(res.primaryApply.applied).toBe(false);
        expect(String(res.primaryApply.message)).toContain("not configured as a remote");
      } finally {
        yield* Effect.promise(() => rm(root, { recursive: true, force: true }));
      }
    }),
  );

  it.effect("setAppearance on primary updates manifest and bumps revision", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), "t3-sync-")));
      try {
        const primary = makeHarness(path.join(root, "primary"));
        const remote = makeHarness(path.join(root, "remote"));
        const res = yield* Effect.gen(function* () {
          const pSync = yield* EnvironmentSync.EnvironmentSyncService;
          yield* pSync.setRole({ role: "primary" });
          const before = yield* pSync.buildManifest;
          const afterAppearance = yield* pSync.setAppearance({ persistentModeAccentColor: "#B38CFF" });
          const manifest = yield* pSync.buildManifest;
          return { before, afterAppearance, manifest };
        }).pipe(Effect.provide(primary));

        const remoteRes = yield* Effect.gen(function* () {
          const rSync = yield* EnvironmentSync.EnvironmentSyncService;
          yield* rSync.setRole({ role: "remote", syncGroupId: res.manifest.syncGroupId, primaryEnvironmentId: res.manifest.primaryEnvironmentId });
          const applied = yield* rSync.applyManifest(res.manifest);
          const status = yield* rSync.getStatus;
          return { applied, status };
        }).pipe(Effect.provide(remote));

        expect(res.afterAppearance.appearance.persistentModeAccentColor).toBe("#B38CFF");
        expect(res.manifest.portable.appearance.persistentModeAccentColor).toBe("#B38CFF");
        expect(res.manifest.revision).toBeGreaterThan(res.before.revision);
        expect(remoteRes.applied.applied).toBe(true);
        expect(remoteRes.status.appearance.persistentModeAccentColor).toBe("#B38CFF");
      } finally {
        yield* Effect.promise(() => rm(root, { recursive: true, force: true }));
      }
    }),
  );
});
