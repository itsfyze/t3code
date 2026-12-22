import type {
  EnvironmentSyncApplyResult,
  EnvironmentSyncManifest,
  EnvironmentSyncStatus,
  ServerSettingsError,
} from "@t3tools/contracts";
import { EnvironmentSyncManifest as EnvironmentSyncManifestSchema } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";
import {
  buildManifestFromSettings,
  defaultSyncState,
  providerStatusesFromSettings,
  validateManifestForState,
  type SyncState,
} from "./environmentSync.logic.ts";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const readJson = <T>(fileSystem: FileSystem.FileSystem, file: string): Effect.Effect<T | null> =>
  fileSystem.readFileString(file).pipe(
    Effect.flatMap(decodeJson),
    Effect.map((value) => value as T),
    Effect.orElseSucceed(() => null),
  );

const writeJsonAtomic = Effect.fn("EnvironmentSync.writeJsonAtomic")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  file: string,
  value: unknown,
) {
  yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
  const tmp = `${file}.${SecureRandom.uuidV4Unsafe()}.tmp`;
  const contents = yield* encodeJson(value);
  yield* fileSystem.writeFileString(tmp, contents);
  yield* fileSystem.rename(tmp, file);
}, Effect.orDie);

type EnvironmentSyncServiceApi = {
  getStatus: Effect.Effect<EnvironmentSyncStatus, ServerSettingsError>;
  buildManifest: Effect.Effect<EnvironmentSyncManifest, ServerSettingsError>;
  setRole: (input: {
    role: "primary" | "remote";
    syncGroupId?: string;
    primaryEnvironmentId?: string;
  }) => Effect.Effect<EnvironmentSyncStatus, ServerSettingsError>;
  applyManifest: (
    manifest: EnvironmentSyncManifest,
  ) => Effect.Effect<EnvironmentSyncApplyResult, ServerSettingsError>;
  setAutoSync: (enabled: boolean) => Effect.Effect<EnvironmentSyncStatus, ServerSettingsError>;
  setAppearance: (input: {
    persistentModeAccentColor: string;
  }) => Effect.Effect<EnvironmentSyncStatus, ServerSettingsError>;
  bumpPrimaryRevision: Effect.Effect<EnvironmentSyncStatus, ServerSettingsError>;
  startBackground: Effect.Effect<void>;
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const file = path.join(config.baseDir, "environment-sync.json");

  let state = (yield* readJson<SyncState>(fileSystem, file)) ?? defaultSyncState();
  if (!state.environmentId) state.environmentId = SecureRandom.uuidV4Unsafe();
  if (!state.appearance?.persistentModeAccentColor)
    state.appearance = { persistentModeAccentColor: "#A78BFA" };
  const save = () => writeJsonAtomic(fileSystem, path, file, state);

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

  const setRole = Effect.fn("EnvironmentSyncService.setRole")(function* (input: {
    role: "primary" | "remote";
    syncGroupId?: string;
    primaryEnvironmentId?: string;
  }) {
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
    state.lastSyncedAt = DateTime.formatIso(yield* DateTime.now);
    state.lastSyncError = null;
    yield* save();
    return yield* getStatus;
  });

  const applyManifest = Effect.fn("EnvironmentSyncService.applyManifest")(function* (
    manifest: EnvironmentSyncManifest,
  ) {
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
    const apply = Effect.gen(function* () {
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
      state.lastSyncedAt = DateTime.formatIso(yield* DateTime.now);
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
    });
    return yield* apply.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* serverSettings
            .updateSettings({
              keybindings: (previous as any).keybindings,
              editor: (previous as any).editor,
              defaultModelByProvider: (previous as any).defaultModelByProvider,
              interactionMode: (previous as any).interactionMode,
              notificationSounds: (previous as any).notificationSounds,
            } as any)
            .pipe(Effect.ignore);
          state.lastSyncError = error.message;
          state.driftState = "error";
          yield* save();
          return {
            applied: false,
            revision: state.revision,
            checksum: state.checksum,
            driftState: "error",
            message: state.lastSyncError ?? "Apply failed",
          } satisfies EnvironmentSyncApplyResult;
        }),
      ),
    );
  });

  const setAutoSync = Effect.fn("EnvironmentSyncService.setAutoSync")(function* (enabled: boolean) {
    state.autoSyncEnabled = enabled;
    yield* save();
    return yield* getStatus;
  });

  const setAppearance = Effect.fn("EnvironmentSyncService.setAppearance")(function* (input: {
    persistentModeAccentColor: string;
  }) {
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

  const pullFromPrimary = Effect.fn("EnvironmentSyncService.pullFromPrimary")(function* () {
    if (state.role !== "remote" || !state.autoSyncEnabled) return;
    const url = state.primarySyncUrl?.trim();
    if (!url) return;
    let request = HttpClientRequest.get(`${url.replace(/\/+$/, "")}/api/env-sync/manifest`).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    if (state.primarySyncToken)
      request = request.pipe(HttpClientRequest.bearerToken(state.primarySyncToken));
    const manifest = yield* httpClient
      .execute(request)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentSyncManifestSchema)),
      );
    if (state.checksum !== manifest.checksum || state.driftState !== "in_sync") {
      yield* applyManifest(manifest);
    }
  });

  const tickBackground = Effect.gen(function* () {
    // Primary: refresh status to bump revision when portable config changed.
    if (state.role === "primary" && state.autoSyncEnabled) {
      yield* getStatus;
      return;
    }
    if (state.role === "remote" && state.autoSyncEnabled) {
      yield* pullFromPrimary().pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            state.lastSyncError = String(error);
            yield* save();
          }),
        ),
      );
      yield* restoreLocalDrift;
    }
  });

  // Backend-managed sync tick (UI-independent): periodic drift restore / primary refresh / optional pull.
  const startBackground: Effect.Effect<void> = Effect.forkDetach(
    Effect.forever(
      Effect.gen(function* () {
        yield* tickBackground.pipe(Effect.ignore);
        yield* Effect.sleep(10_000);
      }),
    ),
  ).pipe(Effect.asVoid);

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
>()("t3/environmentSync/EnvironmentSyncService") {}

export const layer = Layer.effect(EnvironmentSyncService, make);
