# Persistent Mode V2 and API cost tracking

## Acceptance checklist

### Persistent Mode V2

- [~] Lifecycle, preemption, cancellation, pause/resume, recovery, and stale-event safety
  - Existing V2 service already handles watchdog/retry/recovery/stale generation checks, runtime-limit enforcement, approval waits, restart recovery (paused), and user-message preemption. Not fully re-verified end-to-end across all providers in this run.
- [~] Execution-scoped mode state; no accumulated internal continuation messages
  - Removed deactivation transcript dispatch (previous agent, kept). Continuation/verification prompts compacted to delta state (no repeated full boilerplate; capped). Continuations still dispatch as internal server messages (`message:persistent-continue:*`) because the orchestrator/adapter path currently requires message dispatch; this is smaller but not a true harness-native transient instruction channel.
- [x] Render-boundary filtering prevents internal-message flicker
  - Web session-logic now filters persistent continuation messages by ID prefix and by `<!-- persistence:origin=persistence` marker (covers hydration/stream projection path used by chat timeline).
- [~] Early completion, deterministic verification gating, and bounded stall recovery
  - Existing deterministic policy handles DONE/CONTINUE/BLOCKED parsing, malformed status, stagnation pause, verify-before-complete, and bounded retry/recovery. Needs broader live verification.
- [~] Durable objective/plan/evidence state and first-time warning
  - Session state is durable in SQLite store (`persistent_mode_sessions`). First-time enable warning dialog added in web (acknowledged via localStorage key `t3code.persistentMode.warningAcknowledged.v1`); cancel leaves disabled; settings page shows risk note.
- [ ] Usage dashboard statistics for active time and session outcomes
  - Not implemented in this run (requires new durable stats aggregation + UI section).

### Estimated API cost

- [~] Per-response cost and accessible breakdown from actual recorded usage
  - Added cost fields to `TurnTokenUsage` (contract) and compute estimated API-equivalent cost in Codex/Claude turn-usage finalization using the existing LiteLLM rate-table pricing (`usagePricing.ts` current-rate holder). Web timeline now carries `turnTokenUsage` from provider turns and renders a per-assistant-response cost badge with accessible tooltip (model, input/cached/cache-creation/output/reasoning tokens, estimate, pricing source, completeness). Unknown pricing shows "Cost unknown" (not $0). Still needs screenshot/DOM verification in running app and broader end-to-end provider-event proof.
- [~] Whole-chat cost across model/provider/account changes
  - Sidebar thread hover tooltip now shows aggregated estimated API-equivalent cost and token totals (input/output/total) from provider-turn turnTokenUsage, with partial-data warning when pricing/usage is missing. Still needs mixed-provider/model/account coverage tests, actual-charge separation, and screenshot/DOM verification.
- [~] Configurable/versioned provider-specific pricing with provenance
  - Existing server usage pricing registry exists (`apps/server/src/usage/usagePricing.ts`, LiteLLM-based) and usage dashboard already shows aggregate cost from transcript scans. Added `estimateTurnTokenCostUsd` helper and optional cost fields on `OrchestrationV2ProviderTurnTokenUsage` (`estimatedCostUsd`, `costSource`, `pricingModel`, `pricingVersion`). End-to-end per-response/sidebar/dashboard wiring, durable inference accounting table, dedupe/idempotency, and historical backfill remain incomplete.
- [~] Idempotent usage normalization and attribution; missing data remains unknown
  - Existing provider-turn rows (`orchestration_v2_projection_provider_turns`, keyed by `provider_turn_id`) already durably store merged `turnTokenUsage` (including cost fields added in this run) with idempotent upsert; this is the current durable source. A separate `inference_usage_records` table was prototyped but reverted after it broke ProjectionStore stat-instrumented tests (node:sqlite replay path). Next step: add a read-side aggregation over existing provider-turn records (or a compatible write path) for explicit attribution fields (provider/account/environment/persistent session/pricing snapshot).
- [ ] Usage dashboard cost summaries and honest historical coverage

### Workspace correctness

- [~] Identify cause of mismatched workspace reports with evidence
  - Evidence from code: thread launch stores `worktreePath` (ThreadLaunchService) and turn start resolves cwd as `thread.worktreePath ?? project.workspaceRoot` (ProviderTurnStartService); web/WS also resolve cwd as `thread.worktreePath ?? project.workspaceRoot` in many places. This is intentional for worktree isolation. Reports of "wrong workspace" likely come from contexts where project root is shown while execution correctly uses worktree (or vice versa) or from resumed sessions missing expected worktree metadata; no code change made without a reproducer.
