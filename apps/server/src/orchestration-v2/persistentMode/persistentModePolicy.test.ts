import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_PERSISTENT_MODE_CONFIG,
  IsoDateTime,
  ThreadId,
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
    expect(contPrompt).toContain(PERSISTENT_STATUS_COMPLETE_MARKER);

    const verifyPrompt = buildPersistentVerificationPrompt(session);
    expect(verifyPrompt).toContain("Verification Pass");
    expect(verifyPrompt).toContain("All tests pass");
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
});
