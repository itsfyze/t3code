import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_PERSISTENT_MODE_CONFIG,
  IsoDateTime,
  ThreadId,
  parseGoalCommand,
  type PersistentModeSession,
} from "@t3tools/contracts";
import {
  PERSISTENT_STATUS_BLOCKED_MARKER,
  PERSISTENT_STATUS_COMPLETE_MARKER,
  PERSISTENT_STATUS_CONTINUE_MARKER,
  appendUserInstruction,
  assessPersistentModeCompatibility,
  buildPersistentContinuationPrompt,
  buildPersistentVerificationPrompt,
  compactPersistentContext,
  computeOutputFingerprint,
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

function makeSession(overrides: Partial<PersistentModeSession> = {}): PersistentModeSession {
  return {
    threadId: ThreadId.make("thread-test"),
    status: "running",
    config: { ...DEFAULT_PERSISTENT_MODE_CONFIG, enabled: true },
    objective: "Ship universal persistent mode",
    acceptanceCriteria: ["All tests pass", "Pill matches reference"],
    plan: [
      { id: "plan-1", title: "Contracts", status: "completed" },
      { id: "plan-2", title: "Backend engine", status: "in_progress" },
    ],
    activeElapsedMs: 60_000,
    activeStartedAt: IsoDateTime.make("2026-12-20T12:00:00.000Z"),
    wallClockStartedAt: IsoDateTime.make("2026-12-20T12:00:00.000Z"),
    pausedAt: null,
    iteration: 2,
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
    providerCompatibility: assessPersistentModeCompatibility("codex"),
    updatedAt: IsoDateTime.make("2026-12-20T12:01:00.000Z"),
    completedAt: null,
    endReason: null,
    ...overrides,
  };
}

describe("persistentModePolicy", () => {
  it("reports honest compatibility across providers", () => {
    expect(assessPersistentModeCompatibility("codex").level).toBe("full");
    expect(assessPersistentModeCompatibility("claudeAgent").level).toBe("full");
    expect(assessPersistentModeCompatibility("opencode").level).toBe("continuation");
    const groq = assessPersistentModeCompatibility("groq");
    expect(groq.level).toBe("continuation");
    expect(groq.supportsApprovals).toBe(false);
    expect(groq.supportsSubagents).toBe(false);
    expect(assessPersistentModeCompatibility("nvidia").level).toBe("continuation");
    expect(assessPersistentModeCompatibility("ollama").level).toBe("continuation");
  });

  it("keeps ordinary /goal command parsing independent from persistent mode engine", () => {
    expect(parseGoalCommand({ text: "/goal ship it" })).toMatchObject({
      type: "set",
      objective: "ship it",
    });
    expect(parseGoalCommand({ text: "/goal clear" })).toEqual({ type: "clear" });
    expect(parseGoalCommand({ text: "/goal resume" })).toEqual({ type: "resume" });
    expect(parseGoalCommand({ text: "not a command" })).toBeNull();
  });

  it("resolves V3 engine selection (automatic/native-goal/compatibility) with safe fallback", () => {
    const codex = assessPersistentModeCompatibility("codex");
    const groq = assessPersistentModeCompatibility("groq");

    expect(resolvePersistentEngine("automatic", codex)).toMatchObject({
      requested: "automatic",
      resolved: "native-goal",
    });
    expect(resolvePersistentEngine("native-goal", codex)).toMatchObject({
      requested: "native-goal",
      resolved: "native-goal",
    });
    expect(resolvePersistentEngine("compatibility", codex)).toMatchObject({
      requested: "compatibility",
      resolved: "compatibility",
    });

    // Groq has no native goal support but supports continuation: automatic/compat use compatibility.
    expect(resolvePersistentEngine("automatic", groq)).toMatchObject({
      requested: "automatic",
      resolved: "compatibility",
    });
    expect(resolvePersistentEngine("compatibility", groq)).toMatchObject({
      requested: "compatibility",
      resolved: "compatibility",
    });
    // Native goal requested but unavailable falls back to compatibility when continuation exists.
    expect(resolvePersistentEngine("native-goal", groq)).toMatchObject({
      requested: "native-goal",
      resolved: "compatibility",
    });
  });

  it("evaluates continue, complete, blocked, and plan updates", () => {
    const cont = evaluatePersistentTurnOutcome(
      `Working on it.\n[PERSISTENT_PLAN]\n- [x] Contracts\n- [~] Backend engine\n[/PERSISTENT_PLAN]\n${PERSISTENT_STATUS_CONTINUE_MARKER}`,
      [],
    );
    expect(cont.signal).toBe("continue");
    expect(cont.updatedPlan).toHaveLength(2);
    expect(cont.updatedPlan[0]?.status).toBe("completed");
    expect(cont.updatedPlan[1]?.status).toBe("in_progress");

    const done = evaluatePersistentTurnOutcome(
      `All done!\n[PERSISTENT_VERIFICATION: vitest green]\n${PERSISTENT_STATUS_COMPLETE_MARKER}`,
      cont.updatedPlan,
    );
    expect(done.signal).toBe("complete");
    expect(done.verificationSummary).toBe("vitest green");
    expect(done.updatedPlan.every((i) => i.status === "completed")).toBe(true);

    const blocked = evaluatePersistentTurnOutcome(
      `Cannot proceed.\n${PERSISTENT_STATUS_BLOCKED_MARKER} Missing API credentials`,
      cont.updatedPlan,
    );
    expect(blocked.signal).toBe("blocked");
    expect(blocked.blockerReason).toContain("Missing API credentials");
  });

  it("detects stagnation when output repeats without plan progress", () => {
    const hash = computeOutputFingerprint("I am still investigating the same file.");
    const first = detectStagnation({
      previousHash: hash,
      currentHash: hash,
      previousCompletedCount: 1,
      currentCompletedCount: 1,
      previousStagnationCount: 1,
      threshold: 3,
    });
    expect(first.stagnationCount).toBe(2);
    expect(first.stagnated).toBe(false);

    const second = detectStagnation({
      previousHash: hash,
      currentHash: hash,
      previousCompletedCount: 1,
      currentCompletedCount: 1,
      previousStagnationCount: 2,
      threshold: 3,
    });
    expect(second.stagnated).toBe(true);

    const progressed = detectStagnation({
      previousHash: hash,
      currentHash: hash,
      previousCompletedCount: 1,
      currentCompletedCount: 2,
      previousStagnationCount: 2,
      threshold: 3,
    });
    expect(progressed.stagnationCount).toBe(0);
    expect(progressed.stagnated).toBe(false);
  });

  it("enforces runtime limits against active working time, not paused time", () => {
    const startMs = Date.parse("2026-12-20T12:00:00.000Z");
    const session = makeSession({
      config: { ...DEFAULT_PERSISTENT_MODE_CONFIG, enabled: true, maxRuntimeMs: 120_000 },
      activeElapsedMs: 60_000,
    });
    expect(remainingRuntimeMs(session, startMs + 30_000)).toBe(30_000);
    expect(isRuntimeLimitReached(session, startMs + 30_000)).toBe(false);
    expect(isRuntimeLimitReached(session, startMs + 60_000)).toBe(true);

    const frozen = pauseActiveClock(session, startMs + 20_000);
    expect(frozen.activeElapsedMs).toBe(80_000);
    expect(frozen.activeStartedAt).toBeNull();

    const unlimited = makeSession({
      config: {
        ...DEFAULT_PERSISTENT_MODE_CONFIG,
        enabled: true,
        preset: "unlimited",
        maxRuntimeMs: null,
      },
    });
    expect(remainingRuntimeMs(unlimited, startMs + 999_999_999)).toBeNull();
    expect(isRuntimeLimitReached(unlimited, startMs + 999_999_999)).toBe(false);
  });

  it("compacts context when checkpoint history grows while preserving key decisions", () => {
    const checkpoints = Array.from({ length: 7 }, (_, i) => ({
      iteration: i + 1,
      at: IsoDateTime.make("2026-12-20T12:00:00.000Z"),
      summary: `Step ${i + 1} completed`,
      completedCount: 1,
      remainingCount: 1,
      activeElapsedMs: (i + 1) * 10_000,
    }));
    const session = makeSession({
      checkpoints,
      userInstructions: ["Keep Midnight Nebula untouched"],
    });
    const compacted = compactPersistentContext(session);
    expect(compacted.applied).toBe(true);
    expect(compacted.compactionSummary).toContain("Ship universal persistent mode");
    expect(compacted.compactionSummary).toContain("Keep Midnight Nebula untouched");
  });

  it("builds structured continuation and verification prompts with user instructions", () => {
    const session = makeSession({
      userInstructions: appendUserInstruction([], "Prefer minimal diffs"),
    });
    const contPrompt = buildPersistentContinuationPrompt(session);
    expect(contPrompt).toContain("Iteration 3");
    expect(contPrompt).toContain("Backend engine");
    expect(contPrompt).toContain("Prefer minimal diffs");
    expect(contPrompt).toContain("<persistence_status>CONTINUE</persistence_status>");
    expect(contPrompt).toContain("<persistence_status>DONE</persistence_status>");

    const verifyPrompt = buildPersistentVerificationPrompt(session);
    expect(verifyPrompt).toContain("Verification Pass");
    expect(verifyPrompt).toContain("All tests pass");
    expect(verifyPrompt).toContain("<persistence_status>DONE</persistence_status>");
  });

  it("classifies rate limits and transient errors and computes bounded backoff", () => {
    expect(isRateLimitErrorMessage("429 Too Many Requests: rate limit exceeded")).toBe(true);
    expect(isTransientProviderErrorMessage("503 Service Unavailable / overloaded")).toBe(true);
    expect(isTransientProviderErrorMessage("SyntaxError: unexpected token")).toBe(false);
    expect(computeRetryBackoffMs(1)).toBe(5_000);
    expect(computeRetryBackoffMs(2)).toBe(10_000);
    expect(computeRetryBackoffMs(1, { rateLimited: true })).toBe(30_000);
    expect(computeRetryBackoffMs(20)).toBeLessThanOrEqual(120_000);
  });

  it("recovers interrupted active sessions as paused after server restart", () => {
    expect(shouldRecoverSessionAsPaused(makeSession({ status: "running" }))).toBe(true);
    expect(shouldRecoverSessionAsPaused(makeSession({ status: "verifying" }))).toBe(true);
    expect(shouldRecoverSessionAsPaused(makeSession({ status: "paused" }))).toBe(false);
    expect(shouldRecoverSessionAsPaused(makeSession({ status: "completed" }))).toBe(false);
    expect(shouldRecoverSessionAsPaused(makeSession({ status: "idle" }))).toBe(false);
  });

  it("parses XML terminal status tags deterministically and ignores code fences", () => {
    const done = evaluatePersistentTurnOutcome(
      "All done.\n<persistence_status>DONE</persistence_status>",
      [],
    );
    expect(done.signal).toBe("complete");
    expect(done.statusSource).toBe("xml_tag");
    expect(done.malformedStatus).toBe(false);

    const blocked = evaluatePersistentTurnOutcome(
      "Blocked.\n<persistence_status>BLOCKED</persistence_status> Missing MSVC libs",
      [],
    );
    expect(blocked.signal).toBe("blocked");
    expect(blocked.blockerReason).toContain("Missing MSVC libs");

    const fenced = evaluatePersistentTurnOutcome(
      "Example only:\n```xml\n<persistence_status>DONE</persistence_status>\n```\nStill working.\n<persistence_status>CONTINUE</persistence_status>",
      [],
    );
    expect(fenced.signal).toBe("continue");
    expect(fenced.statusSource).toBe("xml_tag");

    const malformed = evaluatePersistentTurnOutcome(
      "<persistence_status>DONE</persistence_status>\n<persistence_status>CONTINUE</persistence_status>",
      [],
    );
    expect(malformed.signal).toBe("continue");
    expect(malformed.malformedStatus).toBe(true);

    const missing = evaluatePersistentTurnOutcome("I think I'm done but forgot the tag.", []);
    expect(missing.signal).toBe("continue");
    expect(missing.statusSource).toBe("none");
  });

  it("computes continuation fingerprints and changes when state changes", async () => {
    const { computeContinuationFingerprint } = await import("./persistentModePolicy.ts");
    const a = computeContinuationFingerprint({
      objective: "Ship V2",
      remainingTitles: ["A"],
      lastError: null,
      verificationSummary: null,
      status: "continuing",
    });
    const b = computeContinuationFingerprint({
      objective: "Ship V2",
      remainingTitles: ["A"],
      lastError: null,
      verificationSummary: null,
      status: "continuing",
    });
    const c = computeContinuationFingerprint({
      objective: "Ship V2",
      remainingTitles: ["A", "B"],
      lastError: null,
      verificationSummary: null,
      status: "continuing",
    });
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });
  it("decides turn-end actions deterministically", async () => {
    const { decidePersistentTurnAction } = await import("./persistentModePolicy.ts");
    const baseOutcome = {
      signal: "continue" as const,
      updatedPlan: [],
      blockerReason: null,
      verificationSummary: null,
      summary: "x",
      statusSource: "xml_tag" as const,
      malformedStatus: false,
    };
    expect(
      decidePersistentTurnAction({
        outcome: baseOutcome,
        hasIndependentWork: false,
        verifyBeforeComplete: false,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: false,
        stagnated: false,
      }).action,
    ).toBe("continue");
    expect(
      decidePersistentTurnAction({
        outcome: { ...baseOutcome, signal: "complete" },
        hasIndependentWork: false,
        verifyBeforeComplete: true,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: false,
        stagnated: false,
      }).action,
    ).toBe("verify");
    expect(
      decidePersistentTurnAction({
        outcome: { ...baseOutcome, signal: "complete", verificationSummary: "ok" },
        hasIndependentWork: false,
        verifyBeforeComplete: true,
        alreadyVerified: true,
        hasVerificationEvidence: true,
        runtimeLimitReached: false,
        stagnated: false,
      }).action,
    ).toBe("complete");
    expect(
      decidePersistentTurnAction({
        outcome: { ...baseOutcome, signal: "blocked", blockerReason: "x" },
        hasIndependentWork: true,
        verifyBeforeComplete: false,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: false,
        stagnated: false,
      }),
    ).toEqual({ action: "continue", reason: "blocked_task_has_independent_work" });
    expect(
      decidePersistentTurnAction({
        outcome: { ...baseOutcome, signal: "blocked", blockerReason: "x" },
        hasIndependentWork: false,
        verifyBeforeComplete: false,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: false,
        stagnated: false,
      }).action,
    ).toBe("fail_blocked");
    expect(
      decidePersistentTurnAction({
        outcome: baseOutcome,
        hasIndependentWork: false,
        verifyBeforeComplete: false,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: true,
        stagnated: false,
      }).action,
    ).toBe("runtime_limit_reached");
    expect(
      decidePersistentTurnAction({
        outcome: baseOutcome,
        hasIndependentWork: false,
        verifyBeforeComplete: false,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: false,
        stagnated: true,
      }).action,
    ).toBe("pause_stalled");
  });
  it("maps legacy statuses to explicit lifecycle phases", async () => {
    const { mapPersistentStatusToLifecyclePhase } = await import("./persistentModePolicy.ts");
    expect(mapPersistentStatusToLifecyclePhase("idle")).toBe("DISABLED");
    expect(mapPersistentStatusToLifecyclePhase("running")).toBe("RUNNING");
    expect(mapPersistentStatusToLifecyclePhase("verifying")).toBe("VERIFYING");
    expect(mapPersistentStatusToLifecyclePhase("continuing")).toBe("CONTINUATION_QUEUED");
    expect(mapPersistentStatusToLifecyclePhase("waiting_for_approval")).toBe("WAITING_FOR_USER");
    expect(mapPersistentStatusToLifecyclePhase("rate_limited")).toBe("WAITING_FOR_PROVIDER");
    expect(mapPersistentStatusToLifecyclePhase("paused")).toBe("WAITING_FOR_USER");
    expect(mapPersistentStatusToLifecyclePhase("completed")).toBe("COMPLETED");
    expect(mapPersistentStatusToLifecyclePhase("cancelled")).toBe("CANCELLED");
    expect(mapPersistentStatusToLifecyclePhase("failed")).toBe("BLOCKED");
    expect(mapPersistentStatusToLifecyclePhase("runtime_limit_reached")).toBe("TIME_LIMIT_REACHED");
  });
  it("builds durable checklist anchor markdown", async () => {
    const { buildPersistentPlanAnchorMarkdown } = await import("./persistentModePolicy.ts");
    const md = buildPersistentPlanAnchorMarkdown(
      makeSession({
        persistenceSessionId: "ps-1",
        goalRevision: 2,
        taskBlockers: ["msvc libs missing"],
      } as any),
    );
    expect(md).toContain("# T3 persistent mode plan");
    expect(md).toContain("## Pinned goal");
    expect(md).toContain("Ship universal persistent mode");
    expect(md).toContain("- [x] Contracts");
    expect(md).toContain("- [~] Backend engine");
    expect(md).toContain("msvc libs missing");
    expect(md).toContain("Goal revision: 2");
  });
  it("detects meaningful progress from checklist, verification, or output changes", async () => {
    const { hasMeaningfulPersistentProgress } = await import("./persistentModePolicy.ts");
    expect(
      hasMeaningfulPersistentProgress({
        previousOutputHash: "a",
        currentOutputHash: "a",
        previousCompletedCount: 1,
        currentCompletedCount: 2,
        previousVerificationSummary: null,
        currentVerificationSummary: null,
      }),
    ).toBe(true);
    expect(
      hasMeaningfulPersistentProgress({
        previousOutputHash: "a",
        currentOutputHash: "a",
        previousCompletedCount: 1,
        currentCompletedCount: 1,
        previousVerificationSummary: null,
        currentVerificationSummary: "tests passed",
      }),
    ).toBe(true);
    expect(
      hasMeaningfulPersistentProgress({
        previousOutputHash: "a",
        currentOutputHash: "b",
        previousCompletedCount: 1,
        currentCompletedCount: 1,
        previousVerificationSummary: null,
        currentVerificationSummary: null,
      }),
    ).toBe(true);
    expect(
      hasMeaningfulPersistentProgress({
        previousOutputHash: "a",
        currentOutputHash: "a",
        previousCompletedCount: 1,
        currentCompletedCount: 1,
        previousVerificationSummary: "x",
        currentVerificationSummary: "x",
      }),
    ).toBe(false);
  });
  it("detects stale callbacks and generation mismatches", async () => {
    const { isStalePersistentCallback } = await import("./persistentModePolicy.ts");
    expect(
      isStalePersistentCallback({
        sessionEnabled: true,
        sessionGeneration: 2,
        expectedGeneration: 1,
        sessionStatus: "continuing",
        expectedIteration: 3,
        sessionIteration: 3,
      }),
    ).toBe(true);
    expect(
      isStalePersistentCallback({
        sessionEnabled: false,
        sessionGeneration: 1,
        expectedGeneration: 1,
        sessionStatus: "continuing",
      }),
    ).toBe(true);
    expect(
      isStalePersistentCallback({
        sessionEnabled: true,
        sessionGeneration: 1,
        expectedGeneration: 1,
        sessionStatus: "paused",
      }),
    ).toBe(true);
    expect(
      isStalePersistentCallback({
        sessionEnabled: true,
        sessionGeneration: 1,
        expectedGeneration: 1,
        sessionStatus: "continuing",
        expectedIteration: 2,
        sessionIteration: 3,
      }),
    ).toBe(true);
    expect(
      isStalePersistentCallback({
        sessionEnabled: true,
        sessionGeneration: 1,
        expectedGeneration: 1,
        sessionStatus: "continuing",
        expectedIteration: 3,
        sessionIteration: 3,
      }),
    ).toBe(false);
  });
  it("preempts stale persistence for new user runs", async () => {
    const { shouldPreemptPersistentRunForUserMessage } = await import("./persistentModePolicy.ts");
    expect(
      shouldPreemptPersistentRunForUserMessage({
        sessionEnabled: true,
        sessionStatus: "continuing",
        incomingRunId: "r2",
        trackedRunId: "r1",
      }),
    ).toBe(true);
    expect(
      shouldPreemptPersistentRunForUserMessage({
        sessionEnabled: true,
        sessionStatus: "running",
        incomingRunId: "r1",
        trackedRunId: "r1",
      }),
    ).toBe(false);
    expect(
      shouldPreemptPersistentRunForUserMessage({
        sessionEnabled: false,
        sessionStatus: "continuing",
        incomingRunId: "r2",
        trackedRunId: "r1",
      }),
    ).toBe(false);
    expect(
      shouldPreemptPersistentRunForUserMessage({
        sessionEnabled: true,
        sessionStatus: "paused",
        incomingRunId: "r2",
        trackedRunId: "r1",
      }),
    ).toBe(false);
  });
  it("covers restart recovery, stale callbacks, duplicate-completion guard inputs, user priority, and duration guardrails", async () => {
    const {
      isStalePersistentCallback,
      shouldPreemptPersistentRunForUserMessage,
      shouldRecoverSessionAsPaused,
      isRuntimeLimitReached,
      decidePersistentTurnAction,
    } = await import("./persistentModePolicy.ts");
    // restart recovery: active session becomes paused on restart
    expect(shouldRecoverSessionAsPaused(makeSession({ status: "continuing" }))).toBe(true);
    expect(shouldRecoverSessionAsPaused(makeSession({ status: "waiting_for_approval" }))).toBe(
      true,
    );

    // cancellation race / stale callback
    expect(
      isStalePersistentCallback({
        sessionEnabled: true,
        sessionGeneration: 5,
        expectedGeneration: 4,
        sessionStatus: "continuing",
        expectedIteration: 2,
        sessionIteration: 2,
      }),
    ).toBe(true);
    expect(
      isStalePersistentCallback({
        sessionEnabled: true,
        sessionGeneration: 5,
        expectedGeneration: 5,
        sessionStatus: "cancelled",
        expectedIteration: 2,
        sessionIteration: 2,
      }),
    ).toBe(true);

    // duplicate completion event / stale run: different iteration means stale
    expect(
      isStalePersistentCallback({
        sessionEnabled: true,
        sessionGeneration: 2,
        expectedGeneration: 2,
        sessionStatus: "continuing",
        expectedIteration: 1,
        sessionIteration: 2,
      }),
    ).toBe(true);

    // user-message priority
    expect(
      shouldPreemptPersistentRunForUserMessage({
        sessionEnabled: true,
        sessionStatus: "continuing",
        incomingRunId: "run-new-user",
        trackedRunId: "run-old-cont",
      }),
    ).toBe(true);

    // duration guardrail
    const limited = makeSession({
      config: { ...makeSession().config, enabled: true, maxRuntimeMs: 1000 },
      activeElapsedMs: 1000,
      activeStartedAt: null,
    });
    expect(isRuntimeLimitReached(limited, Date.parse("2026-12-20T12:00:00.000Z"))).toBe(true);
    expect(
      decidePersistentTurnAction({
        outcome: {
          signal: "continue",
          updatedPlan: [],
          blockerReason: null,
          verificationSummary: null,
          summary: "x",
          statusSource: "xml_tag",
          malformedStatus: false,
        },
        hasIndependentWork: true,
        verifyBeforeComplete: false,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: true,
        stagnated: false,
      }).action,
    ).toBe("runtime_limit_reached");
  });
  it("builds progress evidence fingerprint from git and non-git signals", async () => {
    const { buildProgressEvidenceFingerprint } = await import("./persistentModePolicy.ts");
    const a = buildProgressEvidenceFingerprint({
      outputHash: "o1",
      planCompletedCount: 1,
      planTotalCount: 3,
      verificationSummary: null,
      git: { head: "abc", staged: "", unstaged: "diff1", untrackedCount: 0 },
    });
    const b = buildProgressEvidenceFingerprint({
      outputHash: "o1",
      planCompletedCount: 1,
      planTotalCount: 3,
      verificationSummary: null,
      git: { head: "abc", staged: "", unstaged: "diff2", untrackedCount: 0 },
    });
    const c = buildProgressEvidenceFingerprint({
      outputHash: "o1",
      planCompletedCount: 2,
      planTotalCount: 3,
      verificationSummary: null,
      git: { head: "abc", staged: "", unstaged: "diff1", untrackedCount: 0 },
    });
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });
  it("treats different goal revision as different continuation fingerprint", async () => {
    const { computeContinuationFingerprint } = await import("./persistentModePolicy.ts");
    const a = computeContinuationFingerprint({
      objective: "Goal A",
      remainingTitles: ["step1"],
      lastError: null,
      verificationSummary: null,
      status: "continue",
    });
    const b = computeContinuationFingerprint({
      objective: "Goal B",
      remainingTitles: ["step1"],
      lastError: null,
      verificationSummary: null,
      status: "continue",
    });
    expect(a).not.toBe(b);
  });
  it("requires verification evidence before completion when configured", async () => {
    const { decidePersistentTurnAction } = await import("./persistentModePolicy.ts");
    const outcome = {
      signal: "complete" as const,
      updatedPlan: [],
      blockerReason: null,
      verificationSummary: null,
      summary: "done",
      statusSource: "xml_tag" as const,
      malformedStatus: false,
    };
    expect(
      decidePersistentTurnAction({
        outcome,
        hasIndependentWork: false,
        verifyBeforeComplete: true,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: false,
        stagnated: false,
      }).action,
    ).toBe("verify");
    expect(
      decidePersistentTurnAction({
        outcome,
        hasIndependentWork: false,
        verifyBeforeComplete: true,
        alreadyVerified: true,
        hasVerificationEvidence: false,
        runtimeLimitReached: false,
        stagnated: false,
      }).action,
    ).toBe("verify");
    expect(
      decidePersistentTurnAction({
        outcome: { ...outcome, verificationSummary: "tests passed" },
        hasIndependentWork: false,
        verifyBeforeComplete: true,
        alreadyVerified: true,
        hasVerificationEvidence: true,
        runtimeLimitReached: false,
        stagnated: false,
      }).action,
    ).toBe("complete");
  });

  it("treats malformed/missing terminal status as continue, not completion", async () => {
    const { decidePersistentTurnAction } = await import("./persistentModePolicy.ts");
    const malformed = {
      signal: "continue" as const,
      updatedPlan: [],
      blockerReason: null,
      verificationSummary: null,
      summary: "x",
      statusSource: "none" as const,
      malformedStatus: true,
    };
    expect(
      decidePersistentTurnAction({
        outcome: malformed,
        hasIndependentWork: true,
        verifyBeforeComplete: false,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: false,
        stagnated: false,
      }),
    ).toEqual({ action: "continue", reason: "malformed_status" });
    const missing = { ...malformed, malformedStatus: false };
    expect(
      decidePersistentTurnAction({
        outcome: missing,
        hasIndependentWork: true,
        verifyBeforeComplete: false,
        alreadyVerified: false,
        hasVerificationEvidence: false,
        runtimeLimitReached: false,
        stagnated: false,
      }),
    ).toEqual({ action: "continue", reason: "missing_terminal_status" });
  });
});
