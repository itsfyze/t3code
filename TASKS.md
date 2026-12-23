# Persistent Mode V2 and API cost tracking

## Acceptance checklist

### Persistent Mode V2

- [~] Lifecycle, preemption, cancellation, pause/resume, recovery, and stale-event safety
  - Existing V2 service already handles watchdog/retry/recovery/stale generation checks, runtime-limit enforcement, approval waits, restart recovery (paused), and user-message preemption. Not fully re-verified end-to-end across all providers in this run.
- [~] Execution-scoped mode state; no accumulated internal continuation messages
  - Removed deactivation transcript dispatch (previous agent, kept). Continuation/verification prompts compacted to delta state (no repeated full boilerplate; capped) and now explicitly state duration is a maximum allowance, not a target / finish early. Continuations still dispatch as internal server messages (`message:persistent-continue:*`) because the orchestrator/adapter path currently requires message dispatch; this is smaller but not a true harness-native transient instruction channel. Web filters continuation messages by id/persistence marker. Dispatch now requires matching session generation and rejects disabled/paused/terminal targets to prevent stale continuation dispatch after disable/revision. User-message preemption and goal revision now cancel queued persistent-continuation runs/timers (`interruptActiveRun` + timer clear) in addition to generation bump. Verified by policy+service tests on Node 26 (PersistentModeService.test.ts now 3 tests including disable-prevents-stale-continuation and goal-revision-interrupts) and server/web typechecks pass.

- Provider capabilities / fallback (evidence):
  - Capability contract exposes native continuation/steering signals (`supportsActiveSteering`, `supportsSteeringByInterruptRestart`, `supportsQueuedMessages`, `supportsNativeResume`, `supportsNativeGoals`, `emitsTurnCompleted`) in `packages/contracts/src/orchestrationV2.ts`; registry exposes adapter capabilities (`ProviderAdapterRegistry.ts`).
  - PersistentModeService currently uses the strongest available engine-level fallback: internal marked `message.dispatch` continuations (`creationSource=server`, persistence marker, generation guard) plus timer/run cancellation and stale-generation checks. It now pauses (instead of dispatching) when provider compatibility reports continuation unsupported. It does **not** yet call provider-native steering/resume/goal APIs directly; this remains a documented limitation requiring adapter-specific integration and live-provider verification.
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
  - Existing server usage pricing registry exists (`apps/server/src/usage/usagePricing.ts`, LiteLLM-based) and usage dashboard already shows aggregate cost from transcript scans. Added `estimateTurnTokenCostUsd` helper and optional cost fields on `OrchestrationV2ProviderTurnTokenUsage` (`estimatedCostUsd`, `costSource`, `pricingModel`, `pricingVersion`). Turn-cost estimates now stamp `pricingVersion` from UsageService LiteLLM rate state (`3724992174`). Full versioned snapshot table/aliases/provider-reported-charge ingestion/free-local/subscription semantics and historical backfill remain incomplete.
- [~] Idempotent usage normalization and attribution; missing data remains unknown
  - Existing provider-turn rows (`orchestration_v2_projection_provider_turns`, keyed by `provider_turn_id`) durably store merged `turnTokenUsage` with idempotent upsert; this is the durable source. Added read-side durable accounting query (`apps/server/src/usage/durableUsageDb.ts`) + normalization/aggregation (`durableUsageAccounting.ts`) over provider_turns joined to provider_threads/threads; dedupes by `provider_turn_id` and reports unknown/missing data explicitly. Attribution available: provider/model/thread/provider thread/account(provider instance id where present)/runtime-mode-derived persistent-vs-normal classification; environment and persistent-mode session id are unknown/null when schema has no value. Actual reported provider charges are not available and remain unknown/null (not conflated with estimates).
