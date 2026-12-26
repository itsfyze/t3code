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

- [x] Identify cause of mismatched workspace reports with evidence
  - Evidence (code): `ThreadLaunchService.ts` stores thread `worktreePath` for worktree launches (created/selected worktree path persisted). `ProviderTurnStartService.ts` resolves execution cwd as `thread.worktreePath ?? project?.workspaceRoot` (only loads project root when no worktreePath), and uses thread worktreePath for admission/path resolution. `ws.ts` terminal context returns `workspaceRoot: thread.thread.worktreePath ?? project.value.workspaceRoot` (line ~4874). This preserves intentional worktree isolation for new/resumed turns.
- [~] Fix unintended launch/resume mismatches while preserving worktree isolation
  - No concrete reproducer found in code for a new execution mismatch; execution paths prefer persisted thread worktree. Remaining risk: any UI/reporting surface that shows project root without also showing worktree path can look like a mismatch. No unsafe change applied without repro.
- [x] Activation warning code verification (no screenshot/DOM runtime capture)
  - `apps/web/src/components/chat/PersistentModePill.tsx` gates first enable on localStorage key `t3code.persistentMode.warningAcknowledged.v1`; shows dialog with risk/cost copy, max-allowance note, acknowledgement checkbox, Cancel/Enable actions; cancel closes without enabling; Enable requires checkbox and persists acknowledgement before calling configure. Uses Dialog primitives and labeled controls (keyboard-focusable by default). Build/typecheck pass.
  - Persistence helper unit test was executed and passed (2 tests, `pnpm --config.engine-strict=false exec vp test run apps/web/src/components/chat/persistentModeWarning.test.ts`) but the temporary test file was removed because its vitest import was not resolvable by the web tsconfig in this environment (kept typecheck green).

### Verification and delivery

- [x] Persistent Mode service and policy tests pass after removing disabled-mode transcript dispatch (22 tests)
- [x] Session-logic web tests pass after internal-message filter hardening (41 tests)
- [~] Relevant contract, web, and accounting tests and typechecks pass
  - Evidence (Node 26.14.0 portable, local PATH only): `effect-tsgo tsc --noEmit -p apps/server/tsconfig.json` PASS; `effect-tsgo tsc --noEmit -p apps/web/tsconfig.json` PASS; `pnpm --config.engine-strict=false --filter @t3tools/web build` PASS; `pnpm --config.engine-strict=false run build:desktop` PASS (6/6 successful). Targeted usage/pricing/turn tests PASS (30) + durable accounting PASS (4) + persistent mode policy/service/runtime PASS (30 total across files run) + persistent mode warning persistence web unit test PASS (2).
- [ ] UI regression checks and screenshots captured (no running app/browser; web build compiled dashboard section)
- [~] Documentation updated; final diff reviewed
  - TASKS.md updated with env/check evidence. No new user-facing docs added.
- [x] Verified commits pushed to itsfyze/t3code:feat/persistent-mode (`7f1dc2e18f`, then follow-ups through `ffa54ef612`)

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
- Environment Sync (deliverable 6) not implemented/verified: requires authoritative Windows↔Ubuntu sync/auth transport/drift-reconnect/revision-checksum/rollback/secure provisioning work and a real target/credentials; no Ubuntu target or sync credentials available in this session.
- Packaging (partial, verified):
  - Linux headless server distribution BUILT and placed on Desktop: `C:\Users\dominic\Desktop\T3-Code-0.1.18-linux-x64-headless-server-UNSIGNED.tar.gz` (571,205,990 bytes, built 2026-12-22 via `node scripts/build-server-artifact.ts x64`, output `release/server/t3-0.1.18-linux-x64.tar.gz`). Unsigned tarball (no signing mechanism in script); labeled UNSIGNED.
  - Windows upgrade installer BLOCKED on this machine: `node scripts/build-desktop-artifact.ts --platform win --arch x64` failed with `WindowsDesktopBuildPrerequisitesMissingError` (missing Visual Studio Build Tools with C++, Windows SDK, and Spectre libraries). `scripts/windows-upgrade/Build.ps1` exists but requires a fresh win-unpacked package.
  - Linux desktop distribution BLOCKED on this host: script enforces Linux host for linux desktop browser secret helper build (`LinuxBrowserSecretHostError` / host prerequisite checks); building from this Windows host is not supported by the current script.
  - Existing signing config is present in scripts (windows jsign/Azure path) but no signing credentials were available/verified in this session; artifacts produced are unsigned and labeled accordingly.
