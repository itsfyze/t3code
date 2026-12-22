# Persistent mode

Persistent mode keeps a thread working toward a pinned goal across turns.

## How it works

- T3 stores persistence state outside the conversation transcript (session/goal/iteration/plan/checkpoints/lifecycle/transition reasons).
- When continuation is needed, T3 sends a compact state-delta continuation message (not the full original prompt every time).
- Continuations are tagged with internal persistence metadata for diagnostics.
- Completion is signal-based: the assistant must emit exactly one terminal status tag outside code fences (`<persistence_status>CONTINUE|DONE|BLOCKED</persistence_status>`). Missing/malformed tags do not count as completion.

## Context isolation (important)

- Disabling persistent mode stops automatic continuations, clears queued retry timers, invalidates stale callbacks, and stops persistence-rule enforcement.
- T3 sends a one-time compact deactivation directive after disable so the next turn can behave normally.
- T3 cannot remove messages that were already sent to a harness/provider that keeps server-side conversation history. Hiding messages in the UI does not remove them from provider context.
- For harnesses without transient instruction APIs, T3 uses the safest supported fallback (compact directives + no further persistence injection). Harness-specific native transient continuation/context controls should be used when genuinely available.

## Limitations

- Native harness continuation is adapter-dependent; where unsupported, T3 falls back to compact state-delta messages.
- Verification commands are configured as approval-safe intent; T3 does not bypass normal execution approvals.
- Git/non-Git progress evidence is currently heuristic-based (output/plan/verification changes), not a full workspace diff engine.

## Investigation note (current codebase)

- T3 continuation currently uses orchestrator `message.dispatch` (state-delta prompt) as the portable mechanism.
- No provider-agnostic transient/native "continue same run without new message" API is exposed in the current orchestration contracts/adapters; provider-specific native resumption should be wired only where an adapter exposes a real capability.
- Until then, T3 uses compact state-delta continuation, generation-guarded stale-callback suppression, and a one-time deactivation directive on disable.
