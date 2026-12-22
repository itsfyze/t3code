import { useEffect, useRef } from "react";
import { useAtomCommand } from "../state/use-atom-command";
import { serverEnvironment } from "../state/server";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { useEnvironments } from "../state/environments";
import type { EnvironmentId } from "@t3tools/contracts";

type SyncStatus = {
  environmentId: string;
  role: "primary" | "remote" | "unconfigured";
  syncGroupId: string | null;
  primaryEnvironmentId: string | null;
  revision: number;
  checksum: string | null;
  driftState: string;
  autoSyncEnabled: boolean;
  lastSyncError: string | null;
};

const RETRY_MS = 5000;
const POLL_MS = 4000;

export function useEnvironmentSyncTransport(enabled = true) {
  const { environments } = useEnvironments();
  const getStatus = useAtomCommand(serverEnvironment.environmentSyncGetStatus as any, {
    reportFailure: false,
  });
  const getManifest = useAtomCommand(serverEnvironment.environmentSyncGetManifest as any, {
    reportFailure: false,
  });
  const applyManifest = useAtomCommand(serverEnvironment.environmentSyncApplyManifest as any, {
    reportFailure: false,
  });
  const lastPushedChecksum = useRef<string | null>(null);
  const lastAttemptAt = useRef(0);
  const inFlight = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    async function tick() {
      if (cancelled || inFlight.current) return;
      const now = Date.now();
      if (now - lastAttemptAt.current < RETRY_MS) return;
      inFlight.current = true;
      lastAttemptAt.current = now;
      try {
        const connected = environments.filter((e) => {
          const p = appAtomRegistry.get(environmentPresentations.presentationAtom(e.environmentId));
          return p?.connection.phase === "connected" && p.serverConfig !== null;
        });
        if (connected.length < 2) return;
        const statuses = await Promise.all(
          connected.map(async (e) => {
            const r = await getStatus({ environmentId: e.environmentId, input: {} } as any);
            return (r as any)?.ok ? { env: e, status: (r as any).value as SyncStatus } : null;
          }),
        );
        const ok = statuses.filter(Boolean) as Array<{
          env: (typeof connected)[number];
          status: SyncStatus;
        }>;
        const primary = ok.find((x) => x.status.role === "primary" && x.status.autoSyncEnabled);
        if (!primary) return;
        const manifestRes = await getManifest({
          environmentId: primary.env.environmentId,
          input: {} as any,
        } as any);
        if (!(manifestRes as any)?.ok) return;
        const manifest = (manifestRes as any).value;
        const targets = ok.filter(
          (x) =>
            x.env.environmentId !== primary.env.environmentId &&
            x.status.role === "remote" &&
            x.status.autoSyncEnabled &&
            (!x.status.syncGroupId || x.status.syncGroupId === primary.status.syncGroupId) &&
            (!x.status.primaryEnvironmentId ||
              x.status.primaryEnvironmentId === primary.status.environmentId) &&
            (x.status.checksum !== manifest.checksum || x.status.driftState !== "in_sync"),
        );
        // also restore drifted remotes even if checksum matches local status but drift reported
        const drifted = ok.filter(
          (x) =>
            x.env.environmentId !== primary.env.environmentId &&
            x.status.role === "remote" &&
            x.status.autoSyncEnabled &&
            x.status.driftState === "drifted",
        );
        const allTargets = new Map<string, (typeof targets)[number]>();
        for (const t of [...targets, ...drifted]) allTargets.set(t.env.environmentId, t);
        if (allTargets.size === 0) {
          lastPushedChecksum.current = manifest.checksum;
          return;
        }
        for (const t of allTargets.values()) {
          await applyManifest({
            environmentId: t.env.environmentId as EnvironmentId,
            input: { manifest },
          } as any);
        }
        lastPushedChecksum.current = manifest.checksum;
      } finally {
        inFlight.current = false;
      }
    }

    void tick();
    const id = window.setInterval(() => void tick(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [enabled, environments, getStatus, getManifest, applyManifest]);
}