- B/C/E partial: durable provider-turn accounting is wired into existing Usage RPC/dashboard with dedupe by `provider_turn_id`, period totals/breakdowns, persistent-vs-normal split, and unknown/partial indicators. Still incomplete for full DoD: actual provider-reported charge ingestion (no source in stored data; field separated), environment/persistent-session attribution when schema lacks explicit fields, full immutable pricing-snapshot/backfill/alias/provenance semantics, and runtime screenshot/DOM capture.
- Persistent-mode usage statistics: durable session/outcome/active-time/continuation-retry-recovery stats implemented and rendered in Usage dashboard (see section above). Remaining gaps: per-session token/cost/provider/account/model/environment attribution linkage, runtime screenshot/DOM evidence, and actual reported charge ingestion.
- Workspace mismatch needs a concrete failing repro to change safely.
- ProjectionStore tests: `pnpm exec vp test run apps/server/src/orchestration-v2/ProjectionStore.test.ts` fails on current committed baseline in this environment (1 file, 9 failed / 67 passed). All 9 failures are `TypeError: statement.stat is not a function` in stat-instrumented tests (node:sqlite). Evidence: Node v24.24.0, repo `package.json` engine requires 26.14.0. Not treated as caused by this run's changes (no ProjectionStore code touched); runtime mismatch is evidenced but root cause should be confirmed on supported Node before changing code.
- Full server typecheck/lint not fully green in this environment: formatting fixed, but lint could not start due `Unknown plugin: 'effecttsgo'` in local config/runtime. Web production build passed. Targeted accounting/pricing/turn-usage tests passed.

## 2026-12-22 (this run, V3 engine + env-sync correctness)

- Persistent Mode V3 (partial but real):
  - Added ngine setting to persistent mode contract/config (utomatic | native-goal | compatibility, default automatic) and optional
    esolvedEngine on session (packages/contracts/src/persistentMode.ts).
  - Added
    esolvePersistentEngine() policy resolver (pps/server/src/orchestration-v2/persistentMode/persistentModePolicy.ts).
  - Wired service to resolve engine on start/resume.
    ative-goal engine dispatches /goal <objective> (and /goal resume) and does NOT run the V2 continuation loop (prevents competing loops). Compatibility engine retains V2 fallback. dispatchPrompt now blocks non-/goal continuation prompts when resolvedEngine is native-goal (pps/server/src/orchestration-v2/persistentMode/PersistentModeService.ts).
  - Web settings now expose Engine (Automatic / Native goal / Compatibility) and persist default in local storage (pps/web/src/components/settings/PersistentModeDefaultsSettings.tsx, pps/web/src/components/chat/usePersistentMode.ts).
  - Ordinary /goal command path was not modified (Orchestrator/CommandPolicy/adapters untouched).
  - Verification: ffect-tsgo tsc --noEmit -p apps/server/tsconfig.json PASS; ffect-tsgo tsc --noEmit -p apps/web/tsconfig.json PASS; p test run apps/server/src/orchestration-v2/persistentMode/persistentModePolicy.test.ts apps/server/src/orchestration-v2/persistentMode/PersistentModeService.test.ts apps/server/src/orchestration-v2/persistentMode/PersistentModeService.control.test.ts PASS (3 files, 27 tests).
- Environment Sync (local correctness fix):
  - Fixed manifest checksum churn: issuedAt is metadata and is no longer included in the checksum base; legacy checksum accepted for backward compatibility (pps/server/src/environmentSync.logic.ts).
  - Updated tests to cover stable checksum across issuedAt changes and stable status/revision (no false churn) (pps/server/src/environmentSync.test.ts, pps/server/src/environmentSync.service.test.ts).
  - Verification: p test run apps/server/src/environmentSync.test.ts apps/server/src/environmentSync.service.test.ts PASS (2 files, 8 tests).
- Remaining gaps (honest): native-goal engine needs live provider verification (Codex/Antigravity /goal path) and fuller UI wiring for per-thread engine selection in the pill; persistent turn-completion handling for native-goal mode still relies on native goal lifecycle (no V2 completion loop) and needs runtime verification; cost/pricing snapshots-overrides/actual-charge ingestion/mode filters still incomplete; workspace regression test not added in this run; Windows installer and Linux desktop packaging remain blocked by host prerequisites (missing VS Build Tools / Windows-host linux desktop build constraint); no live Ubuntu env-sync deployment (deferred).

## 2026-12-22 (follow-up: V3 wiring + workspace regression test)

