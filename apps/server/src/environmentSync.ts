import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type {
  EnvironmentSyncApplyResult,
  EnvironmentSyncManifest,
  EnvironmentSyncProviderStatus,
  EnvironmentSyncStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";
import {
  buildManifestFromSettings,
  defaultSyncState,
  manifestChecksum,
  portableServerSettings,
  providerStatusesFromSettings,
  validateManifestForState,
  type SyncState,
} from "./environmentSync.logic.ts";

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(tmp, file);
}

type EnvironmentSyncServiceApi = {
  getStatus: Effect.Effect<EnvironmentSyncStatus>;
  buildManifest: Effect.Effect<EnvironmentSyncManifest>;
  setRole: (input: {
    role: "primary" | "remote";
    syncGroupId?: string;
    primaryEnvironmentId?: string;
  }) => Effect.Effect<EnvironmentSyncStatus>;
  applyManifest: (manifest: EnvironmentSyncManifest) => Effect.Effect<EnvironmentSyncApplyResult>;
  setAutoSync: (enabled: boolean) => Effect.Effect<EnvironmentSyncStatus>;
  setAppearance: (input: {
    persistentModeAccentColor: string;
  }) => Effect.Effect<EnvironmentSyncStatus>;
  bumpPrimaryRevision: Effect.Effect<EnvironmentSyncStatus>;
  startBackground: Effect.Effect<void>;
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const file = path.join(config.baseDir, "environment-sync.json");

  let state = (yield* Effect.promise(() => readJson<SyncState>(file))) ?? defaultSyncState();
  if (!state.environmentId) state.environmentId = randomUUID();
  if (!state.appearance?.persistentModeAccentColor)
    state.appearance = { persistentModeAccentColor: "#A78BFA" };
  const save = () => Effect.promise(() => writeJsonAtomic(file, state));

  const buildManifest = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings;
    const syncGroupId = state.syncGroupId ?? state.environmentId;
    const primaryEnvironmentId = state.primaryEnvironmentId ?? state.environmentId;
    const revision =
      state.role === "primary"
        ? Math.max(1, state.revision || 1)
        : Math.max(0, state.revision || 0);
    return buildManifestFromSettings({
      settings,
      syncGroupId,
      revision,
      primaryEnvironmentId,
      appearance: state.appearance,
    });
  });

  const getStatus = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings;
    let manifest = yield* buildManifest;
    let currentChecksum = manifest.checksum;
    // Automatic propagation: when primary config changes, bump revision so remotes can detect/apply.
    if (state.role === "primary" && state.checksum && state.checksum !== currentChecksum) {
      state.revision = Math.max(1, state.revision) + 1;
      state.lastSyncError = null;
      manifest = yield* buildManifest;
      currentChecksum = manifest.checksum;
    }
    const driftState =
      state.role === "remote"
        ? state.lastAppliedManifest
          ? currentChecksum === state.lastAppliedManifest.checksum
            ? "in_sync"
            : "drifted"
          : "unknown"
        : state.role === "primary"
          ? "in_sync"
          : state.driftState;
    state.driftState = driftState;
    state.checksum = currentChecksum;
    yield* save();
    return {
      environmentId: state.environmentId,
      role: state.role,
      syncGroupId: state.syncGroupId,
      primaryEnvironmentId: state.primaryEnvironmentId,
      revision: state.revision,
      checksum: state.checksum,
      lastSyncedAt: state.lastSyncedAt,
      lastSyncError: state.lastSyncError,
      driftState,
      autoSyncEnabled: state.autoSyncEnabled,
      appearance: state.appearance,
      providerStatuses: providerStatusesFromSettings(settings),
    } satisfies EnvironmentSyncStatus;
  });

  const setRole = (input: {
    role: "primary" | "remote";
    syncGroupId?: string;
    primaryEnvironmentId?: string;
  }) =>
    Effect.gen(function* () {
      state.role = input.role;
      state.syncGroupId = input.syncGroupId?.trim() || state.syncGroupId || state.environmentId;
      state.primaryEnvironmentId =
        input.role === "primary"
          ? state.environmentId
          : input.primaryEnvironmentId?.trim() || state.primaryEnvironmentId;
      if (state.role === "primary" && state.revision < 1) state.revision = 1;
      if (state.role === "remote" && !state.primaryEnvironmentId) {
        state.lastSyncError = "Primary environment ID is required for remote role.";
      } else {
        state.lastSyncError = null;
      }
      yield* save();
      return yield* getStatus;
    });

  const bumpPrimaryRevision = Effect.gen(function* () {
    if (state.role !== "primary") return yield* getStatus;
    state.revision = Math.max(1, state.revision) + 1;
    state.lastSyncedAt = new Date().toISOString();
    state.lastSyncError = null;
    yield* save();
    return yield* getStatus;
  });

  const applyManifest = (manifest: EnvironmentSyncManifest) =>
    Effect.gen(function* () {
      const validationError = validateManifestForState(state, manifest);
      if (validationError) {
        const driftState =
          validationError === "Ignored stale manifest revision." ? state.driftState : "error";
        state.lastSyncError =
          validationError === "Ignored stale manifest revision."
            ? state.lastSyncError
            : validationError;
        if (driftState === "error") state.driftState = "error";
        yield* save();
        return {
          applied: false,
          revision: state.revision,
          checksum: state.checksum,
          driftState: state.driftState,
          message: validationError,
        } satisfies EnvironmentSyncApplyResult;
      }

      state.driftState = "applying";
      yield* save();
      const previous = yield* serverSettings.getSettings;
      try {
        const patch: any = {};
        const ps = manifest.portable?.serverSettings ?? {};
        if (ps.keybindings !== undefined) patch.keybindings = ps.keybindings;
        if (ps.editor !== undefined) patch.editor = ps.editor;
        if (ps.defaultModelByProvider !== undefined)
          patch.defaultModelByProvider = ps.defaultModelByProvider;
        if (ps.interactionMode !== undefined) patch.interactionMode = ps.interactionMode;
        if (ps.notificationSounds !== undefined) patch.notificationSounds = ps.notificationSounds;
        if (Object.keys(patch).length > 0) {
          yield* serverSettings.updateSettings(patch as any);
        }
        state.syncGroupId = manifest.syncGroupId;
        state.primaryEnvironmentId = manifest.primaryEnvironmentId;
        state.revision = manifest.revision;
        state.checksum = manifest.checksum;
        if (manifest.portable?.appearance?.persistentModeAccentColor) {
          state.appearance = {
            persistentModeAccentColor: manifest.portable.appearance.persistentModeAccentColor,
          };
        }
        state.lastSyncedAt = new Date().toISOString();
        state.lastSyncError = null;
        state.driftState = "in_sync";
        state.lastAppliedManifest = manifest;
        yield* save();
        return {
          applied: true,
          revision: state.revision,
          checksum: state.checksum,
          driftState: "in_sync",
        } satisfies EnvironmentSyncApplyResult;
      } catch (error) {
        try {
          yield* serverSettings.updateSettings({
            keybindings: (previous as any).keybindings,
            editor: (previous as any).editor,
            defaultModelByProvider: (previous as any).defaultModelByProvider,
            interactionMode: (previous as any).interactionMode,
            notificationSounds: (previous as any).notificationSounds,
          } as any);
        } catch {
          // ignore rollback failure
        }
        state.lastSyncError = error instanceof Error ? error.message : String(error);
        state.driftState = "error";
        yield* save();
        return {
          applied: false,
          revision: state.revision,
          checksum: state.checksum,
          driftState: "error",
          message: state.lastSyncError ?? "Apply failed",
        } satisfies EnvironmentSyncApplyResult;
      }
    });

  const setAutoSync = (enabled: boolean) =>
    Effect.gen(function* () {
      state.autoSyncEnabled = enabled;
      yield* save();
      return yield* getStatus;
    });

  const setAppearance = (input: { persistentModeAccentColor: string }) =>
    Effect.gen(function* () {
      const color = input.persistentModeAccentColor?.trim() || "#A78BFA";
      state.appearance = { persistentModeAccentColor: color };
      if (state.role === "primary") {
        state.revision = Math.max(1, state.revision) + 1;
      }
      yield* save();
      return yield* getStatus;
    });

  const restoreLocalDrift = Effect.gen(function* () {
    if (state.role !== "remote" || !state.autoSyncEnabled || !state.lastAppliedManifest) return;
    const status = yield* getStatus;
    if (status.driftState === "drifted") {
      yield* applyManifest(state.lastAppliedManifest);
    }
  });

  const pullFromPrimary = Effect.gen(function* () {
    if (state.role !== "remote" || !state.autoSyncEnabled) return;
    const url = state.primarySyncUrl?.trim();
    if (!url) return;
    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (state.primarySyncToken) headers.authorization = `Bearer ${state.primarySyncToken}`;
      const res = yield* Effect.promise(() =>
        fetch(url.replace(/\/+$/, "") + "/api/env-sync/manifest", { headers }),
      );
      if (!res.ok) {
        state.lastSyncError = `Primary pull failed (${res.status})`;
        yield* save();
        return;
      }
      const manifest = (yield* Effect.promise(() => res.json())) as EnvironmentSyncManifest;
      if (!manifest || typeof manifest !== "object" || !("checksum" in manifest)) return;
      if (state.checksum !== manifest.checksum || state.driftState !== "in_sync") {
        yield* applyManifest(manifest);
      }
    } catch (error) {
      state.lastSyncError = error instanceof Error ? error.message : String(error);
      yield* save();
    }
  });

  const tickBackground = Effect.gen(function* () {
    // Primary: refresh status to bump revision when portable config changed.
    if (state.role === "primary" && state.autoSyncEnabled) {
      yield* getStatus;
      return;
    }
    if (state.role === "remote" && state.autoSyncEnabled) {
      yield* pullFromPrimary;
      yield* restoreLocalDrift;
    }
  });

  // Backend-managed sync tick (UI-independent): periodic drift restore / primary refresh / optional pull.
  const startBackground: Effect.Effect<void> = Effect.gen(function* () {
    yield* Effect.forkDetach(
      Effect.forever(
        Effect.gen(function* () {
          yield* tickBackground.pipe(Effect.catch(() => Effect.void));
          yield* Effect.sleep(10_000);
        }),
      ),
    );
  }).pipe(Effect.asVoid, Effect.catch(() => Effect.void));

  return {
    getStatus,
    buildManifest,
    setRole,
    applyManifest,
    setAutoSync,
    setAppearance,
    bumpPrimaryRevision,
    startBackground,
  } satisfies EnvironmentSyncServiceApi;
});

export class EnvironmentSyncService extends Context.Service<
  EnvironmentSyncService,
  EnvironmentSyncServiceApi
>()("t3/server/EnvironmentSyncService") {}

export const layer = Layer.effect(EnvironmentSyncService, make);
