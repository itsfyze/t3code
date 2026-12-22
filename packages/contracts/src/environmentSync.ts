import * as Schema from "effect/Schema";

export const EnvironmentSyncRole = Schema.Literals(["primary", "remote", "unconfigured"]);
export type EnvironmentSyncRole = typeof EnvironmentSyncRole.Type;

export const EnvironmentSyncDriftState = Schema.Literals(["in_sync", "drifted", "unknown", "applying", "error"]);
export type EnvironmentSyncDriftState = typeof EnvironmentSyncDriftState.Type;

export const EnvironmentSyncProviderProvisioningState = Schema.Literals([
  "ready",
  "missing_runtime",
  "auth_required",
  "unsupported",
  "error",
]);
export type EnvironmentSyncProviderProvisioningState = typeof EnvironmentSyncProviderProvisioningState.Type;

export const EnvironmentSyncPortableServerSettings = Schema.Struct({
  keybindings: Schema.optional(Schema.Unknown),
  editor: Schema.optional(Schema.Unknown),
  defaultModelByProvider: Schema.optional(Schema.Unknown),
  interactionMode: Schema.optional(Schema.Unknown),
  notificationSounds: Schema.optional(Schema.Unknown),
});
export type EnvironmentSyncPortableServerSettings = typeof EnvironmentSyncPortableServerSettings.Type;

export const EnvironmentSyncAppearance = Schema.Struct({
  persistentModeAccentColor: Schema.String,
});
export type EnvironmentSyncAppearance = typeof EnvironmentSyncAppearance.Type;

export const EnvironmentSyncManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  syncGroupId: Schema.String,
  revision: Schema.Number,
  issuedAt: Schema.String,
  primaryEnvironmentId: Schema.String,
  checksum: Schema.String,
  portable: Schema.Struct({
    serverSettings: EnvironmentSyncPortableServerSettings,
    appearance: Schema.optional(EnvironmentSyncAppearance),
    providerProfiles: Schema.Array(
      Schema.Struct({
        provider: Schema.String,
        profileId: Schema.String,
        profileName: Schema.String,
        source: Schema.String,
        hasCredential: Schema.Boolean,
      }),
    ),
  }),
});
export type EnvironmentSyncManifest = typeof EnvironmentSyncManifest.Type;

export const EnvironmentSyncProviderStatus = Schema.Struct({
  provider: Schema.String,
  profileId: Schema.String,
  profileName: Schema.String,
  state: EnvironmentSyncProviderProvisioningState,
  message: Schema.optional(Schema.String),
});
export type EnvironmentSyncProviderStatus = typeof EnvironmentSyncProviderStatus.Type;

export const EnvironmentSyncStatus = Schema.Struct({
  environmentId: Schema.String,
  role: EnvironmentSyncRole,
  syncGroupId: Schema.NullOr(Schema.String),
  primaryEnvironmentId: Schema.NullOr(Schema.String),
  revision: Schema.Number,
  checksum: Schema.NullOr(Schema.String),
  lastSyncedAt: Schema.NullOr(Schema.String),
  lastSyncError: Schema.NullOr(Schema.String),
  driftState: EnvironmentSyncDriftState,
  autoSyncEnabled: Schema.Boolean,
  appearance: EnvironmentSyncAppearance,
  providerStatuses: Schema.Array(EnvironmentSyncProviderStatus),
});
export type EnvironmentSyncStatus = typeof EnvironmentSyncStatus.Type;

export const EnvironmentSyncSetRoleInput = Schema.Struct({
  role: Schema.Literals(["primary", "remote"]),
  syncGroupId: Schema.optional(Schema.String),
  primaryEnvironmentId: Schema.optional(Schema.String),
});
export type EnvironmentSyncSetRoleInput = typeof EnvironmentSyncSetRoleInput.Type;

export const EnvironmentSyncApplyResult = Schema.Struct({
  applied: Schema.Boolean,
  revision: Schema.Number,
  checksum: Schema.NullOr(Schema.String),
  driftState: EnvironmentSyncDriftState,
  message: Schema.optional(Schema.String),
});
export type EnvironmentSyncApplyResult = typeof EnvironmentSyncApplyResult.Type;