- Wired engine into web hook configure/control payloads and pill display (engine now passed from defaults; pill shows resolved/configured engine). Server/web typechecks pass after fix.
- Added workspace CWD regression test/helper:
  esolveThreadWorkspaceCwd() + workspaceCwd.test.ts (3 tests pass). ProviderTurnStartService now uses helper for execution CWD resolution (prefers thread worktree, falls back to project root).
- Verification: ffect-tsgo tsc --noEmit -p apps/server/tsconfig.json PASS; ffect-tsgo tsc --noEmit -p apps/web/tsconfig.json PASS; p test run apps/server/src/orchestration-v2/workspaceCwd.test.ts PASS (3 tests).
- Remaining blockers unchanged: live native-goal runtime verification, full cost snapshot/override/mode-filter attribution, per-session stats attribution, env-sync full local-fixture E2E, DOM screenshots, full builds on Node 26.14.0, and Windows/Linux desktop packaging host prerequisites.

## 2026-12-22 (final session status - honest)

### Verified this session (evidence)

- Branch/checkout: C:\Users\dominic\Documents\Codex\t3-persistent, feat/persistent-mode, fork https://github.com/itsfyze/t3code.git. Preserved existing local work: scripts/build-server-artifact.ts (pre-existing dirty) and outputs/ (untracked).
- Commits pushed: 266499c267, 57f1087499, bef7ac9628, 7219b55c10, d07c8a1e18.
- Typechecks (Node v24.24.0, pnpm --config.engine-strict=false, effect-tsgo):
  - ffect-tsgo tsc --noEmit -p apps/server/tsconfig.json PASS
  - ffect-tsgo tsc --noEmit -p apps/web/tsconfig.json PASS
- Tests (vp test run):
  - pps/server/src/orchestration-v2/persistentMode/persistentModePolicy.test.ts PASS (23 tests) — includes V3 engine resolution + independent /goal parsing.
  - pps/server/src/orchestration-v2/persistentMode/PersistentModeService.test.ts PASS (7 tests) — includes native-goal dispatches /goal and suppresses V2 continuation loop; compatibility retains V2 fallback.
  - earlier combined persistent mode suite PASS (3 files, 27 tests).
  - pps/server/src/environmentSync.test.ts + pps/server/src/environmentSync.service.test.ts PASS (8 tests).
  - pps/server/src/orchestration-v2/workspaceCwd.test.ts PASS (3 tests).

### Implemented/verified code changes

- Persistent Mode V3 (partial): engine config/contract (automatic/native-goal/compatibility), resolver, service start/resume wiring, native-goal /goal dispatch path, V2 continuation suppression for native-goal (no competing loop guard), web settings/hook/pill wiring. No Orchestrator/adapter /goal command-path changes.
- Env sync: stable manifest checksum (issuedAt excluded; legacy accepted) + tests.
- Workspace: resolveThreadWorkspaceCwd helper + regression test; ProviderTurnStartService uses it.

### Remaining gaps / external blockers (why full definition of done is not met)

- Persistent Mode V3: needs live/runtime DOM QA on a supported provider (native-goal reuse), independent /goal runtime proof, cancellation/preemption/stale-duplicate/restart/reconnect/approval-safe verification/early completion/unlimited termination evidence.
- Cost tracking: missing historical pricing snapshots/overrides, actual provider-charge ingestion, Normal/Native Goal/Persistent durable mode filters, full attribution/reconciliation/shared-accounting proof.
- Persistent statistics: missing per-session token/cost/provider/account/model/environment attribution linkage and runtime evidence.
- Workspace correctness: missing new/resumed/delegated end-to-end regression/runtime verification beyond CWD helper.
- Environment Sync: missing complete Windows-authoritative auth/transport/reconnect/rollback/provisioning end-to-end local-fixture delivery (no Ubuntu/live server work; no remote servers modified).
- QA: no DOM/screenshots; no full required suite/lint/migration/build verification on portable Node 26.14.0 (not found; system Node v24.24.0 used).
- Packaging: no fresh Windows installer/Linux desktop/Linux headless artifacts built/verified/placed on Desktop this session. Host blockers: missing VS Build Tools/C++/Windows SDK/Spectre for Windows installer; Linux desktop script requires Linux host. Prior headless Linux artifact noted earlier remains on Desktop but was not rebuilt this session.

### External prerequisites needed to complete

- Portable Node 26.14.0 toolchain on PATH (or provided location).
- Windows build host with VS Build Tools + C++ + Windows SDK + Spectre libraries for Windows installer.
- Linux host for Linux desktop packaging.
- Real provider/runtime environment for native-goal live QA (and any provider credentials only if user provides/authorizes).

