import {
  DEFAULT_PERSISTENT_MODE_CONFIG,
  type EnvironmentId,
  type PersistentModeControlAction,
  type PersistentModeCustomDuration,
  type PersistentModePreset,
  type PersistentModeSession,
  type ThreadId,
  WS_METHODS,
  isPersistentActiveClockStatus,
} from "@t3tools/contracts";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const LOCAL_PREF_KEY = "t3code.persistentMode.defaults.v1";

const persistentModeGetCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:persistent-mode:get",
  tag: WS_METHODS.persistentModeGet,
});

const persistentModeConfigureCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:persistent-mode:configure",
  tag: WS_METHODS.persistentModeConfigure,
});

const persistentModeUpdateLimitCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:persistent-mode:update-limit",
  tag: WS_METHODS.persistentModeUpdateLimit,
});

const persistentModeControlCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:persistent-mode:control",
  tag: WS_METHODS.persistentModeControl,
});

export interface PersistentModeDefaults {
  preset: PersistentModePreset;
  customDuration: PersistentModeCustomDuration | null;
  verifyBeforeComplete: boolean;
  autoCompact: boolean;
}

export function loadPersistentModeDefaults(): PersistentModeDefaults {
  try {
    const raw = window.localStorage.getItem(LOCAL_PREF_KEY);
    if (!raw) {
      return {
        preset: DEFAULT_PERSISTENT_MODE_CONFIG.preset,
        customDuration: DEFAULT_PERSISTENT_MODE_CONFIG.customDuration,
        verifyBeforeComplete: DEFAULT_PERSISTENT_MODE_CONFIG.verifyBeforeComplete,
        autoCompact: DEFAULT_PERSISTENT_MODE_CONFIG.autoCompact,
      };
    }
    const parsed = JSON.parse(raw) as Partial<PersistentModeDefaults>;
    return {
      preset: parsed.preset ?? DEFAULT_PERSISTENT_MODE_CONFIG.preset,
      customDuration: parsed.customDuration ?? null,
      verifyBeforeComplete:
        parsed.verifyBeforeComplete ?? DEFAULT_PERSISTENT_MODE_CONFIG.verifyBeforeComplete,
      autoCompact: parsed.autoCompact ?? DEFAULT_PERSISTENT_MODE_CONFIG.autoCompact,
    };
  } catch {
    return {
      preset: DEFAULT_PERSISTENT_MODE_CONFIG.preset,
      customDuration: DEFAULT_PERSISTENT_MODE_CONFIG.customDuration,
      verifyBeforeComplete: DEFAULT_PERSISTENT_MODE_CONFIG.verifyBeforeComplete,
      autoCompact: DEFAULT_PERSISTENT_MODE_CONFIG.autoCompact,
    };
  }
}

export function savePersistentModeDefaults(defaults: PersistentModeDefaults): void {
  try {
    window.localStorage.setItem(LOCAL_PREF_KEY, JSON.stringify(defaults));
  } catch {
    // Ignore storage quota/privacy failures.
  }
}

