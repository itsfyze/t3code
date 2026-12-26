import {
  CommandId,
  DEFAULT_PERSISTENT_MODE_CONFIG,
  IsoDateTime,
  MessageId,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type RunId,
  type ProviderInstanceId,
  PersistentModeError,
  isPersistentActiveClockStatus,
  isPersistentTerminalStatus,
  resolvePersistentMaxRuntimeMs,
  type OrchestrationV2DomainEvent,
  type PersistentModeCheckpoint,
  type PersistentModeConfigureInput,
  type PersistentModeControlInput,
  type PersistentModeSession,
  type PersistentModeUpdateLimitInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { forkParked } from "../../serverActivation.ts";

import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as PersistentModeStore from "./PersistentModeStore.ts";
import {
  appendUserInstruction,
  assessPersistentModeCompatibility,
  buildPersistentContinuationPrompt,
  buildPersistentVerificationPrompt,
  compactPersistentContext,
  decidePersistentTurnAction,
  mapPersistentStatusToLifecyclePhase,
  buildPersistentPlanAnchorMarkdown,
  hasMeaningfulPersistentProgress,
  isStalePersistentCallback,
  computeOutputFingerprint,
  buildProgressEvidenceFingerprint,
  computeContinuationFingerprint,
  computeRetryBackoffMs,
  detectStagnation,
  evaluatePersistentTurnOutcome,
  isRateLimitErrorMessage,
  isRuntimeLimitReached,
  isTransientProviderErrorMessage,
  pauseActiveClock,
  remainingRuntimeMs,
  resolvePersistentEngine,
  shouldRecoverSessionAsPaused,
} from "./persistentModePolicy.ts";

function collectGitEvidence(cwd: string | null | undefined): {
  head: string | null;
  staged: string | null;
  unstaged: string | null;
  untrackedCount: number | null;
} | null {
  const B = (globalThis as any).Bun;
  if (!cwd || !B?.spawnSync) return null;
  try {
    const run = (args: string[]) => {
      const proc = B.spawnSync(["git", ...args], {
        cwd,
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
      });
      if (proc.exitCode !== 0) return "";
      return new TextDecoder().decode(proc.stdout).trim();
    };
    const head = run(["rev-parse", "HEAD"]) || null;
    const staged = run(["diff", "--staged", "--no-ext-diff", "--shortstat"]) || "";
    const unstaged = run(["diff", "--no-ext-diff", "--shortstat"]) || "";
    const untracked = run(["ls-files", "--others", "--exclude-standard"]);
    const untrackedCount = untracked ? untracked.split(/\r?\n/).filter(Boolean).length : 0;
    return { head, staged, unstaged, untrackedCount };
  } catch {
    return null;
  }
}
export class PersistentModeService extends Context.Service<
  PersistentModeService,
  {
    readonly get: (threadId: ThreadId) => Effect.Effect<PersistentModeSession | null>;
    readonly listActive: () => Effect.Effect<ReadonlyArray<PersistentModeSession>>;
    readonly configure: (
      input: PersistentModeConfigureInput,
    ) => Effect.Effect<PersistentModeSession, PersistentModeError>;
    readonly updateLimit: (
      input: PersistentModeUpdateLimitInput,
    ) => Effect.Effect<PersistentModeSession, PersistentModeError>;
    readonly control: (
      input: PersistentModeControlInput,
    ) => Effect.Effect<PersistentModeSession, PersistentModeError>;
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<PersistentModeSession>;
    readonly handleEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly recoverOnStartup: () => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/persistentMode/PersistentModeService") {}

function isoNow(ms: number): IsoDateTime {
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));
}

function makeDefaultSession(threadId: ThreadId, nowMs: number): PersistentModeSession {
  const now = isoNow(nowMs);
  return {
    threadId,
    status: "idle",
    config: { ...DEFAULT_PERSISTENT_MODE_CONFIG },
    objective: "",
    acceptanceCriteria: [],
    plan: [],
    activeElapsedMs: 0,
    activeStartedAt: null,
    wallClockStartedAt: null,
    pausedAt: null,
    iteration: 0,
    verified: false,
    consecutiveFailures: 0,
    stagnationCount: 0,
    lastOutputHash: null,
    lastRunId: null,
    lastError: null,
    rateLimitResetAt: null,
    compactionSummary: null,
    userInstructions: [],
    checkpoints: [],
    providerCompatibility: null,
    updatedAt: now,
    completedAt: null,
    endReason: null,
    persistenceSessionId: `ps-${threadId}-${nowMs}`,
    generation: 0,
    goalRevision: 0,
    originalObjective: "",
    lastProgressAt: null,
    lastVerificationResult: null,
    continuationFingerprint: null,
    recoveryAttempts: 0,
    taskBlockers: [],
    lifecyclePhase: "DISABLED",
  };
}

function makeCheckpoint(
  session: PersistentModeSession,
  nowMs: number,
  summary: string,
  options?: { readonly verificationSummary?: string | null; readonly compactionApplied?: boolean },
): PersistentModeCheckpoint {
  const completedCount = session.plan.filter((item) => item.status === "completed").length;
  const remainingCount = session.plan.length - completedCount;
  return {
    iteration: session.iteration,
    at: isoNow(nowMs),
    summary,
    completedCount,
    remainingCount,
    activeElapsedMs: session.activeElapsedMs,
    ...(options?.verificationSummary ? { verificationSummary: options.verificationSummary } : {}),
    ...(options?.compactionApplied ? { compactionApplied: true } : {}),
  };
}