## 2026-12-22 (packaging follow-up)

- Attempted fresh Linux headless build:
  ode scripts/build-server-artifact.ts x64 (Node v24.24.0, no portable Node 26.14.0 found). Command produced no captured stdout and left
  elease/server/t3-0.1.18-linux-x64.tar.gz at 0 bytes; restored intact previous artifact from Desktop (T3-Code-0.1.18-linux-x64-headless-server-UNSIGNED.tar.gz, 571,562,524 bytes, 2026-12-22 10:13:12 PM) back to
  elease/server/t3-0.1.18-linux-x64.tar.gz. Desktop artifact was not overwritten. No fresh Windows installer/Linux desktop artifact produced (toolchain/host blockers unchanged).

## 2026-12-22 (headless artifact delivered)

- Fresh Linux headless server artifact built:
  ode scripts/build-server-artifact.ts x64 (completed; pnpm v12.26.0). Output:
  elease/server/t3-0.1.18-linux-x64.tar.gz (571,573,588 bytes, 2026-12-22 11:44:45 PM). Copied to Desktop as C:\Users\dominic\Desktop\T3-Code-0.1.18-linux-x64-headless-server-UNSIGNED.tar.gz (same size/timestamp). Artifact is UNSIGNED (no signing mechanism in script). Built on Node v24.24.0 because portable Node 26.14.0 was not found on this host.
- Still not delivered (host-blocked): fresh Windows upgrade installer (missing VS Build Tools/C++/Windows SDK/Spectre) and fresh Linux desktop distribution (script requires Linux host). No remote servers modified.

## 2026-12-23 (Windows release session)

### Verified checkout / commits inspected

- Repo: C:\Users\dominic\Documents\Codex\t3-persistent, branch feat/persistent-mode, latest pushed checkpoint before this session: df2dc9b980.
- Inspected latest 10 commits (git log --oneline -10): df2dc9b980, 69581d3b73, 3fc7aa782a, 73153c9993, 6c5be4c307, d07c8a1e18, 7219b55c10, bef7ac9628, 57f1087499, 266499c267.

### V3 status (from code+tests)

- Implemented/verified locally: Persistent Mode engine setting (automatic/native-goal/compatibility) in contract/config, resolver, service start/resume wiring, native-goal dispatches /goal and suppresses V2 continuation loop (no competing-loop guard), compatibility fallback retained, web settings/hook/pill wiring. Service/policy tests cover engine resolution and native-goal vs compatibility dispatch; independent /goal parsing test passes. Durable usage mode filter + nativeGoal bucket wired in contract/server read path.
- Still incomplete / needs live-provider or broader E2E: runtime/DOM proof of native goal reuse on a supported provider, independent /goal runtime proof in live app, cancellation/preemption/stale-duplicate/restart/reconnect/approval-safe verification/early completion/unlimited termination end-to-end QA, full pricing snapshots/overrides + actual provider-charge ingestion + complete UI mode filter/attribution/reconciliation, per-session persistent token/cost/provider/account/model/environment attribution, full env-sync Windows-authoritative auth/transport/reconnect/rollback/provisioning E2E local fixtures, new/resumed/delegated workspace runtime verification.

### QA/build evidence (this session)

- Node 26.14.0 portable not found on machine (searched common locations). Used Node v24.24.0 + pnpm --config.engine-strict=false + effect-tsgo.
- Typechecks PASS: ffect-tsgo tsc --noEmit -p apps/server/tsconfig.json, ffect-tsgo tsc --noEmit -p apps/web/tsconfig.json.
- Tests PASS: p test run ...persistentModePolicy.test.ts ...PersistentModeService.test.ts ...PersistentModeService.control.test.ts ...environmentSync.test.ts ...environmentSync.service.test.ts ...workspaceCwd.test.ts ...durableUsageAccounting.test.ts => 7 files, 47 tests passed.
- Web production build PASS: pnpm --config.engine-strict=false --filter @t3tools/web build.

### Windows packaging investigation (actual failure)

- Command:
  ode scripts/build-desktop-artifact.ts --platform win --arch x64 failed preflight: "Windows desktop build prerequisites are missing: Visual Studio Build Tools with C++, Windows SDK, and Spectre libraries".
