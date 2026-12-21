# Provider accounts

Use **Settings → Providers → Add provider** on the host where you want to work. Pick Codex, Claude Code or Groq and choose the account option. Use a distinct label such as Work or Personal. The label can change later. Existing provider instances and their sign-ins remain available.

## Connect an account

- **Codex**. Enable usage access if you want the account's usage windows. Choose **Continue to sign-in**, then sign in with ChatGPT through the Codex CLI. Check which account the browser selected before approving. See [Codex authentication](https://developers.openai.com/codex/auth/).
- **Claude Code**. Use the same steps and choose the intended Claude account in the browser. Each profile has its own Claude configuration directory. See [Claude Code authentication](https://code.claude.com/docs/en/authentication#log-in-with-multiple-accounts).
- **Groq**. Enter a key in the masked field, choose **Save and check key**, and select a chat model in the composer. Each profile queries [Groq's model list](https://console.groq.com/docs/models) with its own key. Model availability can change. The adapter supports text chat and conversation history. It does not run tools, use attachments or delegate to subagents. Replace a rejected key in the affected profile.

Account setup requires a compatible host with permission to edit provider settings. Use a trusted connection to a remote host. Complete each browser login before starting the next. Never paste a sign-in token or API key into a chat, bug report or screenshot.

## Choose a profile

Open the composer's model picker. Choose a labeled provider instance, check its sign-in status and select a model. The settings button beside the account opens its management page. Native profiles with available usage data reuse the sidebar rings. Values are the remaining five-hour and weekly percentages. Missing readings stay unknown.

The selection is a stable instance ID and model. A conversation keeps that choice across restarts. Switching accounts is manual. A handoff starts a separate provider session and can send conversation context to the newly selected account. Use a fresh conversation for unrelated or confidential work. Let an active turn finish or cancel it before switching. A failed sign-in or usage limit does not trigger account rotation.

Use **Settings → Providers** to rename an account, sign out and sign in again, or remove it. Stop its active work first. Sign out before removal to clear the CLI login. If sign-out fails, retry it before removing the settings entry. Removing a profile can leave its local session files behind. Past conversations remain readable. Select an available account explicitly to continue. Revoking a Groq key at the provider is a separate action.

## Storage and compatibility

- Newly added native accounts use a private directory under `~/.t3/accounts/<instance-id>` on the host. The server supplies `CODEX_HOME` or `CLAUDE_CONFIG_DIR` and filters inherited credential overrides. It rejects conflicting profile configuration. Keep those directories private and avoid linking them together.
- The installed CLIs own login and token refresh. Codex requests automatic credential storage, which can fall back to a private file. T3 Code does not copy tokens between accounts. Reauthenticate only the affected profile if a refresh fails.
- Groq keys use separate server secret slots. Windows protects them with current-user DPAPI bound to the slot. On Linux the server uses permission-restricted files. Protect the host and any backups containing provider data.
- Existing default, managed and custom provider configurations retain their previous storage. [Grok Build](./providers-grok.md) keeps its bundled Cursor SDK integration. OpenCode, local providers and existing usage history need no conversion.

## Windows upgrade from this fork

For an existing per-user installation, quit T3 Code completely and run **T3-Code-Upgrade.exe**. Review the detected version, destination and private backup path before confirming. This utility targets the registered per-user installation in `%LOCALAPPDATA%\Programs\t3code`. It refuses incompatible installs or a running app. Keep T3 Code closed until verification completes.

The updater checks the new package and backs up the application and T3 Code profile data under `%LOCALAPPDATA%\T3Code-Backups`. It keeps the same installation path, shortcuts and uninstaller. The live profile stays in place. Open T3 Code from the usual shortcut and verify existing threads, settings, themes and usage before deleting any backup.

If validation fails, the updater attempts to restore the previous application. After an interruption or to undo the upgrade, close the app and run the same executable again. Confirm recovery of the previous program and registration. Newer conversation data stays in place. The backup includes separate recovery instructions for profile files. Keep it private. The standard NSIS installer is also available for fresh installs.

## Verify with your accounts

1. Connect two accounts of the same provider. Check their identities in the provider's own sign-in UI. Send a harmless prompt with each in separate conversations.
2. Reopen the app. Check both selections, then deliberately hand off a test conversation and verify the provider identity again.
3. Sign out of one account. Check that the other still works. Reauthenticate and verify the original profile after a normal token refresh.
4. Check the individual usage rings and **Usage → All time**. Existing history depends on the local source files and usage permissions.
5. Test a rejected Groq key, replace it and recheck the model list. Remove only disposable profiles when testing removal.