- [~] Usage dashboard cost summaries and honest historical coverage
  - Existing Usage dashboard now receives `durableInference` (UsageSummary optional field) and renders durable inference accounting: today / last 7 days / last 30 days / all-time estimated totals, provider/account/model/environment breakdowns (all-time), persistent-vs-normal-vs-unknown split, estimated-vs-actual-reported(unavailable)-vs-unknown separation, and data-completeness counters. This is a real DB-backed read path (not a mock). Still pending: screenshot/DOM capture in running app, stronger environment attribution where schema supports it, and actual reported-charge ingestion when available.

### Workspace correctness

- [~] Identify cause of mismatched workspace reports with evidence
  - Evidence from code: thread launch stores `worktreePath` (ThreadLaunchService) and turn start resolves cwd as `thread.worktreePath ?? project.workspaceRoot` (ProviderTurnStartService); web/WS also resolve cwd as `thread.worktreePath ?? project.workspaceRoot` in many places. This is intentional for worktree isolation. Reports of "wrong workspace" likely come from contexts where project root is shown while execution correctly uses worktree (or vice versa) or from resumed sessions missing expected worktree metadata; no code change made without a reproducer.
- [ ] Fix unintended launch/resume mismatches while preserving worktree isolation

### Verification and delivery

- [x] Persistent Mode service and policy tests pass after removing disabled-mode transcript dispatch (22 tests)
- [x] Session-logic web tests pass after internal-message filter hardening (41 tests)
- [~] Relevant contract, web, and accounting tests and typechecks pass
  - Evidence (Node 26.14.0 portable, local PATH only): `effect-tsgo tsc --noEmit -p apps/server/tsconfig.json` PASS; `effect-tsgo tsc --noEmit -p apps/web/tsconfig.json` PASS; `pnpm --config.engine-strict=false --filter @t3tools/web build` PASS; targeted usage/pricing/turn tests PASS (30) + durable accounting PASS (4) + persistent mode policy/service PASS (22). Full `vp check`/lint wrapper works as `effect-tsgo vp check` (plugin load issue resolved by using wrapper); full check still reports unrelated formatting in untracked `outputs/` and some pre-existing files.
- [ ] UI regression checks and screenshots captured (no running app/browser; web build compiled dashboard section)
- [~] Documentation updated; final diff reviewed
  - TASKS.md updated with env/check evidence. No new user-facing docs added.
- [x] Verified commits pushed to itsfyze/t3code:feat/persistent-mode (`7f1dc2e18f`, then follow-ups)

## Work log