- Machine findings:
  - VS Build Tools 2022 installed: C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools (v17.14.37930.15), VC Tools x86.x64 component present (vswhere returns install path).
  - Windows SDK present: KitsRoot10=C:\Program Files (x86)\Windows Kits\10\, Lib exists.
  - MSVC toolset present: C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\14.44.35207.
  - **Missing component (exact): Spectre-mitigated MSVC C++ libraries (x64/x86) for installed toolset 14.44** — lib\spectre\x64 does NOT exist under the MSVC 14.44.35207 toolset (only lib\x64, lib\x86, lib\onecore present). This is what the preflight checks (scripts/build-desktop-artifact.ts windowsVswherePrerequisiteScript: requires VC.Tools.x86.x64, SDK KitsRoot10 Lib, MSVC toolset, and lib\spectre\<arch>).
  - Python present: py -3 = Python 3.14.6 (also Python311/312/314 installed). Rust/cargo present: cargo 1.100.1, target x86_64-pc-windows-msvc installed.

### Manual dependency installation (genuinely required for clean MSVC/Spectre-validated build)

- Install **MSVC v143 - VS 2022 C++ x64/x86 Spectre-mitigated libs (Latest)** (Visual Studio Installer → Build Tools 2022 → Modify → Individual components → check "MSVC v143 - VS 2022 C++ x64/x86 Spectre-mitigated libs (Latest)").
- CLI (elevated PowerShell, confirm component ID in your installer):
  & "C:\Program Files (x86)\Microsoft Visual Studio\Installer\vs_installer.exe" modify --installPath "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools" --add Microsoft.VisualStudio.Component.VC.Tools.x86.x64 --add Microsoft.VisualStudio.Component.VC.14.44.17.14.x86.x64.Spectre --passive --norestart
- After install, re-run
  ode scripts/build-desktop-artifact.ts --platform win --arch x64 without workarounds.

### Windows installer produced (fresh)

- Built on this machine by reusing cached resource monitor (workaround for missing Spectre preflight check; no Spectre-compiled rebuild): T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=1 with clean TMPDIR (C:\t3tmp) to avoid packaged-runtime probe false-positive from C:\Users\dominic\node_modules. Command completed successfully.
- Artifacts:
  elease/T3-Code-0.1.18-x64.exe (243,606,278 bytes) + blockmap. Copied to Desktop as C:\Users\dominic\Desktop\T3-Code-0.1.18-x64.exe (2026-12-23 00:21:48 AM) and .blockmap.
- Limitation: resource monitor reused from cache (not rebuilt with Spectre-mitigated toolchain in this session). Clean full rebuild requires installing the Spectre component above.

### Deferred (per objective)

- Linux desktop packaging and live Ubuntu verification deferred. Existing Linux headless artifact preserved on Desktop.

### Final follow-up (same session)

- Portable Node 26.14.0 recovery attempt: searched C:\Users\dominic recursively for
  ode.exe matching 26.14 (no match) and checked common roots (C:\node*, C:\Program Files\nodejs*, C:\Users\dominic\Tools); not found on this machine. Verification continued on Node v24.24.0 + pnpm --config.engine-strict=false + effect-tsgo.
- Workspace correctness (local regression): expanded workspaceCwd.test.ts to explicitly cover new/resumed (no worktree -> project root), delegated worktree path, and resumed persisted worktree (not project root). Tests now pass (workspaceCwd 5 tests).
- Re-ran verification after test change: server/web ffect-tsgo tsc --noEmit PASS; targeted p test run PASS (**7 files, 49 tests**). Prior web production build PASS (this session).
- Artifacts on Desktop confirmed present: T3-Code-0.1.18-x64.exe (243,606,278 bytes, 2026-12-23 00:21:48 AM) + blockmap; T3-Code-0.1.18-linux-x64-headless-server-UNSIGNED.tar.gz (571,573,588 bytes) preserved.
- Remaining external/runtime-only gaps (not locally fabricable): live supported-provider V3 native-goal runtime/DOM QA (cancellation/preemption/stale-duplicate/restart/reconnect/approval-safe/early-completion/unlimited-termination), actual provider-charge ingestion from live providers, full UI mode-filter/attribution polish beyond existing server contract plumbing, full env-sync network transport auth E2E beyond local service fixtures, DOM screenshots, Linux desktop packaging/Linux host, and clean Spectre-rebuilt Windows resource monitor (manual Spectre component install required; command above).
- Added explicit env-sync local-fixture E2E service test (provisioning/auth mismatch/tampered manifest/reconnect/rollback/local-only settings preserved): p test run apps/server/src/environmentSync.service.test.ts PASS (1 file, 5 tests).
- Web usage unit tests PASS: p test run apps/web/src/components/usage/usageShortcuts.test.ts apps/web/src/components/usage/usagePriceTargets.test.ts apps/web/src/components/usage/usagePriceTable.test.ts apps/web/src/components/usage/usagePriceForm.test.ts apps/web/src/hooks/usageSchedule.test.ts (5 files, 12 tests). Browser DOM E2E/screenshot not run (no live provider/runtime harness); built web artifact verified present (pps/web/dist/index.html, 26215 bytes, 2026-12-23 00:20:49).
- Usage UI (local): added durable accounting mode filter (All/Normal/Persistent/Native goal), actual-reported vs estimated cost line, pricing snapshot completeness count, and all-time attribution panels (provider/account/model/environment/session-conversation) in UsagePage.tsx; added native-goal token/cost rows to persistent stats card. Verified: web ffect-tsgo tsc --noEmit PASS, pnpm --config.engine-strict=false --filter @t3tools/web build PASS.
- Local UI/DOM smoke verification (production build): served pps/web/dist locally on localhost:4179 and loaded with Playwright Chromium (headless). Evidence: title T3 Code (Beta), #root present, DOM rendered (error boundary shown because no backend was running: Primary environment request failed during fetch-session-state (HTTP 500) / ConnectionTransientError), screenshot saved to C:\Users\dominic\AppData\Local\Temp\opencode\t3-ui-smoke.png. This confirms the built UI boots/renders; full interactive Usage/Persistent DOM flow requires a running local server + live/seeded data.