export const make = Effect.gen(function* () {
  const store = yield* PersistentModeStore.PersistentModeStore;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;

  const updates = yield* PubSub.unbounded<PersistentModeSession>();
  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const watchdogs = yield* FiberMap.make<ThreadId>();
  const retryTimers = yield* FiberMap.make<ThreadId>();

  const publish = Effect.fn("PersistentModeService.publish")(function* (
    session: PersistentModeSession,
  ) {
    const withPhase: PersistentModeSession = {
      ...session,
      lifecyclePhase: mapPersistentStatusToLifecyclePhase(session.status),
    };
    const anchored: PersistentModeSession = {
      ...withPhase,
      planAnchorMarkdown: buildPersistentPlanAnchorMarkdown(withPhase),
    };
    yield* store.upsert(anchored);
    yield* store.upsertStats(anchored);
    yield* PubSub.publish(updates, anchored);
    return anchored;
  });

  const readThreadModel = (threadId: ThreadId) =>
    projections.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.map((records) => records.thread.modelSelection ?? undefined),
      Effect.catch(() => Effect.undefined),
    );

  const readCompatibility = (instanceId: ProviderInstanceId) =>
    adapters.get(instanceId).pipe(
      Effect.flatMap((adapter) =>
        adapter
          .getCapabilities()
          .pipe(
            Effect.map((capabilities) =>
              assessPersistentModeCompatibility(adapter.driver, capabilities),
            ),
          ),
      ),
      Effect.orElseSucceed(() => ({
        driver: instanceId,
        level: "unsupported" as const,
        supportsContinuation: false,
        supportsApprovals: false,
        supportsSubagents: false,
        supportsCompaction: false,
        supportsNativeGoal: false,
        notes: "The provider adapter is currently unavailable.",
      })),
    );

  const readLatestAssistantTextAndObjective = (
    threadId: ThreadId,
    runId: RunId,
    userMessageId: MessageId,
  ): Effect.Effect<{ readonly assistantText: string; readonly firstUserText: string }> =>
    projections.getThreadRecords(threadId, ["messages", "turnItems"]).pipe(
      Effect.map((records) => {
        const firstUser =
          records.messages.find((m) => m.id === userMessageId && m.role === "user")?.text ?? "";
        const assistantMessages = records.messages
          .filter((m) => m.role === "assistant" && m.runId === runId)
          .map((m) => m.text);
        if (assistantMessages.length > 0) {
          return {
            assistantText: assistantMessages[assistantMessages.length - 1] ?? "",
            firstUserText: firstUser,
          };
        }
        const items = records.turnItems
          .filter((item) => item.runId === runId && item.type === "assistant_message")
          .map((item) => ("text" in item && typeof item.text === "string" ? item.text : ""));
        return {
          assistantText: items.join("\n").trim(),
          firstUserText: firstUser,
        };
      }),
      Effect.catchCause(() => Effect.succeed({ assistantText: "", firstUserText: "" })),
    );

  const readRunErrorMessage = (threadId: ThreadId, runId: string): Effect.Effect<string> =>
    projections.getThreadRecords(threadId, ["turnItems"]).pipe(
      Effect.map((records) => {
        const errItem = records.turnItems.findLast(
          (item) => item.runId === runId && item.type === "error",
        );
        if (errItem && "message" in errItem && typeof errItem.message === "string") {
          return errItem.message;
        }
        if (errItem && "text" in errItem && typeof errItem.text === "string") {
          return errItem.text;
        }
        return "Provider run failed.";
      }),
      Effect.catchCause(() => Effect.succeed("Provider run failed.")),
    );

  const interruptActiveRun = (threadId: ThreadId, reason: string): Effect.Effect<void> =>
    projections.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (records) {
          const current = yield* store.get(threadId);
          const owned = records.runs.filter(
            (run) =>
              (run.id === current?.lastRunId ||
                run.userMessageId.startsWith("message:persistent-continue:" + threadId + ":")) &&
              ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some(
                (status) => status === run.status,
              ),
          );
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          for (const active of owned)
            yield* engine
              .dispatch({
                type: active.status === "queued" ? "queued-run.cancel" : "run.interrupt",
                commandId: CommandId.make(
                  `server:persistent-interrupt:${threadId}:${active.id}:${now}`,
                ),
                threadId,
                runId: active.id,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("persistent-mode.interrupt-failed", {
                    threadId,
                    reason,
                    cause,
                  }),
                ),
              );
        }),
      ),
      Effect.ignoreCause,
    );

  const dispatchPrompt = Effect.fn("PersistentModeService.dispatchPrompt")(function* (
    threadId: ThreadId,
    text: string,
    key: string,
    reason: string,
    expectedGeneration?: number,
  ) {
    const current = yield* store.get(threadId);
    if (!current) return;
    if (!current.config.enabled) return;
    if (expectedGeneration !== undefined && (current.generation ?? 0) !== expectedGeneration)
      return;
    if (isPersistentTerminalStatus(current.status) || current.status === "paused") return;
    // V3: native-goal engine reuses provider /goal execution. Never run V2 continuation loop.
    if (current.resolvedEngine === "native-goal" && !text.trimStart().startsWith("/goal")) {
      return;
    }
    // Fallback safety: if provider cannot continue, pause instead of dispatching stale context.
    if (
      current.resolvedEngine !== "native-goal" &&
      current.providerCompatibility &&
      current.providerCompatibility.supportsContinuation === false
    ) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      yield* clearTimers(threadId);
      yield* publish({
        ...current,
        ...pauseActiveClock(current, nowMs),
        status: "paused",
        pausedAt: isoNow(nowMs),
        lastRunId: null,
        updatedAt: isoNow(nowMs),
        lastError: current.providerCompatibility.notes,
        transitionReason: "provider_incompatible_paused",
      });
      return;
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const meta = `<!-- persistence:origin=persistence session=${current.persistenceSessionId ?? "unknown"} iteration=${current.iteration} generation=${current.generation ?? 0} goalRevision=${current.goalRevision ?? 0} reason=${reason.replace(/[^a-zA-Z0-9_.:-]/g, "_")} ts=${nowMs} -->`;
    const taggedText = `${meta}\n${text}`;

    // Prefer native active steering when a run is already active and provider supports it.
    // Otherwise fall back to guarded queue-after-active dispatch (engine applies capability policy).
    let dispatchMode:
      | { type: "queue_after_active" }
      | { type: "steer_active"; targetRunId: RunId } = {
      type: "queue_after_active",
    };
    if (current.lastRunId && current.modelSelection) {
      const activeRun = yield* projections.getThreadRecords(threadId, ["runs"]).pipe(
        Effect.map((records) =>
          records.runs.find((run) => run.id === current.lastRunId && run.status === "running"),
        ),
        Effect.catch(() => Effect.undefined),
      );
      if (activeRun) {
        const caps = yield* adapters.get(current.modelSelection.instanceId).pipe(
          Effect.flatMap((adapter) => adapter.getCapabilities()),
          Effect.catch(() => Effect.undefined),
        );
        if (caps?.turns.supportsActiveSteering) {
          dispatchMode = { type: "steer_active", targetRunId: current.lastRunId };
        }
      }
    }

    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("server:persistent-continue:" + threadId + ":" + key),
        threadId,
        messageId: MessageId.make("message:persistent-continue:" + threadId + ":" + key),
        text: taggedText,
        attachments: [],
        ...(current.modelSelection ? { modelSelection: current.modelSelection } : {}),
        dispatchMode,
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            yield* clearTimers(threadId);
            yield* publish({
              ...current,
              ...pauseActiveClock(current, nowMs),
              status: "paused",
              lastRunId: null,
              pausedAt: isoNow(nowMs),
              updatedAt: isoNow(nowMs),
              lastError: error.message,
              transitionReason: "dispatch_failed_paused",
            });
          }),
        ),
      );
  });

  const clearTimers = (threadId: ThreadId): Effect.Effect<void> =>
    Effect.all([FiberMap.remove(watchdogs, threadId), FiberMap.remove(retryTimers, threadId)], {
      discard: true,
    });

  const enforceRuntimeLimit = (threadId: ThreadId): Effect.Effect<void> =>
    threadLocks.withLock(
      threadId,
      Effect.gen(function* () {
        const current = yield* store.get(threadId);
        if (!current || !current.config.enabled || isPersistentTerminalStatus(current.status)) {
          return;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (!isRuntimeLimitReached(current, nowMs)) return;
        const frozen = pauseActiveClock(current, nowMs);
        const now = isoNow(nowMs);
        const next: PersistentModeSession = {
          ...current,
          status: "runtime_limit_reached",
          activeElapsedMs: frozen.activeElapsedMs,
          activeStartedAt: null,
          pausedAt: null,
          updatedAt: now,
          completedAt: now,
          endReason: "Maximum active runtime limit reached.",
          transitionReason: "runtime_limit_reached",
          checkpoints: [
            ...current.checkpoints.slice(-63),
            makeCheckpoint(
              { ...current, activeElapsedMs: frozen.activeElapsedMs },
              nowMs,
              "Stopped automatically because the maximum active runtime limit was reached.",
            ),
          ],
        };
        yield* FiberMap.remove(retryTimers, threadId);
        yield* publish(next);
        yield* interruptActiveRun(threadId, "runtime_limit_reached");
      }),
    );

  const scheduleWatchdog = Effect.fn("PersistentModeService.scheduleWatchdog")(function* (
    session: PersistentModeSession,
    nowMs: number,
  ) {
    if (
      !session.config.enabled ||
      !isPersistentActiveClockStatus(session.status) ||
      session.config.maxRuntimeMs === null
    ) {
      yield* FiberMap.remove(watchdogs, session.threadId);
      return;
    }
    const remaining = remainingRuntimeMs(session, nowMs);
    if (remaining === null) {
      yield* FiberMap.remove(watchdogs, session.threadId);
      return;
    }
    const delayMs = Math.max(0, remaining);
    yield* FiberMap.run(
      watchdogs,
      session.threadId,
      Effect.sleep(Duration.millis(delayMs)).pipe(
        Effect.andThen(enforceRuntimeLimit(session.threadId)),
      ),
      { onlyIfMissing: false },
    ).pipe(Effect.asVoid);
  });

  const scheduleRetry = (
    threadId: ThreadId,
    delayMs: number,
    expectedIteration: number,
    expectedGeneration: number,
  ): Effect.Effect<void> =>
    FiberMap.run(
      retryTimers,
      threadId,
      Effect.sleep(Duration.millis(Math.max(1_000, delayMs))).pipe(
        Effect.andThen(
          threadLocks.withLock(
            threadId,
            Effect.gen(function* () {
              const current = yield* store.get(threadId);
              if (
                !current ||
                isStalePersistentCallback({
                  sessionEnabled: current.config.enabled,
                  sessionGeneration: current.generation ?? 0,
                  expectedGeneration,
                  sessionStatus: current.status,
                  expectedIteration,
                  sessionIteration: current.iteration,
                })
              ) {
                return;
              }
              const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
              const recoveryAttempts = (current.recoveryAttempts ?? 0) + 1;
              if (recoveryAttempts > current.config.maxConsecutiveFailures) {
                yield* clearTimers(threadId);
                yield* publish({
                  ...current,
                  ...pauseActiveClock(current, nowMs),
                  status: "paused",
                  lastRunId: null,
                  pausedAt: isoNow(nowMs),
                  updatedAt: isoNow(nowMs),
                  recoveryAttempts,
                  lastError: "Paused: recovery attempts exhausted after repeated failures.",
                  transitionReason: "recovery_budget_exhausted",
                });
                return;
              }
              const next: PersistentModeSession = {
                ...current,
                status: "continuing",
                activeStartedAt: isoNow(nowMs),
                rateLimitResetAt: null,
                updatedAt: isoNow(nowMs),
                recoveryAttempts,
                transitionReason: "retry_scheduled_dispatch",
              };
              yield* publish(next);
              yield* scheduleWatchdog(next, nowMs);
              yield* dispatchPrompt(
                threadId,
                buildPersistentContinuationPrompt(next),
                `retry-${next.iteration}-${nowMs}`,
                `Retrying persistent iteration ${next.iteration + 1}`,
                next.generation ?? 0,
              );
            }),
          ),
        ),
      ),
      { onlyIfMissing: false },
    ).pipe(Effect.asVoid);

  const get: PersistentModeService["Service"]["get"] = (threadId) => store.get(threadId);
  const listActive: PersistentModeService["Service"]["listActive"] = () => store.listActive();

  const configure: PersistentModeService["Service"]["configure"] = (input) =>
    threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const existing = yield* store.get(input.threadId);
        const base = existing ?? makeDefaultSession(input.threadId, nowMs);
        const customDuration =
          input.preset === "custom"
            ? (input.customDuration ??
              base.config.customDuration ?? { days: 0, hours: 1, minutes: 0 })
            : null;
        const maxRuntimeMs = resolvePersistentMaxRuntimeMs(input.preset, customDuration);
        if (input.preset === "custom" && maxRuntimeMs === null)
          return yield* new PersistentModeError({
            threadId: input.threadId,
            message: "A custom runtime must be at least one minute.",
          });
        const nextConfig = {
          ...base.config,
          enabled: input.enabled,
          preset: input.preset,
          customDuration,
          maxRuntimeMs,
          verifyBeforeComplete: input.verifyBeforeComplete ?? base.config.verifyBeforeComplete,
          autoCompact: input.autoCompact ?? base.config.autoCompact,
          verifyCommand:
            input.verifyCommand !== undefined ? input.verifyCommand : base.config.verifyCommand,
        };
        const reset = !input.enabled || !base.config.enabled;
        const state = reset ? makeDefaultSession(input.threadId, nowMs) : base;
        const goalChanged = input.objective !== undefined && input.objective !== state.objective;
        const next: PersistentModeSession = {
          ...state,
          config: nextConfig,
          generation:
            (base.generation ?? 0) +
            ((input.enabled === base.config.enabled ? 0 : 1) + (goalChanged ? 1 : 0)),
          goalRevision: goalChanged ? (state.goalRevision ?? 0) + 1 : (state.goalRevision ?? 0),
          originalObjective: state.originalObjective || input.objective || state.objective || "",
          objective: input.objective !== undefined ? input.objective : state.objective,
          acceptanceCriteria:
            input.acceptanceCriteria !== undefined
              ? input.acceptanceCriteria
              : state.acceptanceCriteria,
          continuationFingerprint: goalChanged ? null : (state.continuationFingerprint ?? null),
          lastOutputHash: goalChanged ? null : state.lastOutputHash,
          stagnationCount: goalChanged ? 0 : state.stagnationCount,
          plan: goalChanged ? [] : state.plan,
          planAnchorMarkdown: goalChanged ? "" : (state.planAnchorMarkdown ?? ""),
          transitionReason: !input.enabled
            ? "disabled_by_user"
            : goalChanged
              ? "goal_revised"
              : base.config.enabled
                ? "config_updated"
                : "enabled",
          updatedAt: isoNow(nowMs),
          ...(input.enabled
            ? {}
            : {
                status: isPersistentTerminalStatus(state.status) ? state.status : "paused",
                activeStartedAt: null,
                pausedAt: isoNow(nowMs),
                endReason: "Persistent Mode disabled by user.",
                lastRunId: null,
                continuationFingerprint: null,
              }),
        };
        if (!input.enabled) {
          yield* clearTimers(input.threadId);
          if (
            base.config.enabled &&
            base.status !== "idle" &&
            !isPersistentTerminalStatus(base.status)
          ) {
            yield* interruptActiveRun(input.threadId, "disabled_by_user");
          }
        } else {
          if (goalChanged) {
            yield* clearTimers(input.threadId);
            yield* interruptActiveRun(input.threadId, "goal_revised");
          }
          yield* scheduleWatchdog(next, nowMs);
        }
        return yield* publish(next);
      }),
    );

  const updateLimit: PersistentModeService["Service"]["updateLimit"] = (input) =>
    threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const existing =
          (yield* store.get(input.threadId)) ?? makeDefaultSession(input.threadId, nowMs);
        const customDuration =
          input.preset === "custom"
            ? (input.customDuration ??
              existing.config.customDuration ?? { days: 0, hours: 1, minutes: 0 })
            : null;
        const maxRuntimeMs = resolvePersistentMaxRuntimeMs(input.preset, customDuration);
        if (input.preset === "custom" && maxRuntimeMs === null)
          return yield* new PersistentModeError({
            threadId: input.threadId,
            message: "A custom runtime must be at least one minute.",
          });
        const next: PersistentModeSession = {
          ...existing,
          config: {
            ...existing.config,
            preset: input.preset,
            customDuration,
            maxRuntimeMs,
          },
          updatedAt: isoNow(nowMs),
        };
        // Live update without restarting session or losing progress!
        if (isPersistentActiveClockStatus(next.status)) {
          if (isRuntimeLimitReached(next, nowMs)) {
            const frozen = pauseActiveClock(next, nowMs);
            const capped: PersistentModeSession = {
              ...next,
              status: "runtime_limit_reached",
              activeElapsedMs: frozen.activeElapsedMs,
              activeStartedAt: null,
              completedAt: isoNow(nowMs),
              endReason: "Runtime limit was shortened below the current active elapsed time.",
            };
            yield* clearTimers(input.threadId);
            yield* interruptActiveRun(input.threadId, "runtime_limit_shortened");
            return yield* publish(capped);
          }
          yield* scheduleWatchdog(next, nowMs);
        }
        return yield* publish(next);
      }),
    );

  const control: PersistentModeService["Service"]["control"] = (input) =>
    threadLocks.withLock(
      input.threadId,
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const now = isoNow(nowMs);
        const existing =
          (yield* store.get(input.threadId)) ?? makeDefaultSession(input.threadId, nowMs);

        switch (input.action) {
          case "add_instruction": {
            const instruction = input.instruction?.trim() ?? "";
            if (!instruction) {
              return yield* new PersistentModeError({
                threadId: input.threadId,
                message: "Instruction cannot be empty.",
              });
            }
            const next: PersistentModeSession = {
              ...existing,
              userInstructions: appendUserInstruction(existing.userInstructions, instruction),
              updatedAt: now,
            };
            return yield* publish(next);
          }
          case "pause": {
            if (isPersistentTerminalStatus(existing.status)) return existing;
            const frozen = pauseActiveClock(existing, nowMs);
            yield* clearTimers(input.threadId);
            const next: PersistentModeSession = {
              ...existing,
              status: "paused",
              generation: (existing.generation ?? 0) + 1,
              activeElapsedMs: frozen.activeElapsedMs,
              activeStartedAt: null,
              pausedAt: now,
              updatedAt: now,
              transitionReason: "paused_by_user",
              checkpoints: [
                ...existing.checkpoints.slice(-63),
                makeCheckpoint(
                  { ...existing, activeElapsedMs: frozen.activeElapsedMs },
                  nowMs,
                  "Paused by user. Active runtime clock frozen.",
                ),
              ],
            };
            yield* publish(next);
            yield* interruptActiveRun(input.threadId, "paused_by_user");
            return next;
          }
          case "resume": {
            if (
              existing.status !== "paused" ||
              !existing.config.enabled ||
              !existing.modelSelection
            ) {
              return yield* new PersistentModeError({
                threadId: input.threadId,
                message: `Cannot resume a session in status '${existing.status}'.`,
              });
            }
            const compatibility = yield* readCompatibility(existing.modelSelection.instanceId);
            const requestedEngine = input.engine ?? existing.config.engine ?? "automatic";
            const engineResolution = resolvePersistentEngine(requestedEngine, compatibility);
            const resolvedEngine = existing.resolvedEngine ?? engineResolution.resolved;
            if (resolvedEngine === "compatibility" && !compatibility.supportsContinuation)
              return yield* new PersistentModeError({
                threadId: input.threadId,
                message: compatibility.notes,
              });
            if (resolvedEngine === "native-goal" && !compatibility.supportsNativeGoal)
              return yield* new PersistentModeError({
                threadId: input.threadId,
                message: compatibility.notes,
              });
            const next: PersistentModeSession = {
              ...existing,
              providerCompatibility: compatibility,
              lastRunId: null,
              status: resolvedEngine === "native-goal" ? "running" : "continuing",
              config: { ...existing.config, enabled: true, engine: requestedEngine },
              activeStartedAt: now,
              wallClockStartedAt: existing.wallClockStartedAt ?? now,
              pausedAt: null,
              rateLimitResetAt: null,
              lastError: null,
              stagnationCount: 0,
              transitionReason:
                resolvedEngine === "native-goal" ? "resumed_native_goal" : "resumed_by_user",
              resolvedEngine,
              updatedAt: now,
            };
            yield* clearTimers(input.threadId);
            yield* publish(next);
            yield* scheduleWatchdog(next, nowMs);
            if (resolvedEngine === "native-goal") {
              yield* dispatchPrompt(
                input.threadId,
                "/goal resume",
                `native-goal-resume-${nowMs}`,
                "Resuming native goal execution",
                next.generation ?? 0,
              );
            } else {
              yield* dispatchPrompt(
                input.threadId,
                buildPersistentContinuationPrompt(next),
                `resume-${next.iteration}-${nowMs}`,
                `Resuming persistent mode iteration ${next.iteration + 1}`,
                next.generation ?? 0,
              );
            }
            return next;
          }
          case "start": {
            if (existing.status !== "idle" && !isPersistentTerminalStatus(existing.status))
              return existing;
            const objective = input.objective?.trim();
            if (!objective)
              return yield* new PersistentModeError({
                threadId: input.threadId,
                message: "Enter an objective to start Persistent Mode.",
              });
            const modelSelection = yield* readThreadModel(input.threadId);
            const compatibility = modelSelection
              ? yield* readCompatibility(modelSelection.instanceId)
              : null;
            const requestedEngine = input.engine ?? existing.config.engine ?? "automatic";
            const engineResolution = resolvePersistentEngine(requestedEngine, compatibility);
            const resolvedEngine = engineResolution.resolved;
            const canStartCompatibility = compatibility?.supportsContinuation === true;
            const canStartNativeGoal = compatibility?.supportsNativeGoal === true;
            if (!modelSelection) {
              return yield* new PersistentModeError({
                threadId: input.threadId,
                message: "Choose a provider and model before starting Persistent Mode.",
              });
            }
            if (resolvedEngine === "native-goal" && !canStartNativeGoal) {
              return yield* new PersistentModeError({
                threadId: input.threadId,
                message:
                  compatibility?.notes ??
                  "Native goal engine is unavailable for the selected provider.",
              });
            }
            if (resolvedEngine === "compatibility" && !canStartCompatibility) {
              return yield* new PersistentModeError({
                threadId: input.threadId,
                message:
                  compatibility?.notes ??
                  "Choose a provider and model before starting Persistent Mode.",
              });
            }
            const next: PersistentModeSession = {
              ...makeDefaultSession(input.threadId, nowMs),
              modelSelection,
              providerCompatibility: compatibility ?? null,
              status: "running",
              config: { ...existing.config, enabled: true, engine: requestedEngine },
              objective,
              acceptanceCriteria:
                input.acceptanceCriteria !== undefined
                  ? input.acceptanceCriteria
                  : existing.acceptanceCriteria,
              activeElapsedMs: isPersistentTerminalStatus(existing.status)
                ? 0
                : existing.activeElapsedMs,
              activeStartedAt: now,
              wallClockStartedAt: isPersistentTerminalStatus(existing.status)
                ? now
                : (existing.wallClockStartedAt ?? now),
              pausedAt: null,
              iteration: isPersistentTerminalStatus(existing.status) ? 0 : existing.iteration,
              verified: false,
              consecutiveFailures: 0,
              stagnationCount: 0,
              lastError: null,
              completedAt: null,
              endReason: null,
              transitionReason:
                resolvedEngine === "native-goal" ? "started_native_goal" : "started_by_user",
              resolvedEngine,
              updatedAt: now,
            };
            yield* clearTimers(input.threadId);
            yield* publish(next);
            yield* scheduleWatchdog(next, nowMs);

            if (resolvedEngine === "native-goal") {
              // V3 native-goal engine: reuse the provider/native /goal command path.
              // Do not start the V2 continuation loop (prevents competing loops).
              const nativeGoal: PersistentModeSession = {
                ...next,
                status: "running",
                updatedAt: now,
                transitionReason: "native_goal_dispatched",
              };
              yield* publish(nativeGoal);
              yield* dispatchPrompt(
                input.threadId,
                `/goal ${objective}`,
                `native-goal-start-${nowMs}`,
                `Starting native goal: ${objective.slice(0, 120)}`,
                nativeGoal.generation ?? 0,
              );
              return (yield* store.get(input.threadId)) ?? nativeGoal;
            }

            // Compatibility engine (V2): if no run is currently active, kick off an autonomous continuation.
            const threadRecords = yield* projections
              .getThreadRecords(input.threadId, ["runs"])
              .pipe(Effect.catchCause(() => Effect.succeed(null)));
            const hasActiveRun =
              threadRecords?.runs.some((run) =>
                ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some(
                  (status) => status === run.status,
                ),
              ) ?? false;
            if (!hasActiveRun) {
              const continuation: PersistentModeSession = {
                ...next,
                status: "continuing",
                updatedAt: now,
                transitionReason: "start_continuation_queued",
              };
              yield* publish(continuation);
              yield* dispatchPrompt(
                input.threadId,
                buildPersistentContinuationPrompt(continuation),
                `start-${continuation.iteration}-${nowMs}`,
                `Starting persistent mode iteration ${continuation.iteration + 1}`,
                continuation.generation ?? 0,
              );
              return (yield* store.get(input.threadId)) ?? continuation;
            }
            return next;
          }
          case "cancel": {
            const frozen = pauseActiveClock(existing, nowMs);
            yield* clearTimers(input.threadId);
            const next: PersistentModeSession = {
              ...existing,
              status: "cancelled",
              generation: (existing.generation ?? 0) + 1,
              activeElapsedMs: frozen.activeElapsedMs,
              activeStartedAt: null,
              pausedAt: null,
              completedAt: now,
              endReason: "Cancelled by user.",
              transitionReason: "cancelled_by_user",
              updatedAt: now,
              checkpoints: [
                ...existing.checkpoints.slice(-63),
                makeCheckpoint(
                  { ...existing, activeElapsedMs: frozen.activeElapsedMs },
                  nowMs,
                  "Persistent session cancelled by user.",
                ),
              ],
            };
            yield* publish(next);
            yield* interruptActiveRun(input.threadId, "cancelled_by_user");
            return next;
          }
        }
      }),
    );

  const subscribe: PersistentModeService["Service"]["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const initial = yield* store.get(threadId);
        const live = Stream.fromPubSub(updates).pipe(
          Stream.filter((session) => session.threadId === threadId),
        );
        return initial ? Stream.concat(Stream.make(initial), live) : live;
      }),
    );

  const recoverOnStartup: PersistentModeService["Service"]["recoverOnStartup"] = Effect.fn(
    "PersistentModeService.recoverOnStartup",
  )(
    function* () {
      const active = yield* store.listActive();
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const now = isoNow(nowMs);
      for (const session of active) {
        if (!shouldRecoverSessionAsPaused(session)) continue;
        yield* threadLocks.withLock(
          session.threadId,
          Effect.gen(function* () {
            // Do not charge offline/restart downtime against active working time.
            yield* clearTimers(session.threadId);
            const next: PersistentModeSession = {
              ...session,
              status: "paused",
              activeStartedAt: null,
              pausedAt: now,
              updatedAt: now,
              endReason: null,
              transitionReason: "recovered_after_restart",
              checkpoints: [
                ...session.checkpoints.slice(-63),
                makeCheckpoint(
                  session,
                  nowMs,
                  "Server restarted while active; paused safely awaiting resume without duplicating completed work.",
                ),
              ],
            };
            yield* publish(next);
          }),
        );
      }
    },
    Effect.catchCause((cause) => Effect.logWarning("persistent-mode.recover-failed", { cause })),
  );

  const handleEvent: PersistentModeService["Service"]["handleEvent"] = (event) => {
    if (
      event.type !== "run.created" &&
      event.type !== "run.updated" &&
      event.type !== "runtime-request.updated"
    ) {
      return Effect.void;
    }

    return threadLocks.withLock(
      event.threadId,
      Effect.gen(function* () {
        let session = yield* store.get(event.threadId);
        if (!session || !session.config.enabled) return;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const now = isoNow(nowMs);

        if (event.type === "runtime-request.updated") {
          if (
            isPersistentTerminalStatus(session.status) ||
            session.status === "paused" ||
            !session.lastRunId
          )
            return;
          if (event.payload.status === "pending" && event.payload.kind !== "dynamic_tool_call") {
            if (session.status !== "waiting_for_approval") {
              const frozen = pauseActiveClock(session, nowMs);
              yield* FiberMap.remove(watchdogs, event.threadId);
              yield* publish({
                ...session,
                status: "waiting_for_approval",
                activeElapsedMs: frozen.activeElapsedMs,
                activeStartedAt: null,
                pausedAt: now,
                updatedAt: now,
                transitionReason: "approval_pending",
              });
            }
          } else if (
            session.status === "waiting_for_approval" &&
            event.payload.status !== "pending"
          ) {
            const pending = yield* projections
              .getThreadRecords(event.threadId, ["runtimeRequests"], {
                runtimeRequestStatuses: ["pending"],
              })
              .pipe(Effect.option);
            if (
              pending._tag === "None" ||
              pending.value.runtimeRequests.some((request) => request.kind !== "dynamic_tool_call")
            )
              return;
            const next: PersistentModeSession = {
              ...session,
              status: "running",
              activeStartedAt: now,
              pausedAt: null,
              updatedAt: now,
              transitionReason: "approval_resolved",
            };
            yield* publish(next);
            yield* scheduleWatchdog(next, nowMs);
          }
          return;
        }

        const run = event.payload;
        if (run.status === "starting" || run.status === "running") {
          if (session.status === "waiting_for_approval") return;
          if (session.status === "paused") {
            // User message priority: a new real user run can resume a paused session.
            const records = yield* projections
              .getThreadRecords(event.threadId, ["messages"])
              .pipe(Effect.option);
            if (records._tag === "None") return;
            const message = records.value.messages.find((item) => item.id === run.userMessageId);
            if (message?.role !== "user" || message.createdBy !== "user" || !message.text.trim())
              return;
            yield* clearTimers(event.threadId);
            // fall through to normal start/preemption path by treating as idle-like resume
            session = {
              ...session,
              status: "idle",
              pausedAt: null,
              activeStartedAt: null,
              lastRunId: null,
              endReason: null,
              generation: (session.generation ?? 0) + 1,
              transitionReason: "resumed_by_new_user_message",
            };
          }
          if (session.lastRunId === run.id) return;
          if (session.status === "idle" || isPersistentTerminalStatus(session.status)) {
            const records = yield* projections
              .getThreadRecords(event.threadId, ["messages"])
              .pipe(Effect.option);
            if (records._tag === "None") return;
            const message = records.value.messages.find((item) => item.id === run.userMessageId);
            if (message?.role !== "user" || message.createdBy !== "user" || !message.text.trim())
              return;
            session = {
              ...makeDefaultSession(event.threadId, nowMs),
              config: session.config,
              objective: message.text,
            };
          }
          const { firstUserText } = session.objective
            ? { firstUserText: session.objective }
            : yield* readLatestAssistantTextAndObjective(event.threadId, run.id, run.userMessageId);
          if (!firstUserText.trim()) return;
          const compatibility = yield* readCompatibility(run.providerInstanceId);
          const engineSupported =
            session.resolvedEngine === "native-goal"
              ? compatibility.supportsNativeGoal
              : compatibility.supportsContinuation;
          if (
            !engineSupported ||
            (session.modelSelection && session.modelSelection.instanceId !== run.providerInstanceId)
          ) {
            yield* clearTimers(event.threadId);
            yield* publish({
              ...session,
              ...pauseActiveClock(session, nowMs),
              status: "paused",
              pausedAt: now,
              lastRunId: null,
              lastError: engineSupported
                ? "The provider account changed. Persistent Mode paused."
                : compatibility.notes,
              providerCompatibility: compatibility,
              updatedAt: now,
              transitionReason: engineSupported
                ? "provider_changed_paused"
                : "provider_incompatible_paused",
            });
            return;
          }
          // New user/prioritized run takes precedence: cancel stale retry/queued continuations.
          yield* FiberMap.remove(retryTimers, event.threadId);
          yield* FiberMap.remove(watchdogs, event.threadId);
          yield* interruptActiveRun(event.threadId, "user_message_preempted");
          const goalChangedByRun = Boolean(firstUserText && firstUserText !== session.objective);
          const next: PersistentModeSession = {
            ...session,
            status: session.status === "verifying" ? "verifying" : "running",
            activeStartedAt: session.activeStartedAt ?? now,
            wallClockStartedAt: session.wallClockStartedAt ?? now,
            pausedAt: null,
            lastRunId: run.id,
            objective: firstUserText || session.objective,
            originalObjective: session.originalObjective || session.objective || firstUserText,
            goalRevision: goalChangedByRun
              ? (session.goalRevision ?? 0) + 1
              : (session.goalRevision ?? 0),
            generation: (session.generation ?? 0) + 1,
            continuationFingerprint: null,
            lastOutputHash: goalChangedByRun ? null : session.lastOutputHash,
            stagnationCount: goalChangedByRun ? 0 : session.stagnationCount,
            plan: goalChangedByRun ? [] : session.plan,
            planAnchorMarkdown: goalChangedByRun ? "" : (session.planAnchorMarkdown ?? ""),
            transitionReason: goalChangedByRun
              ? "goal_revised_by_user_message"
              : "user_message_preempted",
            modelSelection: session.modelSelection ?? run.modelSelection,
            providerCompatibility: compatibility,
            updatedAt: now,
          };
          yield* publish(next);
          yield* scheduleWatchdog(next, nowMs);
          return;
        }

        if (event.type !== "run.updated") return;
        if (
          isPersistentTerminalStatus(session.status) ||
          session.status === "paused" ||
          session.lastRunId !== run.id
        )
          return;

        // Existing Stop button / interrupt cancels the ENTIRE persistent execution session.
        if (run.status === "interrupted" || run.status === "cancelled") {
          const frozen = pauseActiveClock(session, nowMs);
          yield* clearTimers(event.threadId);
          yield* publish({
            ...session,
            status: "cancelled",
            activeElapsedMs: frozen.activeElapsedMs,
            activeStartedAt: null,
            pausedAt: null,
            completedAt: now,
            endReason: "Execution stopped by user.",
            transitionReason: "interrupted_by_user",
            updatedAt: now,
            checkpoints: [
              ...session.checkpoints.slice(-63),
              makeCheckpoint(
                { ...session, activeElapsedMs: frozen.activeElapsedMs },
                nowMs,
                "Persistent session cancelled when run was interrupted.",
              ),
            ],
          });
          return;
        }

        if (run.status === "failed") {
          const frozen = pauseActiveClock(session, nowMs);
          const errorMessage = yield* readRunErrorMessage(event.threadId, run.id);
          const rateLimited = isRateLimitErrorMessage(errorMessage);
          const transient = isTransientProviderErrorMessage(errorMessage);
          const nextFailures = session.consecutiveFailures + 1;

          if ((rateLimited || transient) && nextFailures <= session.config.maxConsecutiveFailures) {
            const backoffMs = computeRetryBackoffMs(nextFailures, { rateLimited });
            const next: PersistentModeSession = {
              ...session,
              lastRunId: null,
              status: rateLimited ? "rate_limited" : "continuing",
              activeElapsedMs: frozen.activeElapsedMs,
              activeStartedAt: null,
              pausedAt: rateLimited ? now : null,
              consecutiveFailures: nextFailures,
              lastError: errorMessage,
              rateLimitResetAt: rateLimited ? isoNow(nowMs + backoffMs) : null,
              updatedAt: now,
              checkpoints: [
                ...session.checkpoints.slice(-63),
                makeCheckpoint(
                  { ...session, activeElapsedMs: frozen.activeElapsedMs },
                  nowMs,
                  rateLimited
                    ? `Rate limited; pausing active clock and retrying in ${Math.round(backoffMs / 1000)}s.`
                    : `Transient failure (${nextFailures}/${session.config.maxConsecutiveFailures}); retrying in ${Math.round(backoffMs / 1000)}s.`,
                ),
              ],
            };
            yield* FiberMap.remove(watchdogs, event.threadId);
            yield* publish(next);
            yield* scheduleRetry(event.threadId, backoffMs, next.iteration, next.generation ?? 0);
            return;
          }

          yield* clearTimers(event.threadId);
          yield* publish({
            ...session,
            status: "failed",
            activeElapsedMs: frozen.activeElapsedMs,
            activeStartedAt: null,
            consecutiveFailures: nextFailures,
            lastError: errorMessage,
            completedAt: now,
            endReason: errorMessage,
            updatedAt: now,
            checkpoints: [
              ...session.checkpoints.slice(-63),
              makeCheckpoint(
                { ...session, activeElapsedMs: frozen.activeElapsedMs },
                nowMs,
                `Failed after ${nextFailures} error(s): ${errorMessage.slice(0, 180)}`,
              ),
            ],
          });
          return;
        }

        if (run.status !== "completed") return;

        // Deduplicate duplicate completion events for the same runId.
        const frozen = pauseActiveClock(session, nowMs);
        const { assistantText, firstUserText } = yield* readLatestAssistantTextAndObjective(
          event.threadId,
          run.id,
          run.userMessageId,
        );
        const objective = session.objective.trim() || firstUserText.slice(0, 1_000);
        const nextIteration = session.iteration + 1;
        const previousCompleted = session.plan.filter((item) => item.status === "completed").length;
        const outcome = evaluatePersistentTurnOutcome(assistantText, session.plan);
        const currentCompleted = outcome.updatedPlan.filter(
          (item) => item.status === "completed",
        ).length;
        const outputHash = computeOutputFingerprint(assistantText);
        const threadRecord = yield* projections
          .getThreadRecords(event.threadId, ["thread"] as any)
          .pipe(Effect.option);
        const cwd =
          threadRecord._tag === "Some"
            ? ((threadRecord.value as any).thread?.worktreePath ??
              (threadRecord.value as any).thread?.cwd ??
              null)
            : null;
        const gitEvidence = collectGitEvidence(typeof cwd === "string" ? cwd : null);
        const evidenceFingerprint = buildProgressEvidenceFingerprint({
          outputHash,
          planCompletedCount: currentCompleted,
          planTotalCount: outcome.updatedPlan.length,
          verificationSummary: outcome.verificationSummary,
          git: gitEvidence,
          artifactKeys: [session.planAnchorMarkdown ? "plan-anchor" : "no-plan-anchor"],
        });

        const meaningfulProgress = hasMeaningfulPersistentProgress({
          previousOutputHash: session.lastOutputHash,
          currentOutputHash: evidenceFingerprint,
          previousCompletedCount: previousCompleted,
          currentCompletedCount: currentCompleted,
          previousVerificationSummary: session.lastVerificationResult ?? null,
          currentVerificationSummary: outcome.verificationSummary,
        });
        const baseAfterTurn: PersistentModeSession = {
          ...session,
          objective,
          plan: [...outcome.updatedPlan],
          iteration: nextIteration,
          activeElapsedMs: frozen.activeElapsedMs,
          activeStartedAt: null,
          consecutiveFailures: 0,
          lastError: outcome.malformedStatus
            ? "Malformed persistence status tag; continuing safely."
            : null,
          lastRunId: null,
          lastOutputHash: evidenceFingerprint,
          updatedAt: now,
          lastVerificationResult:
            outcome.verificationSummary ?? session.lastVerificationResult ?? null,
          lastProgressAt: meaningfulProgress ? now : (session.lastProgressAt ?? null),
          taskBlockers:
            outcome.signal === "blocked" && outcome.blockerReason
              ? [outcome.blockerReason]
              : (session.taskBlockers ?? []),
          stagnationCount: meaningfulProgress ? 0 : session.stagnationCount,
        };

        // Centralized turn-end decision (pure) + explicit side effects.
        const runtimeLimitReachedNow = isRuntimeLimitReached(baseAfterTurn, nowMs);
        const stagnation = detectStagnation({
          previousHash: session.lastOutputHash,
          currentHash: evidenceFingerprint,
          previousCompletedCount: previousCompleted,
          currentCompletedCount: currentCompleted,
          previousStagnationCount: session.stagnationCount,
          threshold: session.config.stagnationThreshold,
        });
        const hasIndependentWork = baseAfterTurn.plan.some(
          (item) => item.status === "pending" || item.status === "in_progress",
        );
        const decision = decidePersistentTurnAction({
          outcome,
          hasIndependentWork,
          verifyBeforeComplete: baseAfterTurn.config.verifyBeforeComplete,
          alreadyVerified: session.verified,
          // Require fresh verification evidence from the verification/completion turn.
          hasVerificationEvidence: outcome.verificationSummary !== null,
          runtimeLimitReached: runtimeLimitReachedNow,
          stagnated: stagnation.stagnated,
        });

        if (decision.action === "runtime_limit_reached") {
          yield* clearTimers(event.threadId);
          yield* publish({
            ...baseAfterTurn,
            status: "runtime_limit_reached",
            completedAt: now,
            endReason: "Maximum active runtime limit reached.",
            checkpoints: [
              ...baseAfterTurn.checkpoints.slice(-63),
              makeCheckpoint(baseAfterTurn, nowMs, outcome.summary, {
                verificationSummary: outcome.verificationSummary,
              }),
            ],
          });
          return;
        }

        if (outcome.signal === "blocked") {
          const taskBlockers = [
            ...new Set([
              ...(baseAfterTurn.taskBlockers ?? []),
              outcome.blockerReason ?? "Unrecoverable blocker reported.",
            ]),
          ];
          if (decision.action === "continue") {
            const continuingBlocked: PersistentModeSession = {
              ...baseAfterTurn,
              status: "continuing",
              verified: false,
              activeStartedAt: now,
              lastError: outcome.blockerReason,
              taskBlockers,
              recoveryAttempts: (session.recoveryAttempts ?? 0) + 1,
              transitionReason: "continuing_after_blocked_task",
              checkpoints: [
                ...baseAfterTurn.checkpoints.slice(-63),
                makeCheckpoint(
                  baseAfterTurn,
                  nowMs,
                  `Task blocked; continuing independent work: ${outcome.blockerReason ?? "unknown"}`,
                ),
              ],
            };
            yield* publish(continuingBlocked);
            yield* scheduleWatchdog(continuingBlocked, nowMs);
            yield* dispatchPrompt(
              event.threadId,
              buildPersistentContinuationPrompt(continuingBlocked),
              `blocked-continue-${nextIteration}-${nowMs}`,
              `Task blocked; continue independent work (iteration ${nextIteration + 1})`,
              continuingBlocked.generation ?? 0,
            );
            return;
          }
          yield* clearTimers(event.threadId);
          yield* publish({
            ...baseAfterTurn,
            status: "failed",
            completedAt: now,
            endReason: outcome.blockerReason ?? "Unrecoverable blocker reported.",
            lastError: outcome.blockerReason,
            taskBlockers,
            transitionReason: "blocked_no_independent_work",
            checkpoints: [
              ...baseAfterTurn.checkpoints.slice(-63),
              makeCheckpoint(
                baseAfterTurn,
                nowMs,
                `Blocked: ${outcome.blockerReason ?? "unknown"}`,
              ),
            ],
          });
          return;
        }

        if (decision.action === "pause_stalled") {
          yield* clearTimers(event.threadId);
          yield* publish({
            ...baseAfterTurn,
            status: "paused",
            pausedAt: now,
            stagnationCount: Math.max(
              baseAfterTurn.stagnationCount,
              session.config.stagnationThreshold,
            ),
            recoveryAttempts: (session.recoveryAttempts ?? 0) + 1,
            lastError:
              "Paused: no meaningful progress detected; manual review or a new instruction is needed.",
            transitionReason: "stalled_no_progress",
            checkpoints: [
              ...baseAfterTurn.checkpoints.slice(-63),
              makeCheckpoint(
                baseAfterTurn,
                nowMs,
                "Paused due to stalled progress (no meaningful progress detected).",
                {
                  verificationSummary: outcome.verificationSummary,
                },
              ),
            ],
          });
          return;
        }

        if (decision.action === "verify") {
          const verifying: PersistentModeSession = {
            ...baseAfterTurn,
            status: "verifying",
            verified: false,
            activeStartedAt: now,
            transitionReason: "verification_requested",
            checkpoints: [
              ...baseAfterTurn.checkpoints.slice(-63),
              makeCheckpoint(
                baseAfterTurn,
                nowMs,
                "Objective reported complete; running verification pass.",
              ),
            ],
          };
          yield* publish(verifying);
          yield* scheduleWatchdog(verifying, nowMs);
          yield* dispatchPrompt(
            event.threadId,
            buildPersistentVerificationPrompt(verifying),
            `verify-${nextIteration}-${nowMs}`,
            `Verifying persistent mode completion (iteration ${nextIteration + 1})`,
            verifying.generation ?? 0,
          );
          return;
        }

        if (decision.action === "complete") {
          yield* clearTimers(event.threadId);
          yield* publish({
            ...baseAfterTurn,
            status: "completed",
            verified: true,
            completedAt: now,
            endReason: outcome.verificationSummary
              ? `Verified complete: ${outcome.verificationSummary}`
              : "Objective completed before maximum runtime limit.",
            transitionReason: "completed_verified",
            checkpoints: [
              ...baseAfterTurn.checkpoints.slice(-63),
              makeCheckpoint(baseAfterTurn, nowMs, outcome.summary, {
                verificationSummary: outcome.verificationSummary,
              }),
            ],
          });
          return;
        }

        // Context compaction check before next iteration.
        const compaction = compactPersistentContext({
          ...baseAfterTurn,
          checkpoints: [
            ...baseAfterTurn.checkpoints,
            makeCheckpoint(baseAfterTurn, nowMs, outcome.summary, {
              verificationSummary: outcome.verificationSummary,
            }),
          ],
        });

        const continuationFingerprint = computeContinuationFingerprint({
          objective: baseAfterTurn.objective,
          remainingTitles: baseAfterTurn.plan
            .filter((i) => i.status !== "completed")
            .map((i) => i.title),
          lastError: baseAfterTurn.lastError,
          verificationSummary: outcome.verificationSummary,
          status: "continuing",
        });
        const repeatedContinuation =
          continuationFingerprint !== null &&
          continuationFingerprint === (session.continuationFingerprint ?? null) &&
          currentCompleted <= previousCompleted;
        const nextStagnationCount = repeatedContinuation
          ? Math.max(stagnation.stagnationCount, session.stagnationCount + 1)
          : stagnation.stagnationCount;

        if (repeatedContinuation && nextStagnationCount >= session.config.stagnationThreshold) {
          yield* clearTimers(event.threadId);
          yield* publish({
            ...baseAfterTurn,
            status: "paused",
            pausedAt: now,
            stagnationCount: nextStagnationCount,
            continuationFingerprint,
            recoveryAttempts: (session.recoveryAttempts ?? 0) + 1,
            lastError: "Paused: proposed continuation was identical with no meaningful progress.",
            transitionReason: "stalled_repeated_continuation",
            checkpoints: compaction.checkpoints.slice(-64),
          });
          return;
        }

        const continuing: PersistentModeSession = {
          ...baseAfterTurn,
          status: "continuing",
          verified: false,
          stagnationCount: nextStagnationCount,
          activeStartedAt: now,
          compactionSummary: compaction.compactionSummary || baseAfterTurn.compactionSummary,
          checkpoints: compaction.checkpoints.slice(-64),
          continuationFingerprint,
          lastProgressAt:
            currentCompleted > previousCompleted || outputHash !== session.lastOutputHash
              ? now
              : (session.lastProgressAt ?? null),
          recoveryAttempts: repeatedContinuation
            ? (session.recoveryAttempts ?? 0) + 1
            : (session.recoveryAttempts ?? 0),
          transitionReason: repeatedContinuation
            ? "recovery_retry_no_progress"
            : "continuation_queued",
        };
        yield* publish(continuing);
        yield* scheduleWatchdog(continuing, nowMs);
        yield* dispatchPrompt(
          event.threadId,
          buildPersistentContinuationPrompt(continuing),
          `iter-${nextIteration}-${nowMs}`,
          `Continuing persistent mode (iteration ${nextIteration + 1})`,
          continuing.generation ?? 0,
        );
      }),
    );
  };

  yield* recoverOnStartup();
  yield* forkParked(
    Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
      handleEvent(event).pipe(
        Effect.catchCause((cause) => Effect.logWarning("persistent-mode.event-failed", { cause })),
      ),
    ),
  );

  return PersistentModeService.of({
    get,
    listActive,
    configure,
    updateLimit,
    control,
    subscribe,
    handleEvent,
    recoverOnStartup,
  });
});

export const layer = Layer.effect(PersistentModeService, make);
