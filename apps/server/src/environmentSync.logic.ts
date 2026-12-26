// oxlint-disable-next-line effecttsgo/node-builtin-import -- checksum validation is a synchronous pure helper.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentSyncManifest, EnvironmentSyncProviderStatus } from "@t3tools/contracts";

export type SyncState = {
  environmentId: string;
  role: "primary" | "remote" | "unconfigured";
  syncGroupId: string | null;
  primaryEnvironmentId: string | null;
  revision: number;
  checksum: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  driftState: "in_sync" | "drifted" | "unknown" | "applying" | "error";
  autoSyncEnabled: boolean;
  appearance: { persistentModeAccentColor: string };
  lastAppliedManifest: EnvironmentSyncManifest | null;
  /** Local-only: remote pull source. Never synced. */
  primarySyncUrl?: string | null;
  /** Local-only auth token for primarySyncUrl. Never synced. */
  primarySyncToken?: string | null;
};

export const DEFAULT_PERSISTENT_MODE_ACCENT_COLOR = "#A78BFA";

export const defaultSyncState = (): SyncState => ({
  environmentId: NodeCrypto.randomUUID(),
  role: "unconfigured",
  syncGroupId: null,
  primaryEnvironmentId: null,
  revision: 0,
  checksum: null,
  lastSyncedAt: null,
  lastSyncError: null,
  driftState: "unknown",
  autoSyncEnabled: true,
  appearance: { persistentModeAccentColor: DEFAULT_PERSISTENT_MODE_ACCENT_COLOR },
  lastAppliedManifest: null,
});

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, stableValue(value[k])]),
    );
  }
  return value;
}

export function checksumFor(value: unknown): string {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(stableValue(value)))
    .digest("hex");
}

export function portableServerSettings(settings: unknown) {
  // Only genuinely portable settings. Never sync workspaces/project paths/machine-specific metadata.
  const source =
    typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>) : {};
  const responseStreamingValue = source["responseStreamingMode"];
  const responseStreamingMode: "turn" | "paragraph" | undefined =
    responseStreamingValue === "turn"
      ? "turn"
      : responseStreamingValue === "paragraph"
        ? "paragraph"
        : undefined;
  const feedback = source["agentFeedback"];
  const rawFeedbackMode =
    typeof feedback === "object" && feedback !== null
      ? (feedback as Record<string, unknown>)["mode"]
      : undefined;
  const feedbackMode: "off" | "on-request" | "auto" | undefined =
    rawFeedbackMode === "off" || rawFeedbackMode === "on-request" || rawFeedbackMode === "auto"
      ? rawFeedbackMode
      : undefined;
  return {
    ...(responseStreamingMode === undefined ? {} : { responseStreamingMode }),
    ...(feedbackMode === undefined ? {} : { agentFeedback: { mode: feedbackMode } }),
  };
}

export function providerStatusesFromSettings(settings: any): EnvironmentSyncProviderStatus[] {
  const providers = isObject(settings?.providers)
    ? (settings.providers as Record<string, any>)
    : {};
  const out: EnvironmentSyncProviderStatus[] = [];
  for (const [provider, cfg] of Object.entries(providers)) {
    const profiles = Array.isArray(cfg?.profiles) ? cfg.profiles : [];
    for (const profile of profiles) {
      const hasCredential = Boolean(
        profile?.apiKey || profile?.token || profile?.credential || profile?.secret,
      );
      out.push({
        provider,
        profileId: String(profile?.id ?? profile?.profileId ?? "default"),
        profileName: String(profile?.name ?? profile?.profileName ?? "Default"),
        state: hasCredential ? "auth_required" : "ready",
        message: hasCredential
          ? "Credentials are machine-local and were not synced. Re-authenticate on this environment if required."
          : "No stored credential detected in profile metadata.",
      });
    }
  }
  return out;
}

function manifestChecksumBase(manifest: {
  schemaVersion: 1;
  syncGroupId: string;
  revision: number;
  primaryEnvironmentId: string;
  portable: unknown;
}) {
  // issuedAt is metadata; checksum covers authoritative portable content + identity/revision.
  return {
    schemaVersion: manifest.schemaVersion,
    syncGroupId: manifest.syncGroupId,
    revision: manifest.revision,
    primaryEnvironmentId: manifest.primaryEnvironmentId,
    portable: manifest.portable,
  };
}

export function buildManifestFromSettings(args: {
  settings: unknown;
  syncGroupId: string;
  revision: number;
  primaryEnvironmentId: string;
  issuedAt: string;
  appearance?: { persistentModeAccentColor: string };
}): EnvironmentSyncManifest {
  const portable = {
    serverSettings: portableServerSettings(args.settings),
    appearance: args.appearance ?? {
      persistentModeAccentColor: DEFAULT_PERSISTENT_MODE_ACCENT_COLOR,
    },
    providerProfiles: providerStatusesFromSettings(args.settings).map((p) => ({
      provider: p.provider,
      profileId: p.profileId,
      profileName: p.profileName,
      source: "local",
      hasCredential: p.state === "auth_required",
    })),
  };
  const manifest = {
    schemaVersion: 1 as const,
    syncGroupId: args.syncGroupId,
    revision: args.revision,
    issuedAt: args.issuedAt,
    primaryEnvironmentId: args.primaryEnvironmentId,
    portable,
  };
  return { ...manifest, checksum: checksumFor(manifestChecksumBase(manifest)) };
}

export function manifestChecksum(manifest: EnvironmentSyncManifest): string {
  return checksumFor(manifestChecksumBase(manifest));
}

function legacyManifestChecksum(manifest: EnvironmentSyncManifest): string {
  return checksumFor({
    schemaVersion: manifest.schemaVersion,
    syncGroupId: manifest.syncGroupId,
    revision: manifest.revision,
    issuedAt: manifest.issuedAt,
    primaryEnvironmentId: manifest.primaryEnvironmentId,
    portable: manifest.portable,
  });
}

export function validateManifestForState(
  state: SyncState,
  manifest: EnvironmentSyncManifest,
): string | null {
  if (state.role !== "remote") return "This environment is not configured as a remote.";
  if (state.syncGroupId && manifest.syncGroupId !== state.syncGroupId)
    return "Sync group mismatch.";
  if (state.primaryEnvironmentId && manifest.primaryEnvironmentId !== state.primaryEnvironmentId)
    return "Primary environment mismatch.";
  const expected = manifestChecksum(manifest);
  const legacy = legacyManifestChecksum(manifest);
  if (manifest.checksum !== expected && manifest.checksum !== legacy)
    return "Manifest checksum is invalid.";
  if (manifest.revision < state.revision) return "Ignored stale manifest revision.";
  if (
    state.lastAppliedManifest &&
    manifest.revision === state.lastAppliedManifest.revision &&
    manifest.checksum !== state.lastAppliedManifest.checksum
  )
    return "Manifest content changed without a revision advance.";
  if (!manifest.primaryEnvironmentId || !manifest.syncGroupId)
    return "Manifest is missing sync identity.";
  return null;
}