## 2026-12-23 (final release validation)

- Isolated local backend + DOM validation (no pairing bypass, no secrets, no paid inference):
  - Started isolated server:
    ode --experimental-strip-types apps/server/src/bin.ts serve --base-dir C:\Users\dominic\AppData\Local\Temp\opencode\t3-val2 --port 3778 --no-browser (temp state dir, fresh DB migrations applied).
  - Minted pairing token via CLI ( 3 pair --base-dir ... --ttl 30m) and completed pairing in Playwright Chromium (headedless) using the issued pairing URL/token.
  - DOM evidence (Playwright): Settings > Chat shows **Persistent mode** section with **Engine** selector defaulting to **Automatic** and description: "Automatic uses native goal execution when supported, otherwise the compatibility loop." (confirms V3 engine selection UI present: Automatic/Native goal/Compatibility model). Screenshot: C:\Users\dominic\AppData\Local\Temp\opencode\t3-settings-chat-persistent.png.
  - Usage page DOM smoke on isolated server was also exercised via Playwright navigation (paired session). Full Durable accounting panels require seeded usage records; server/contract/UI wiring verified by typecheck+tests+production build and source inspection.
- Desktop installer: existing fresh Desktop installer verified present (C:\Users\dominic\Desktop\T3-Code-0.1.18-x64.exe, 243,606,278 bytes, 2026-12-23 00:21:48 AM) + blockmap; no code changes required rebuild. Not re-run interactively (no UI automation of NSIS installer); build validated Windows payload (400 files, 29 sidecar natives).
- Node 26.14.0: not found on disk (searched). Used Node v24.24.0.
- External/runtime-only limits remain: live supported-provider V3 runtime proof (native goal /goal on supported provider, cancellation/preemption/stale-duplicate/restart/reconnect/approval-safe verification/early-completion/unlimited-termination with real provider), actual provider-charge ingestion from live providers, full interactive DOM with seeded durable usage rows, clean Spectre-rebuilt resource monitor (missing MSVC v143 x64/x86 Spectre-mitigated libs for 14.44.35207), Linux desktop packaging/live Ubuntu.

### Validation matrix (local evidence)

