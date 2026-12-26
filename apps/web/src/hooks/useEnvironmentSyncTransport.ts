import { useEffect, useRef } from "react";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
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
  const getStatus = useAtomQueryRunner(serverEnvironment.environmentSyncGetStatus, {
    reportFailure: false,
  });
  const getManifest = useAtomQueryRunner(serverEnvironment.environmentSyncGetManifest, {
    reportFailure: false,
  });
  const applyManifest = useAtomCommand(serverEnvironment.environmentSyncApplyManifest, {
    reportFailure: false,
  });
  const lastAttemptAt = useRef(0);
  const inFlight = useRef(false);

  // Keep the polling timer and environment RPC sync loop active only while this hook is mounted.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- this effect owns a timer and remote sync work.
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
            const r = await getStatus({ environmentId: e.environmentId, input: {} });
            return r._tag === "Success" ? { env: e, status: r.value as SyncStatus } : null;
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
          input: {},
        });
        if (manifestRes._tag !== "Success") return;
        const manifest = manifestRes.value;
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
          return;
        }
        for (const t of allTargets.values()) {
          const result = await applyManifest({
            environmentId: t.env.environmentId as EnvironmentId,
            input: { manifest },
          });
          if (result._tag !== "Success" || !result.value.applied) continue;
        }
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
