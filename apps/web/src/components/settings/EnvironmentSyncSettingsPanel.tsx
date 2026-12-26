import { useCallback, useEffect, useMemo, useState } from "react";
import { useGT } from "gt-react";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { serverEnvironment } from "../../state/server";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useEnvironments } from "../../state/environments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import type { EnvironmentId, EnvironmentSyncStatus } from "@t3tools/contracts";

export function EnvironmentSyncSettingsPanel() {
  const gt = useGT();
  const { target } = useSettingsScope();
  const envId = target?.environmentId as EnvironmentId | undefined;
  const { environments } = useEnvironments();
  const getStatus = useAtomQueryRunner(serverEnvironment.environmentSyncGetStatus, {
    reportFailure: false,
  });
  const setRole = useAtomCommand(serverEnvironment.environmentSyncSetRole, {
    reportFailure: false,
  });
  const getManifest = useAtomQueryRunner(serverEnvironment.environmentSyncGetManifest, {
    reportFailure: false,
  });
  const applyManifest = useAtomCommand(serverEnvironment.environmentSyncApplyManifest, {
    reportFailure: false,
  });
  const setAutoSync = useAtomCommand(serverEnvironment.environmentSyncSetAutoSync, {
    reportFailure: false,
  });
  const [status, setStatus] = useState<EnvironmentSyncStatus | null>(null);
  const [allStatuses, setAllStatuses] = useState<Record<string, EnvironmentSyncStatus | null>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>("");

  // Stable inputs keep the status refresh effect from refetching on every render.
  // oxlint-disable-next-line t3code/no-manual-memo -- connected environment identity is an effect dependency.
  const connectedEnvs = useMemo(
    () =>
      environments.filter((e) => {
        const p = appAtomRegistry.get(environmentPresentations.presentationAtom(e.environmentId));
        return p?.connection.phase === "connected" && p.serverConfig !== null;
      }),
    [environments],
  );

  // oxlint-disable-next-line t3code/no-manual-memo -- stable callback prevents status refresh loops.
  const refresh = useCallback(async () => {
    if (!envId) return;
    const r = await getStatus({ environmentId: envId, input: {} });
    if (r._tag === "Success") setStatus(r.value);
    const entries = await Promise.all(
      connectedEnvs.map(async (e) => {
        const sr = await getStatus({ environmentId: e.environmentId, input: {} });
        return [e.environmentId, sr._tag === "Success" ? sr.value : null] as const;
      }),
    );
    setAllStatuses(Object.fromEntries(entries));
  }, [envId, connectedEnvs, getStatus]);

  // Load the remote sync status snapshot for the selected environment when the panel becomes active.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- settings are fetched from the environment RPC on mount.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the async RPC result populates this panel's view.
    void refresh();
  }, [refresh]);

  async function makePrimary() {
    if (!envId) return;
    setBusy(true);
    setMessage("");
    const r = await setRole({ environmentId: envId, input: { role: "primary" } });
    if (r._tag === "Success") setStatus(r.value);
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
    });
    if (r._tag === "Success") setStatus(r.value);
    setBusy(false);
    void refresh();
  }

  async function syncNowToRemotes() {
    if (!envId) return;
    setBusy(true);
    setMessage("");
    try {
      const m = await getManifest({ environmentId: envId, input: {} });
      if (m._tag !== "Success") {
        setMessage(gt`Could not read manifest from this environment.`);
        return;
      }
      const manifest = m.value;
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
        const a = await applyManifest({ environmentId: envId, input: { manifest } });
        const result = a._tag === "Success" ? a.value : null;
        setMessage(
          result?.message ??
            (result?.applied ? gt`Sync applied locally.` : gt`No remote targets found.`),
        );
      } else {
        const results: string[] = [];
        for (const remote of remotes) {
          const a = await applyManifest({
            environmentId: remote.environmentId,
            input: { manifest },
          });
          const result = a._tag === "Success" ? a.value : null;
          const ok = result?.applied ?? false;
          results.push(`${remote.label}: ${ok ? gt`Synced` : (result?.message ?? gt`Failed`)}`);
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
      const m = await getManifest({ environmentId: sourceEnvId, input: {} });
      if (m._tag !== "Success") {
        setMessage(gt`Could not read manifest for restore.`);
        return;
      }
      const a = await applyManifest({
        environmentId: envId,
        input: { manifest: m.value },
      });
      const result = a._tag === "Success" ? a.value : null;
      setMessage(
        result?.message ?? (result?.applied ? gt`Drift restored.` : gt`Restore not applied.`),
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
    });
    if (r._tag === "Success") setStatus(r.value);
    setBusy(false);
  }

  return (
    <SettingsPageContainer>
      <SettingsSection id="environment-sync" title={gt`Environment sync`}>
        <SettingsRow
          id="environment-sync-role"
          title={gt`This environment`}
          description={gt`Primary is authoritative. Remotes receive and restore portable configuration over authenticated environment connections.`}
          control={
            <div className="text-xs text-muted-foreground">{status?.role ?? gt`Unknown`}</div>
          }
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
              {status?.driftState ?? gt`Unknown`} {gt`· rev ${status?.revision ?? 0}`}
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
                <div>{gt`None`}</div>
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
                <div>{gt`No provider profiles detected`}</div>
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