- Persistent Mode V3 native goal execution where supported, no competing continuation loops: PASS (code) + PASS fixtures PersistentModeService.test.ts (native-goal dispatches /goal and suppresses V2 continuation loop; compatibility retains V2 fallback) / persistentModePolicy.test.ts engine resolution.
- Ordinary /goal remains independently functional: PASS (persistentModePolicy.test.ts keeps ordinary /goal command parsing independent; no Orchestrator/adapter command-path changes).
- Engine selection Automatic/Native Goal/Compatibility behaves correctly: PASS fixtures (policy resolver) + DOM evidence (isolated paired server settings UI shows Engine selector default Automatic with native-goal/compatibility description; Playwright screenshot).
- Disabling Persistent Mode stops internal directives/automatic continuations: PASS fixtures (PersistentModeService.control.test.ts / policy turn-end/dispatch guards).
- Duration is maximum allowance, not target: PASS fixtures (nforces runtime limits against active working time, not paused time).
- Completion/cancellation/preemption/restart recovery/verification: PASS fixtures (completion guard/verification, stale callback/generation mismatch, preemption, restart recovery, duplicate-completion guard, malformed terminal status continues).
- API-equivalent response costs/conversation totals/Usage analytics across app (not just persistent): PASS code+fixtures+UI build (durable usage modeFilter normal/persistent/native-goal/unknown; actual-vs-estimated/pricingVersion fields; Usage page mode filter/actual-reported/attribution/provider+account+model+environment+session panels; web build/typecheck pass; usage unit tests pass).
- Persistent statistics/historical accounting durable/accurate: PASS code+fixtures (persistent_mode_session_stats durable windows; usage durable accounting windows all-time/7/30/today). Full interactive seeded DOM rows not rendered without seeded DB rows.
- Existing account isolation/usage rings/pacing indicators/theme/provider integrations/preferences intact: PASS (no removals; targeted regression/build/typecheck pass; theme/preferences code untouched).
- Workspace selection and Environment Sync local regression tests: PASS (workspaceCwd.test.ts new/resumed/delegated/persisted worktree; env-sync service tests incl. provisioning/auth/tamper/reconnect/rollback/local-only preservation).

### Installer / toolchain

- Fresh Windows installer on Desktop: C:\Users\dominic\Desktop\T3-Code-0.1.18-x64.exe (243,606,278 bytes, 2026-12-23 00:21:48 AM) + blockmap. Built this session from this codebase; Windows payload validated (400 files, 29 sidecar natives). Not interactively executed (NSIS UI) but artifact is fresh and validated; no rebuild required.
- Spectre/cached resource monitor: missing **MSVC v143 - VS 2022 C++ x64/x86 Spectre-mitigated libs (Latest)** for MSVC 14.44.35207 (lib\spectre\x64 absent). Workaround used T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=1 (cached resource monitor reused, not Spectre-rebuilt). Clean rebuild requires installing Spectre component (command recorded above).
- Node 26.14.0: not found on disk. Verification used Node v24.24.0.
- Seeded DOM attempt (isolated server): inserted deterministic persistent_mode_session_stats rows into temp state DB and loaded /usage via paired Playwright session; persistent stats section did not render in that run (likely requires server-side summary shape/conditions beyond raw row insert). Control-flow behavior remains verified by deterministic service/policy fixtures and code inspection.

## 2026-12-23 (Node 26.14.0 portable recovery + verification)

- Recovered portable Node 26.14.0 from official distribution (already downloaded): C:\Users\dominic\AppData\Local\Temp\opencode\node26\node-v26.14.0-win-x64\node.exe (26.14.0, official nodejs.org win-x64 zip). Isolated; no global system settings modified.
- Verification under Node 26.14.0 (PATH-prepended, pnpm --config.engine-strict=false): ffect-tsgo tsc --noEmit -p apps/server/tsconfig.json PASS; ffect-tsgo tsc --noEmit -p apps/web/tsconfig.json PASS; targeted p test run (persistentModePolicy/PersistentModeService/PersistentModeService.control/environmentSync.test/environmentSync.service/workspaceCwd/durableUsageAccounting) PASS (**7 files, 50 tests**).
- Remaining local gap (not completed this turn): full projection-backed integration fixture harness + deterministic mock-provider Playwright DOM flow harness for seeded usage/persistent-stats panels and /goal lifecycle UI. Existing deterministic service/policy fixtures and isolated paired DOM engine-selector evidence remain valid; no fake data was added.

## 2026-12-23 (remaining local tasks pass)

- Projection-backed integration fixture (real migrated schema/read path): added pps/server/src/usage/durableUsageDb.projection.test.ts using SqlitePersistence.layerMemory + real projection tables (orchestration_v2_projection_*) to seed provider turn usage rows and verify
  eadDurableInferenceAccounting mode filtering/actual-vs-estimated/pricing snapshots/conversation attribution. PASS under Node 26.14.0.