- 2026-12-22: Confirmed checkout `C:/Users/dominic/Documents/Codex/t3-persistent`, branch `feat/persistent-mode`, remote fork=`https://github.com/itsfyze/t3code.git`. Existing dirty file preserved: `apps/server/src/orchestration-v2/persistentMode/PersistentModeService.ts`. Existing untracked `outputs/` preserved.
- 2026-12-22: Removed the deactivation directive dispatch from `PersistentModeService`; disabling no longer appends a mode-control message to provider history. The service now refuses all internal continuation dispatches when disabled. Verified with `pnpm exec vp test run apps/server/src/orchestration-v2/persistentMode/PersistentModeService.test.ts apps/server/src/orchestration-v2/persistentMode/persistentModePolicy.test.ts` (2 files, 22 tests).
- 2026-12-22: Hardened web internal-message filtering in `apps/web/src/session-logic.ts` to hide persistent continuation messages by ID prefix or `<!-- persistence:origin=persistence` marker (reduces flicker/render leakage). Verified with `pnpm exec vp test run apps/web/src/session-logic.test.ts` (1 file, 41 tests).
- 2026-12-22: Compacted persistent continuation/verification prompt builders in `persistentModePolicy.ts` to delta-state prompts (smaller, less repetitive; keeps objective/status tags/verification markers). Existing policy/service tests still pass.
- 2026-12-22: Added first-time Persistent Mode warning confirmation dialog in `apps/web/src/components/chat/PersistentModePill.tsx` with purple infinity icon, risk copy, max-allowance note, acknowledgment checkbox, cancel/enable actions, and localStorage-persisted acknowledgement. Added accessible risk note to `PersistentModeDefaultsSettings.tsx`.
- 2026-12-22: Investigated workspace correctness (code evidence only). Launch uses selected project/worktree; turn start uses thread worktreePath fallback to project root. No unintended mismatch fix applied without reproducer; worktree isolation preserved.
- 2026-12-22 (this run): Milestone A vertical slice started. Added `TurnTokenUsage` cost fields (`estimatedCostUsd/costSource/pricingModel/pricingVersion`) in contracts; compute cost in Codex/Claude turn-usage finalization via existing LiteLLM rate-table pricing (`apps/server/src/usage/usagePricing.ts`) with a current-rate holder updated by `UsageService`. Web now carries provider-turn `turnTokenUsage` into timeline messages and renders an assistant footer cost badge + accessible tooltip (model, tokens, estimate, pricing source, completeness); unknown pricing renders as "Cost unknown" (not $0). Verified: `pnpm exec vp test run apps/server/src/provider/TurnTokenUsage.test.ts apps/server/src/usage/usagePricing.test.ts` (2 files, 27 tests passed) and `pnpm exec vp test run apps/web/src/session-logic.test.ts` (1 file, 41 tests passed). Still pending: running-app/DOM screenshot evidence, broader typecheck/lint/build, and full durable accounting/dashboard/sidebar aggregation.
- 2026-12-22 (this run): Milestone D partial slice. Extended sidebar thread hover tooltip (`SidebarThreadRow.tsx`) with aggregated estimated API-equivalent cost and token totals from projected provider turns, plus partial-data warning. Not yet verified by screenshot/DOM or mixed-provider tests.
- 2026-12-22 (this run, B/C/E): Added durable inference accounting read path over existing `orchestration_v2_projection_provider_turns` (no new write path / no ProjectionStore write changes). New files: `apps/server/src/usage/durableUsageAccounting.ts` (normalization + dedupe by provider_turn_id/inferenceId + totals/breakdowns) and `apps/server/src/usage/durableUsageDb.ts` (SQL read joins provider_turns/provider_threads/threads; extracts stored turnTokenUsage, pricingVersion, provider/model/account(runtime instance id), runtimeMode). Wired into existing Usage RPC (`server.getUsageSummary`) in `apps/server/src/ws.ts` as optional `durableInference` (additive contract field in `packages/contracts/src/usage.ts`). Usage dashboard (`apps/web/src/components/usage/UsagePage.tsx`) now renders durable totals for today/7 days/30 days/all-time, provider/account/model/environment breakdowns, persistent-vs-normal-vs-unknown split, estimated-vs-actual-reported(unavailable)-vs-unknown separation, and data-completeness counters. Historical estimates are read from stored turn payloads (not recomputed). Verification: `pnpm exec vp test run apps/server/src/usage/durableUsageAccounting.test.ts` (1 file, 3 tests passed); `pnpm exec vp test run apps/server/src/usage/usagePricing.test.ts apps/server/src/usage/durableUsageAccounting.test.ts apps/server/src/provider/TurnTokenUsage.test.ts` (3 files, 30 tests passed); `pnpm --config.engine-strict=false --filter @t3tools/web build` passed. ProjectionStore.test.ts on committed baseline still fails in this environment (9 failed / 67 passed) with `statement.stat is not a function`; Node is v24.24.0 but repo engine requires 26.14.0 (evidence only; not treated as caused by this change). Server `vp check` formatting fixed; lint could not start due local config/plugin issue (`Unknown plugin: 'effecttsgo'`) before analysis. No dashboard screenshot captured (no running app/browser automation in this run); web DOM component compiled in production build.

## Persistent Mode statistics (this run)

- [x] Durable session accounting persistence (additive)
  - Added migration `175_PersistentModeStats.ts` (table `persistent_mode_session_stats`, keyed by `session_id`) and registered in `apps/server/src/persistence/Migrations.ts`.
  - Extended `PersistentModeStore` with `upsertStats`/`listStats`; `PersistentModeService.publish()` upserts stats idempotently on every publish (same session id => update, no duplicate row inflation).
  - Stats row stores durable active elapsed ms, status, started/ended timestamps, continuation count (iteration), retry count (consecutive failures), recovery attempts, and available provider/account/model metadata. Token/cost per-session attribution fields exist but are nullable/unavailable when source metadata is not linked.