export function usePersistentMode(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}) {
  const { environmentId, threadId } = input;
  const gt = useGT();
  const [connected, setConnected] = useState(false);
  const [session, setSession] = useState<PersistentModeSession | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [defaults, setDefaults] = useState<PersistentModeDefaults>(() =>
    loadPersistentModeDefaults(),
  );
  const mountedRef = useRef(true);
  const mutation = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- track the lifetime of outstanding RPC commands.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- poll the backend execution state while this thread is mounted.
  useEffect(() => {
    if (!threadId) {
      return;
    }

    let cancelled = false;

    const fetchCurrent = () => {
      const version = mutation.current;
      if (version % 2 !== 0) return;
      void runAtomCommand(appAtomRegistry, persistentModeGetCommand, {
        environmentId,
        input: { threadId },
      })
        .then((result) => {
          if (cancelled || mutation.current !== version) return;
          setConnected(result._tag === "Success");
          if (result._tag === "Success") {
            setSession(result.value);
            setNowMs(Date.now());
          }
        })
        .catch(() => {
          if (!cancelled && mutation.current === version) setConnected(false);
        });
    };

    fetchCurrent();
    const pollId = window.setInterval(() => {
      fetchCurrent();
    }, 3_000);

    return () => {
      cancelled = true;
      window.clearInterval(pollId);
    };
  }, [environmentId, threadId]);

  // Live 1-second timer tick ONLY when active execution clock is running.
  const clockActive =
    connected && session?.activeStartedAt != null && isPersistentActiveClockStatus(session.status);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to the clock while the backend reports active execution.
  useEffect(() => {
    if (!clockActive) return;
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [clockActive]);

  const configure = async (params: {
    readonly enabled: boolean;
    readonly preset: PersistentModePreset;
    readonly customDuration?: PersistentModeCustomDuration | null;
    readonly objective?: string;
    readonly acceptanceCriteria?: ReadonlyArray<string>;
    readonly verifyBeforeComplete?: boolean;
    readonly autoCompact?: boolean;
  }) => {
    const nextDefaults: PersistentModeDefaults = {
      preset: params.preset,
      customDuration: params.preset === "custom" ? (params.customDuration ?? null) : null,
      verifyBeforeComplete: params.verifyBeforeComplete ?? defaults.verifyBeforeComplete,
      autoCompact: params.autoCompact ?? defaults.autoCompact,
    };
    setDefaults(nextDefaults);
    savePersistentModeDefaults(nextDefaults);

    if (!threadId || mutation.current % 2 !== 0) return null;
    mutation.current++;
    setPending(true);
    setError(null);
    try {
      const result = await runAtomCommand(appAtomRegistry, persistentModeConfigureCommand, {
        environmentId,
        input: {
          threadId,
          enabled: params.enabled,
          preset: params.preset,
          ...(params.customDuration !== undefined ? { customDuration: params.customDuration } : {}),
          ...(params.objective !== undefined ? { objective: params.objective } : {}),
          ...(params.acceptanceCriteria !== undefined
            ? { acceptanceCriteria: [...params.acceptanceCriteria] }
            : {}),
          ...(params.verifyBeforeComplete !== undefined
            ? { verifyBeforeComplete: params.verifyBeforeComplete }
            : {}),
          ...(params.autoCompact !== undefined ? { autoCompact: params.autoCompact } : {}),
        },
      });
      if (mountedRef.current && result._tag === "Success") {
        setSession(result.value);
        setConnected(true);
        setNowMs(Date.now());
        return result.value;
      }
      if (mountedRef.current) setError(gt`Persistent mode request failed.`);
      return null;
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : gt`Persistent mode request failed.`);
      }
      return null;
    } finally {
      mutation.current++;
      if (mountedRef.current) {
        setPending(false);
      }
    }
  };

  const updateLimit = async (
    preset: PersistentModePreset,
    customDuration?: PersistentModeCustomDuration | null,
  ) => {
    const nextDefaults: PersistentModeDefaults = {
      ...defaults,
      preset,
      customDuration: preset === "custom" ? (customDuration ?? null) : null,
    };
    setDefaults(nextDefaults);
    savePersistentModeDefaults(nextDefaults);

    if (!threadId || mutation.current % 2 !== 0) return null;
    mutation.current++;
    setPending(true);
    setError(null);
    try {
      const result = await runAtomCommand(appAtomRegistry, persistentModeUpdateLimitCommand, {
        environmentId,
        input: {
          threadId,
          preset,
          ...(customDuration !== undefined ? { customDuration } : {}),
        },
      });
      if (mountedRef.current && result._tag === "Success") {
        setSession(result.value);
        setConnected(true);
        setNowMs(Date.now());
        return result.value;
      }
      if (mountedRef.current) setError(gt`Persistent mode request failed.`);
      return null;
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : gt`Failed to update runtime limit.`);
      }
      return null;
    } finally {
      mutation.current++;
      if (mountedRef.current) {
        setPending(false);
      }
    }
  };

  const control = async (
    action: PersistentModeControlAction,
    instruction?: string,
    objective?: string,
  ) => {
    if (!threadId || mutation.current % 2 !== 0) return null;
    mutation.current++;
    setPending(true);
    setError(null);
    try {
      const result = await runAtomCommand(appAtomRegistry, persistentModeControlCommand, {
        environmentId,
        input: {
          threadId,
          action,
          ...(objective !== undefined ? { objective } : {}),
          ...(instruction !== undefined ? { instruction } : {}),
        },
      });
      if (mountedRef.current && result._tag === "Success") {
        setSession(result.value);
        setConnected(true);
        setNowMs(Date.now());
        return result.value;
      }
      if (mountedRef.current) setError(gt`Persistent mode request failed.`);
      return null;
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : gt`Persistent mode request failed.`);
      }
      return null;
    } finally {
      mutation.current++;
      if (mountedRef.current) {
        setPending(false);
      }
    }
  };

  return {
    session,
    connected,
    nowMs,
    pending,
    error,
    defaults,
    configure,
    updateLimit,
    control,
  };
}