- [ ] Fix unintended launch/resume mismatches while preserving worktree isolation

### Verification and delivery

- [x] Persistent Mode service and policy tests pass after removing disabled-mode transcript dispatch (22 tests)
- [x] Session-logic web tests pass after internal-message filter hardening (41 tests)
- [ ] Relevant contract, web, and accounting tests and typechecks pass
- [ ] UI regression checks and screenshots captured
- [~] Documentation updated; final diff reviewed
  - TASKS.md updated. No new user-facing docs added.
- [ ] Verified commits pushed to itsfyze/t3code:feat/persistent-mode

## Work log

- 2026-12-22: Confirmed checkout `C:/Users/dominic/Documents/Codex/t3-persistent`, branch `feat/persistent-mode`, remote fork=`https://github.com/itsfyze/t3code.git`. Existing dirty file preserved: `apps/server/src/orchestration-v2/persistentMode/PersistentModeService.ts`. Existing untracked `outputs/` preserved.
- 2026-12-22: Removed the deactivation directive dispatch from `PersistentModeService`; disabling no longer appends a mode-control message to provider history. The service now refuses all internal continuation dispatches when disabled. Verified with `pnpm exec vp test run apps/server/src/orchestration-v2/persistentMode/PersistentModeService.test.ts apps/server/src/orchestration-v2/persistentMode/persistentModePolicy.test.ts` (2 files, 22 tests).
- 2026-12-22: Hardened web internal-message filtering in `apps/web/src/session-logic.ts` to hide persistent continuation messages by ID prefix or `<!-- persistence:origin=persistence` marker (reduces flicker/render leakage). Verified with `pnpm exec vp test run apps/web/src/session-logic.test.ts` (1 file, 41 tests).
- 2026-12-22: Compacted persistent continuation/verification prompt builders in `persistentModePolicy.ts` to delta-state prompts (smaller, less repetitive; keeps objective/status tags/verification markers). Existing policy/service tests still pass.
- 2026-12-22: Added first-time Persistent Mode warning confirmation dialog in `apps/web/src/components/chat/PersistentModePill.tsx` with purple infinity icon, risk copy, max-allowance note, acknowledgment checkbox, cancel/enable actions, and localStorage-persisted acknowledgement. Added accessible risk note to `PersistentModeDefaultsSettings.tsx`.
- 2026-12-22: Investigated workspace correctness (code evidence only). Launch uses selected project/worktree; turn start uses thread worktreePath fallback to project root. No unintended mismatch fix applied without reproducer; worktree isolation preserved.
- 2026-12-22 (this run): Milestone A vertical slice started. Added `TurnTokenUsage` cost fields (`estimatedCostUsd/costSource/pricingModel/pricingVersion`) in contracts; compute cost in Codex/Claude turn-usage finalization via existing LiteLLM rate-table pricing (`apps/server/src/usage/usagePricing.ts`) with a current-rate holder updated by `UsageService`. Web now carries provider-turn `turnTokenUsage` into timeline messages and renders an assistant footer cost badge + accessible tooltip (model, tokens, estimate, pricing source, completeness); unknown pricing renders as "Cost unknown" (not $0). Verified: `pnpm exec vp test run apps/server/src/provider/TurnTokenUsage.test.ts apps/server/src/usage/usagePricing.test.ts` (2 files, 27 tests passed) and `pnpm exec vp test run apps/web/src/session-logic.test.ts` (1 file, 41 tests passed). Still pending: running-app/DOM screenshot evidence, broader typecheck/lint/build, and full durable accounting/dashboard/sidebar aggregation.
- 2026-12-22 (this run): Milestone D partial slice. Extended sidebar thread hover tooltip (`SidebarThreadRow.tsx`) with aggregated estimated API-equivalent cost and token totals from projected provider turns, plus partial-data warning. Not yet verified by screenshot/DOM or mixed-provider tests.

## Remaining / blockers

- No live Codex/Claude/OpenCode persistent-mode runtime verification in this run.
- Cost per-response/whole-chat/registry versioning/dashboard cost sections not fully implemented.
- Persistent-mode usage statistics not implemented.
- Workspace mismatch needs a concrete failing repro to change safely.
- Did not run full repo typecheck/lint/build due execution-budget limits; only targeted tests above were run.
