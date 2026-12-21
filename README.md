# Fyze’s T3 Code fork

An unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code) for working with multiple coding accounts in one workspace. Pick an account in the composer, see its remaining usage, and keep each conversation tied to the account you chose.

## What we’ve added

- **Individual usage rings.** Each supported account gets its own sidebar indicator. Hover to see the five-hour and weekly limits, remaining percentages and reset times. Click a ring to open Usage.
- **All-time statistics.** The **All time** view includes retained activity older than 90 days. Longer histories group chart points while keeping token and cost totals exact.
- **Separate sign-ins.** Codex and Claude Code accounts have independent CLI profiles. You can give each one a name, sign in again or remove it without changing the other profiles.
- **Manual account switching.** The composer shows the provider, account and model. Switching starts a separate provider session and can carry the conversation context forward. Accounts never rotate automatically when a limit is reached.
- **Groq profiles.** Each profile validates its own key and loads its available models. Groq supports text chat. Coding tools and subagents remain with providers that support them.
- **Desktop upgrades.** The Windows upgrade utility checks the existing per-user installation, backs up local data and supports rollback. The fork also builds Linux x64 AppImage, DEB and RPM packages.

## Try the account features

The [account branch](https://github.com/itsfyze/t3code/tree/custom/accounts) contains the multi-account changes. See the [account guide](https://github.com/itsfyze/t3code/blob/custom/accounts/docs/user/provider-accounts.md) for setup, credential storage and Windows recovery.

1. Open **Settings → Providers → Add provider** and choose Codex, Claude or Groq.
2. Give the profile a recognizable name. Complete the provider’s sign-in or enter a Groq key in the masked field.
3. Open the model picker in the composer, choose the account and select a model. Use a new thread when you want to keep work separate.

## Screenshots

| All time (tokens) | All time (cost) |
| --- | --- |
| ![Usage dashboard all time tokens](./docs/custom-screenshots/usage-all-time-tokens.png) | ![Usage dashboard all time cost](./docs/custom-screenshots/usage-all-time-cost.png) |

## Run from source

Install [Vite+](https://viteplus.dev/guide/), then run these commands.

```sh
git clone -c core.longpaths=true --branch custom/accounts https://github.com/itsfyze/t3code.git
cd t3code
vp i
vp run dev
```

For the desktop app, run `vp run dev:desktop`. See the [development guide](./docs/operations/00_development.md), [provider setup](./docs/user/install.md#providers) and [documentation index](./docs/README.md).

## Credits

The original application is maintained by [pingdotgg/t3code](https://github.com/pingdotgg/t3code). This community fork is independent of T3 Tools, Inc. and has no official affiliation or endorsement.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
