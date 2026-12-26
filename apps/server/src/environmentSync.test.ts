import { describe, expect, it } from "@effect/vitest";

import {
  buildManifestFromSettings,
  checksumFor,
  defaultSyncState,
  manifestChecksum,
  portableServerSettings,
  validateManifestForState,
} from "./environmentSync.logic.ts";

describe("environmentSync", () => {
  it("builds stable checksums for equivalent objects", () => {
    expect(checksumFor({ a: 1, b: { c: 2, d: 3 } })).toBe(checksumFor({ b: { d: 3, c: 2 }, a: 1 }));
  });

  it("keeps manifest checksum stable when only issuedAt changes", () => {
    const a = buildManifestFromSettings({
      settings: { editor: { theme: "light" }, defaultModelByProvider: { codex: "gpt-5" } },
      syncGroupId: "g1",
      revision: 2,
      primaryEnvironmentId: "p1",
      issuedAt: "2026-01-01T00:00:00.000Z",
    });
    const b = buildManifestFromSettings({
      settings: { editor: { theme: "light" }, defaultModelByProvider: { codex: "gpt-5" } },
      syncGroupId: "g1",
      revision: 2,
      primaryEnvironmentId: "p1",
      issuedAt: "2026-12-22T00:00:00.000Z",
    });
    expect(a.checksum).toBe(b.checksum);
    expect(a.issuedAt).not.toBe(b.issuedAt);
  });

  it("excludes machine-specific workspaces from portable settings", () => {
    const portable = portableServerSettings({
      responseStreamingMode: "paragraph",
      agentFeedback: { mode: "on-request" },
      workspaces: [{ path: "C:\\secret" }],
    });
    expect(portable.responseStreamingMode).toBe("paragraph");
    expect(portable.agentFeedback).toEqual({ mode: "on-request" });
    expect("workspaces" in portable).toBe(false);
  });

  it("validates manifest checksum and rejects tampering", () => {
    const state = {
      ...defaultSyncState(),
      role: "remote" as const,
      syncGroupId: "g1",
      primaryEnvironmentId: "p1",
      revision: 1,
    };
    const manifest = buildManifestFromSettings({
      settings: { editor: { theme: "light" } },
      syncGroupId: "g1",
      revision: 2,
      primaryEnvironmentId: "p1",
      issuedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(validateManifestForState(state, manifest)).toBeNull();
    const bad = {
      ...manifest,
      portable: { ...manifest.portable, serverSettings: { editor: { theme: "dark" } } },
    };
    expect(validateManifestForState(state, bad as any)).toBe("Manifest checksum is invalid.");
  });

  it("rejects stale or wrong-primary manifests and enforces remote role", () => {
    const remote = {
      ...defaultSyncState(),
      role: "remote" as const,
      syncGroupId: "g1",
      primaryEnvironmentId: "p1",
      revision: 5,
    };
    const stale = buildManifestFromSettings({
      settings: {},
      syncGroupId: "g1",
      revision: 4,
      primaryEnvironmentId: "p1",
      issuedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(validateManifestForState(remote, stale)).toBe("Ignored stale manifest revision.");

    const wrongPrimary = {
      ...stale,
      revision: 6,
      primaryEnvironmentId: "p-other",
      checksum: manifestChecksum({ ...stale, revision: 6, primaryEnvironmentId: "p-other" }),
    };
    expect(validateManifestForState(remote, wrongPrimary)).toBe("Primary environment mismatch.");

    const primary = { ...remote, role: "primary" as const };
    const ok = {
      ...stale,
      revision: 6,
      primaryEnvironmentId: "p1",
      checksum: manifestChecksum({ ...stale, revision: 6, primaryEnvironmentId: "p1" }),
    };
    expect(validateManifestForState(primary, ok as any)).toBe(
      "This environment is not configured as a remote.",
    );
  });

  it("rejects changed manifest content without advancing the revision", () => {
    const accepted = buildManifestFromSettings({
      settings: { responseStreamingMode: "paragraph" },
      syncGroupId: "g1",
      revision: 5,
      primaryEnvironmentId: "p1",
      issuedAt: "2026-01-01T00:00:00.000Z",
    });
    const remote = {
      ...defaultSyncState(),
      role: "remote" as const,
      syncGroupId: "g1",
      primaryEnvironmentId: "p1",
      revision: 5,
      checksum: accepted.checksum,
      lastAppliedManifest: accepted,
    };
    const changed = buildManifestFromSettings({
      settings: { responseStreamingMode: "token" },
      syncGroupId: "g1",
      revision: 5,
      primaryEnvironmentId: "p1",
      issuedAt: "2026-01-01T00:00:01.000Z",
    });

    expect(validateManifestForState(remote, accepted)).toBeNull();
    expect(validateManifestForState(remote, changed)).toBe(
      "Manifest content changed without a revision advance.",
    );
  });
});
