import { useCallback, useEffect, useMemo, useState } from "react";
import { msg, useGT } from "gt-react";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useEnvironments } from "../../state/environments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import type { EnvironmentId } from "@t3tools/contracts";

type EnvSyncStatus = {
  environmentId: string;
  role: "primary" | "remote" | "unconfigured";
  syncGroupId: string | null;
  primaryEnvironmentId: string | null;
  revision: number;
  checksum: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  driftState: string;
  autoSyncEnabled: boolean;
  appearance: { persistentModeAccentColor: string };
  providerStatuses: Array<{
    provider: string;
    profileName: string;
    state: string;
    message: string | null;
  }>;
};

export function EnvironmentSyncSettingsPanel() {
  const gt = useGT();
  const { target } = useSettingsScope();
  const envId = target?.environmentId as EnvironmentId | undefined;
  const { environments } = useEnvironments();
  const getStatus = useAtomCommand(serverEnvironment.environmentSyncGetStatus as any, {
    reportFailure: false,
  });
  const setRole = useAtomCommand(serverEnvironment.environmentSyncSetRole as any, {
    reportFailure: false,
  });
  const getManifest = useAtomCommand(serverEnvironment.environmentSyncGetManifest as any, {
    reportFailure: false,
  });
  const applyManifest = useAtomCommand(serverEnvironment.environmentSyncApplyManifest as any, {
    reportFailure: false,
  });
  const setAutoSync = useAtomCommand(serverEnvironment.environmentSyncSetAutoSync as any, {
    reportFailure: false,
  });
  const [status, setStatus] = useState<EnvSyncStatus | null>(null);
  const [allStatuses, setAllStatuses] = useState<Record<string, EnvSyncStatus | null>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>("");

  const connectedEnvs = useMemo(
    () =>
      environments.filter((e) => {
        const p = appAtomRegistry.get(environmentPresentations.presentationAtom(e.environmentId));
        return p?.connection.phase === "connected" && p.serverConfig !== null;
      }),
    [environments],
  );

  const refresh = useCallback(async () => {
    if (!envId) return;
    const r = await getStatus({ environmentId: envId, input: {} } as any);
    if ((r as any)?.ok) setStatus((r as any).value);
    const entries = await Promise.all(
      connectedEnvs.map(async (e) => {
        const sr = await getStatus({ environmentId: e.environmentId, input: {} } as any);
        return [
          e.environmentId,
          (sr as any)?.ok ? ((sr as any).value as EnvSyncStatus) : null,
        ] as const;
      }),
    );
    setAllStatuses(Object.fromEntries(entries));
  }, [envId, connectedEnvs, getStatus]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function makePrimary() {
    if (!envId) return;
    setBusy(true);
    setMessage("");
    const r = await setRole({ environmentId: envId, input: { role: "primary" } } as any);
    if ((r as any)?.ok) setStatus((r as any).value);
    setBusy(false);
    void refresh();
  }

  async function makeRemote() {
    if (!envId) return;
    const primary = connectedEnvs.find((e) => allStatuses[e.environmentId]?.role === "primary");
    const primaryId = primary?.environmentId ?? window.prompt(gt`Primary environment ID`) ?? "";
    const groupId =
      (primary ? allStatuses[primary.environmentId]?.syncGroupId : null) ??
      window.prompt(gt`Sync group ID (optional)`) ??
      undefined;
    if (!primaryId) return;
    setBusy(true);
    setMessage("");
    const r = await setRole({
      environmentId: envId,
      input: { role: "remote", primaryEnvironmentId: primaryId, syncGroupId: groupId || undefined },
    } as any);
    if ((r as any)?.ok) setStatus((r as any).value);
    setBusy(false);
    void refresh();
  }

  async function syncNowToRemotes() {
    if (!envId) return;
    setBusy(true);
    setMessage("");
    try {
      const m = await getManifest({ environmentId: envId, input: {} } as any);
      if (!(m as any)?.ok) {
        setMessage("Could not read manifest from this environment.");
        return;
      }
      const manifest = (m as any).value;
      const localStatus = status;
      const isPrimary = localStatus?.role === "primary";
      const remotes = connectedEnvs.filter((e) => {
        if (e.environmentId === envId) return false;
        const s = allStatuses[e.environmentId];
        if (!s || s.role !== "remote") return false;
        if (
          isPrimary &&
          s.syncGroupId &&
          manifest.syncGroupId &&
          s.syncGroupId !== manifest.syncGroupId
        )
          return false;
        if (
          isPrimary &&
          s.primaryEnvironmentId &&
          s.primaryEnvironmentId !== manifest.primaryEnvironmentId
        )
          return false;
        return true;
      });
      if (remotes.length === 0) {
        // fallback: apply locally (useful for drift restore on a remote)
        const a = await applyManifest({ environmentId: envId, input: { manifest } } as any);
        setMessage(
          (a as any)?.value?.message ??
            ((a as any)?.value?.applied ? "Sync applied locally." : "No remote targets found."),
        );
      } else {
        const results: string[] = [];
        for (const remote of remotes) {
          const a = await applyManifest({
            environmentId: remote.environmentId,
            input: { manifest },
          } as any);
          const ok = (a as any)?.ok && (a as any)?.value?.applied;
          results.push(
            `${remote.label}: ${ok ? "synced" : ((a as any)?.value?.message ?? "failed")}`,
          );
        }
        setMessage(results.join(" | "));
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function restoreDrift() {
    if (!envId) return;
    setBusy(true);
    setMessage("");
    try {
      // Restore by pulling authoritative manifest from primary if known.
      const primaryId = status?.primaryEnvironmentId;
      const primaryEnv = primaryId
        ? connectedEnvs.find((e) => e.environmentId === primaryId)
        : null;
      const sourceEnvId = primaryEnv?.environmentId ?? envId;
      const m = await getManifest({ environmentId: sourceEnvId, input: {} } as any);
      if (!(m as any)?.ok) {
        setMessage("Could not read manifest for restore.");
        return;
      }
      const a = await applyManifest({
        environmentId: envId,
        input: { manifest: (m as any).value },
      } as any);
      setMessage(
        (a as any)?.value?.message ??
          ((a as any)?.value?.applied ? "Drift restored." : "Restore not applied."),
      );
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function toggleAuto() {
    if (!envId || !status) return;
    setBusy(true);
    const r = await setAutoSync({
      environmentId: envId,
      input: { enabled: !status.autoSyncEnabled },
    } as any);
    if ((r as any)?.ok) setStatus((r as any).value);
    setBusy(false);
  }

  return (
    <SettingsPageContainer>
      <SettingsSection id="environment-sync" title={gt`Environment sync`}>
        <SettingsRow
          id="environment-sync-role"
          title={gt`This environment`}
          description={gt`Primary is authoritative. Remotes receive and restore portable configuration over authenticated environment connections.`}
          control={<div className="text-xs text-muted-foreground">{status?.role ?? "unknown"}</div>}
        />
        <SettingsRow
          id="environment-sync-group"
          title={gt`Sync group / primary`}
          description={gt`Remote environments must match the primary environment and sync group.`}
          control={
            <div className="text-xs text-muted-foreground break-all text-right">
              group: {status?.syncGroupId ?? "-"}
              <br />
              primary: {status?.primaryEnvironmentId ?? "-"}
            </div>
          }
        />
        <SettingsRow
          id="environment-sync-status"
          title={gt`Sync status`}
          description={gt`Last sync, revision, drift and errors from the backend.`}
          control={
            <div className="text-xs text-muted-foreground text-right">
              {status?.driftState ?? "unknown"} · rev {status?.revision ?? 0}
              {status?.lastSyncedAt ? (
                <>
                  <br />
                  {status.lastSyncedAt}
                </>
              ) : null}
              {status?.lastSyncError ? (
                <>
                  <br />
                  <span className="text-destructive">{status.lastSyncError}</span>
                </>
              ) : null}
            </div>
          }
        />
        <div className="flex flex-wrap gap-2 px-4 py-2">
          <button
            type="button"
            disabled={busy || !envId}
            onClick={() => void makePrimary()}
            className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
          >{gt`Make primary`}</button>
          <button
            type="button"
            disabled={busy || !envId}
            onClick={() => void makeRemote()}
            className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
          >{gt`Set as remote`}</button>
          <button
            type="button"
            disabled={busy || !envId}
            onClick={() => void syncNowToRemotes()}
            className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
          >{gt`Sync now`}</button>
          <button
            type="button"
            disabled={busy || !envId}
            onClick={() => void restoreDrift()}
            className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
          >{gt`Restore drift`}</button>
          <button
            type="button"
            disabled={busy || !envId}
            onClick={() => void toggleAuto()}
            className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
          >
            {status?.autoSyncEnabled ? gt`Auto sync: on` : gt`Auto sync: off`}
          </button>
          <button
            type="button"
            disabled={busy || !envId}
            onClick={() => void refresh()}
            className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
          >{gt`Refresh`}</button>
        </div>
        <SettingsRow
          id="environment-sync-targets"
          title={gt`Connected environments`}
          description={gt`Cross-environment sync uses existing authenticated environment RPC connections. Only matching remote environments in the same sync group are updated.`}
          control={
            <div className="text-xs text-muted-foreground text-right max-w-[320px] space-y-1">
              {connectedEnvs.length === 0 ? (
                <div>None</div>
              ) : (
                connectedEnvs.map((e) => {
                  const s = allStatuses[e.environmentId];
                  return (
                    <div key={e.environmentId} className="break-all">
                      <span className="font-medium text-foreground/80">{e.label}</span>
                      {" · "}
                      {s?.role ?? "unknown"}
                      {" · "}
                      {s?.driftState ?? "?"}
                      {" · "}rev {s?.revision ?? 0}
                      {s?.lastSyncError ? (
                        <span className="text-destructive"> · {s.lastSyncError}</span>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          }
        />
        <SettingsRow
          id="environment-sync-providers"
          title={gt`Provider provisioning`}
          description={gt`Portable profile metadata can sync; credentials/runtime auth may still be required per machine. No secrets are copied blindly.`}
          control={
            <div className="text-xs text-muted-foreground text-right max-w-[320px] space-y-1">
              {(status?.providerStatuses?.length ?? 0) === 0 ? (
                <div>No provider profiles detected</div>
              ) : (
                status!.providerStatuses.map((p) => (
                  <div key={`${p.provider}-${p.profileName}`} className="break-all">
                    {p.provider}:{p.profileName} · {p.state}
                    {p.message ? (
                      <span className="text-muted-foreground"> ({p.message})</span>
                    ) : null}
                  </div>
                ))
              )}
            </div>
          }
        />
        {message ? (
          <div className="px-4 pb-2 text-xs text-muted-foreground break-words">{message}</div>
        ) : null}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
