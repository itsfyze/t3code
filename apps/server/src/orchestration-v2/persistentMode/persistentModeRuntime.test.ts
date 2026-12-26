import { describe, expect, it } from "vite-plus/test";

import {
  decidePersistentTurnAction,
  evaluatePersistentTurnOutcome,
} from "./persistentModePolicy.ts";

describe("persistentModeRuntime completion gating", () => {
  it("completes immediately when DONE is signaled and no verification required", () => {
    const outcome = evaluatePersistentTurnOutcome(
      "<persistence_status>DONE</persistence_status>\nAll done.",
      [],
    );
    const decision = decidePersistentTurnAction({
      outcome,
      hasIndependentWork: false,
      verifyBeforeComplete: false,
      alreadyVerified: false,
      hasVerificationEvidence: false,
      runtimeLimitReached: false,
      stagnated: false,
    });
    expect(decision.action).toBe("complete");
  });

  it("gates completion on verification when configured", () => {
    const outcome = evaluatePersistentTurnOutcome(
      "<persistence_status>DONE</persistence_status>",
      [],
    );
    const needsVerify = decidePersistentTurnAction({
      outcome,
      hasIndependentWork: false,
      verifyBeforeComplete: true,
      alreadyVerified: false,
      hasVerificationEvidence: false,
      runtimeLimitReached: false,
      stagnated: false,
    });
    expect(needsVerify.action).toBe("verify");

    const verified = decidePersistentTurnAction({
      outcome,
      hasIndependentWork: false,
      verifyBeforeComplete: true,
      alreadyVerified: true,
      hasVerificationEvidence: true,
      runtimeLimitReached: false,
      stagnated: false,
    });
    expect(verified.action).toBe("complete");
  });

  it("does not continue after completion just because duration remains (unlimited/max-duration not a target)", () => {
    const outcome = evaluatePersistentTurnOutcome(
      "<persistence_status>DONE</persistence_status>",
      [],
    );
    const decision = decidePersistentTurnAction({
      outcome,
      hasIndependentWork: true,
      verifyBeforeComplete: false,
      alreadyVerified: false,
      hasVerificationEvidence: false,
      runtimeLimitReached: false, // unlimited/no limit reached
      stagnated: false,
    });
    expect(decision.action).toBe("complete");
  });

  it("treats duplicate/stale completion as normal completion decision (idempotent caller handles run id)", () => {
    const outcome = evaluatePersistentTurnOutcome(
      "<persistence_status>DONE</persistence_status>",
      [],
    );
    const d1 = decidePersistentTurnAction({
      outcome,
      hasIndependentWork: false,
      verifyBeforeComplete: false,
      alreadyVerified: false,
      hasVerificationEvidence: false,
      runtimeLimitReached: false,
      stagnated: false,
    });
    const d2 = decidePersistentTurnAction({
      outcome,
      hasIndependentWork: false,
      verifyBeforeComplete: false,
      alreadyVerified: false,
      hasVerificationEvidence: false,
      runtimeLimitReached: false,
      stagnated: false,
    });
    expect(d1).toEqual(d2);
  });
});
