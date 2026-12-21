# Changelog

## 0.1.17

- Add isolated Codex and Claude Code sign-ins, independently validated Groq chat profiles, and account management in Providers.
- Show labeled accounts, sign-in state and existing usage rings in the model picker. Keep the selected instance with the conversation and require manual switching.
- Scope provider launches, probes, agent sessions and usage reads to the selected account. Protect Groq credentials separately from public settings.
- Retain the sidebar indicators, usage history, All time selector and existing theme storage from the Windows fork.
- Add a verified per-user upgrade and rollback utility for Windows, plus Linux x64 package checks. Improve Windows build resolution and test portability.

See [Provider accounts](./docs/user/provider-accounts.md) for sign-in, profile storage, handoffs and upgrade instructions.
