import {
  MessageId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  ProviderDriverKind,
  type ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type { makeGroqConnection } from "../../provider/Drivers/GroqDriver.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const driver = ProviderDriverKind.make("groq");
const capabilities = {
  runtimePolicy: { enforcement: "client-boundary" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: false,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "weak",
    nativeTurnIds: "none",
    nativeItemIds: "none",
    nativeRequestIds: "none",
  },
} satisfies OrchestrationV2ProviderCapabilities;

const invalid = (detail: string) => new Adapter.ProviderAdapterProtocolError({ driver, detail });
const unsupported = () => Effect.fail(invalid("This operation is unavailable in Groq text chat"));

export function makeGroqAdapter(
  instanceId: ProviderInstanceId,
  chat: ReturnType<typeof makeGroqConnection>["chat"],
) {
  return Adapter.ProviderAdapterV2.of({
    instanceId,
    driver,
    getCapabilities: Effect.fn("Groq.getCapabilities")(() => Effect.succeed(capabilities)),
    planSelectionTransition: Effect.fn("Groq.planSelectionTransition")(({ current, target }) =>
      Effect.succeed(
        current.instanceId === target.instanceId
          ? { type: "apply_on_next_turn" as const }
          : { type: "create_with_handoff" as const },
      ),
    ),
    openSession: Effect.fn("Groq.openSession")(function* (
      input: Adapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (input.modelSelection.instanceId !== instanceId)
        return yield* invalid("Groq profile mismatch");
      const scope = yield* Effect.scope;
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<Adapter.ProviderAdapterV2Event>();
      const emit = (event: Adapter.ProviderAdapterV2Event) => Queue.offer(events, event);
      const { providerSessionId } = input;
      let running: { id: ProviderTurnId; stop: Deferred.Deferred<void> } | undefined;
      const owns = (thread: OrchestrationV2ProviderThread) =>
        thread.driver === driver &&
        thread.providerInstanceId === instanceId &&
        thread.appThreadId === input.threadId;
      return {
        instanceId,
        driver,
        providerSessionId,
        providerSession: {
          id: providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? ".",
          model: input.modelSelection.model,
          capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: ({ threadId, modelSelection, existingProviderThread }) => {
          if (
            threadId !== input.threadId ||
            modelSelection.instanceId !== instanceId ||
            (existingProviderThread && !owns(existingProviderThread))
          )
            return Effect.fail(invalid("Groq conversation belongs to another account"));
          const id = ProviderThreadId.make(`groq:${instanceId}:${threadId}:${providerSessionId}`);
          return Effect.succeed({
            id,
            driver,
            providerInstanceId: instanceId,
            providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: id, strength: "weak" as const },
            nativeConversationHeadRef: null,
            status: "idle" as const,
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          });
        },
        resumeThread: ({ providerThread }) =>
          owns(providerThread)
            ? Effect.succeed({ ...providerThread, providerSessionId })
            : Effect.fail(invalid("Groq conversation belongs to another account")),
        startTurn: Effect.fn("Groq.startTurn")(function* (
          turn: Adapter.ProviderAdapterV2TurnInput,
        ) {
          if (
            !owns(turn.providerThread) ||
            turn.modelSelection.instanceId !== instanceId ||
            turn.threadId !== input.threadId
          )
            return yield* invalid("Groq conversation belongs to another account");
          if (running) return yield* invalid("A request is already active in this conversation");
          if (turn.message.attachments.length) return yield* invalid("Groq chat accepts text only");
          const providerThreadId = turn.providerThread.id;
          const providerTurnId = ProviderTurnId.make(`groq:${turn.attemptId}`);
          const stop = yield* Deferred.make<void>();
          const startedAt = yield* DateTime.now;
          running = { id: providerTurnId, stop };
          yield* emit({
            type: "provider_turn.updated",
            driver,
            threadId: turn.threadId,
            providerTurn: {
              id: providerTurnId,
              providerThreadId,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: null,
              ordinal: turn.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
            },
          });
          const request = chat(turn.modelSelection, [
            ...(turn.appContext ?? []).map((note) => ({
              role: "user" as const,
              content: note.text,
            })),
            ...(turn.chatHistory ?? []).map((entry) => ({ role: entry.role, content: entry.text })),
            { role: "user", content: turn.message.text },
          ]);
          const complete = Effect.gen(function* () {
            const response = yield* Effect.raceFirst(Effect.result(request), Deferred.await(stop));
            const at = yield* DateTime.now;
            const base = { threadId: turn.threadId, runId: turn.runId, nodeId: turn.rootNodeId };
            const terminal = {
              type: "turn.terminal" as const,
              driver,
              providerThreadId,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              threadDisposition: "reusable" as const,
            };
            const ordinal = turn.providerTurnOrdinal * 100 + 1;
            if (response?._tag === "Success") {
              const text = response.success;
              const messageId = MessageId.make(`groq:${turn.attemptId}`);
              yield* emit({
                type: "message.updated",
                driver,
                message: {
                  ...base,
                  id: messageId,
                  role: "assistant",
                  text,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: at,
                  updatedAt: at,
                },
              });
              yield* emit({
                type: "turn_item.updated",
                driver,
                turnItem: {
                  ...base,
                  id: TurnItemId.make(`item:${messageId}`),
                  providerThreadId,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal,
                  type: "assistant_message",
                  status: "completed",
                  title: null,
                  messageId,
                  text,
                  streaming: false,
                  startedAt,
                  completedAt: at,
                  updatedAt: at,
                },
              });
            }
            running = undefined;
            if (response?._tag === "Failure") {
              yield* emit({
                ...terminal,
                status: "failed",
                failureItemOrdinal: ordinal,
                promptDropped: true,
                failure: makeProviderFailure({
                  message: response.failure.detail,
                  class: response.failure.status === 429 ? "usage_limit" : "provider_error",
                  retryable: false,
                }),
              });
            } else {
              yield* emit({
                ...terminal,
                status: response ? "completed" : "interrupted",
                failure: null,
              });
            }
          });
          yield* complete.pipe(Effect.forkIn(scope));
        }),
        interruptTurn: ({ providerThread, providerTurnId }) =>
          owns(providerThread) && running?.id === providerTurnId
            ? Deferred.succeed(running.stop, undefined).pipe(Effect.asVoid)
            : Effect.void,
        steerTurn: unsupported,
        respondToRuntimeRequest: unsupported,
        readThreadSnapshot: unsupported,
        rollbackThread: unsupported,
        forkThread: unsupported,
      } satisfies Adapter.ProviderAdapterV2SessionRuntime;
    }),
  });
}