- [x] Usage dashboard integration (existing Usage page)
  - Added additive contract field `UsageSummary.persistentMode` (`PersistentModeDashboardStats`) in `packages/contracts/src/usage.ts`.
  - `server.getUsageSummary` now reads persistent stats via `apps/server/src/usage/persistentModeUsageStats.ts` (SQL read, all-time table; no 90-day window limit) and returns them alongside existing durable inference accounting.
  - `apps/web/src/components/usage/UsagePage.tsx` renders a Persistent mode section with today/7d/30d/all-time windows: active working time, session outcomes (completed/cancelled/failed/blocked/interrupted), total sessions, avg/longest duration, continuations/retries/recoveries. Also shows normal-vs-persistent-vs-unknown token/cost comparison from durable inference when available and points to provider/account/model/environment breakdowns below.
- [x] Accounting/UI regression tests and checks
  - `PersistentModeService.test.ts` includes "persists durable stats rows idempotently by session id" (PASS, 5 tests total in file).
  - Existing persistent mode policy/runtime tests PASS (25).
  - `effect-tsgo tsc --noEmit -p apps/server/tsconfig.json` PASS.
  - `effect-tsgo tsc --noEmit -p apps/web/tsconfig.json` PASS.
  - `pnpm --config.engine-strict=false --filter @t3tools/web build` PASS.
- [~] Limitations / not fully proven
  - Active time uses `activeElapsedMs` accumulated by PersistentModeService (excludes paused/wait transitions where service clears active start); this is code-evidence based, not a runtime stopwatch trace capture.
  - Per-session token/cost/provider/account/model/environment attribution is limited because provider-turn rows are not linked by persistent session id; dashboard shows global durable inference breakdowns/comparison and marks session-level attribution unavailable.
  - No running-app screenshot/DOM capture in this environment (web build compiled). Activation warning was implemented in prior run; not re-verified by screenshot here.
  - Actual provider-reported charges remain unavailable (separated as unavailable/null).

## Remaining / blockers

- No live Codex/Claude/OpenCode persistent-mode runtime verification in this run.
- B/C/E partial: durable provider-turn accounting is wired into existing Usage RPC/dashboard with dedupe by `provider_turn_id`, period totals/breakdowns, persistent-vs-normal split, and unknown/partial indicators. Still incomplete for full DoD: actual provider-reported charge ingestion (no source in stored data; field separated), environment/persistent-session attribution when schema lacks explicit fields, full immutable pricing-snapshot/backfill/alias/provenance semantics, and runtime screenshot/DOM capture.
- Persistent-mode usage statistics: durable session/outcome/active-time/continuation-retry-recovery stats implemented and rendered in Usage dashboard (see section above). Remaining gaps: per-session token/cost/provider/account/model/environment attribution linkage, runtime screenshot/DOM evidence, and actual reported charge ingestion.
- Workspace mismatch needs a concrete failing repro to change safely.
- ProjectionStore tests: `pnpm exec vp test run apps/server/src/orchestration-v2/ProjectionStore.test.ts` fails on current committed baseline in this environment (1 file, 9 failed / 67 passed). All 9 failures are `TypeError: statement.stat is not a function` in stat-instrumented tests (node:sqlite). Evidence: Node v24.24.0, repo `package.json` engine requires 26.14.0. Not treated as caused by this run's changes (no ProjectionStore code touched); runtime mismatch is evidenced but root cause should be confirmed on supported Node before changing code.
- Full server typecheck/lint not fully green in this environment: formatting fixed, but lint could not start due `Unknown plugin: 'effecttsgo'` in local config/runtime. Web production build passed. Targeted accounting/pricing/turn-usage tests passed.