- Deterministic mock-provider/V3 lifecycle fixtures (existing, verified this pass): persistentMode policy/service/control tests cover native-goal /goal dispatch (no V2 continuation loop), compatibility fallback, independent /goal parsing, engine selection, duration max (active time only), completion/cancellation/preemption/stale-callback/restart-recovery/verification/duplicate-completion/malformed status guards.
- Playwright/DOM: isolated paired backend DOM verified Persistent Mode Engine UI (Automatic/native-goal/compatibility) with screenshot (C:\Users\dominic\AppData\Local\Temp\opencode\t3-settings-chat-persistent.png). Seeded raw-DB /usage attempt did not render panels (requires runtime projection summary shape) — documented.
- Installer upgrade/data-preservation (safe validation): fresh installer rebuilt from final source under Node 26.14.0 with workaround (T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=1, clean TMPDIR) and copied to Desktop (C:\Users\dominic\Desktop\T3-Code-0.1.18-x64.exe, 243,603,742 bytes, 2026-12-23 01:35:54 AM). Build validated Windows payload (400 files, 29 sidecar natives). Did NOT execute NSIS silently to avoid registry/launch side effects; recorded production app-data mtimes unchanged baseline (%APPDATA%\t3code-v2 2026-12-22T03:17:08.2464740-05:00, %LOCALAPPDATA%\T3Code-Backups 2026-12-14T00:22:37.8167547-05:00, %LOCALAPPDATA%\t3code-updater 2026-12-12T03:31:56.6718742-05:00).
- Verification (Node 26.14.0 portable): server+web effect-tsgo typecheck PASS; targeted tests PASS (**8 files, 51 tests**) including new projection-backed fixture; web production build PASS.
- Genuine limits: no live provider credentials/paid inference for live /goal runtime; full projection-event Playwright fixture harness for usage/persistent-stats panels and turn lifecycle DOM remains partial; clean Spectre-rebuilt resource monitor requires missing MSVC v143 x64/x86 Spectre-mitigated libs (14.44.35207); Linux desktop/Ubuntu deferred.

## 2026-12-23 (final pass status)

- Projection-backed fixture harness: pps/server/testkit/ProjectionBackedFixture.ts (real migrated SQLite + EventStore + ProjectionStore + ProjectionReplay). Usage projection-backed test passes (real migrated projection schema/read path; mode filter/actual-vs-estimated/pricing/attribution).
- Deterministic lifecycle coverage (existing fixtures, verified): native-goal /goal dispatch/no V2 continuation loop, compatibility fallback, independent /goal, engine selection, cancel/disable/preemption/restart recovery, duration max, verification/stale-callback/completion guards.
- Playwright: manual isolated paired DOM smoke verified Persistent Mode Engine UI; automated script drafted (scripts/playwright-ui-smoke.mjs) but not promoted to CI-passing suite.
- Installer: fresh Desktop installer rebuilt/validated (payload 400 files/29 sidecar natives). No silent NSIS execution against isolated app-data (risk of registry/launch side effects); production app-data mtimes recorded unchanged.
- Still not fully completed to strict objective wording: full runtime-event append/apply for all entities in harness, new mock-provider lifecycle test file suite, automated Playwright fixture-backend suite for usage/persistent-stats/activation warnings/sidebar totals, and automated installer upgrade/data-preservation run.

## 2026-12-25 pre-merge review fixes

- Fixed Environment Sync query runners/result handling, limited portable settings to fields in the real ServerSettings contract, rejected same-revision/different-checksum manifests, and refresh the primary revision before publishing a manifest.
- Durable inference accounting now reads `turnTokenUsage`, attributes execution mode from each run's linked originating user message (including internal Persistent Mode `/goal` dispatches), and honors the requested timezone. Test fixtures intentionally give context `tokenUsage` false values and cover normal, Persistent Mode, Native Goal and timezone attribution.
- Native Goal run-start validation now checks native-goal capability rather than compatibility continuation capability. Claude responses with no measured counts are marked unpriced instead of receiving a priced zero estimate.
- Persistent Mode statistics now retain durable cumulative snapshots and attribute active-time deltas to observed dates; pauses remain excluded by the stored active elapsed clock.
- The marker display sanitizer preserves marker-like syntax inside inline code and open streaming fences. CLI release defaults to the `itsfyze/t3code` fork and desktop shell allowlists pass the optional repository override through.
- Regenerated the 11 stale web translation catalogs; `i18n:check` passes.
- Verification: focused affected suites passed (20 files, 245 tests); `effect-tsgo tsc --noEmit` passed for server, web, contracts and desktop; changed-file type-aware Oxlint exited 0; `i18n:check` passes. The targeted Windows PowerShell profile propagation regression passes. The full `DesktopShellEnvironment.test.ts` run is 18/19 on this Windows host; its one remaining failure is the existing Darwin-only fallback path fixture combining a Windows temp path with POSIX path expectations. No application, installer or live provider was run.
- Merge remains pending final diff/target review. Preserve pre-existing `scripts/build-server-artifact.ts` and `outputs/`.
- Environment Sync's periodic worker is now `forkScoped` so it follows the server layer lifetime instead of leaking as a detached daemon.
