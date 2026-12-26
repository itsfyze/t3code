# Environment sync

Environment sync keeps portable T3 Code configuration aligned across your own environments.

## Roles

- **Primary**: authoritative source. Portable config changes are published from this environment.
- **Remote**: receives and applies the primary manifest. Local drift can be detected and restored.

Set the role in **Settings > Connections > Environment sync**.

## What syncs

Portable settings only:

- response streaming mode and agent feedback preference
- Persistent Mode accent color
- provider profile metadata (names/ids/mode) for provisioning status

Workspace paths and machine-specific settings remain local. Provider profile credentials are never copied.

## What does not sync

- credentials, API keys, OAuth tokens, or service-account secrets
- machine-specific workspace paths/project lists
- remote connection secrets

Provider profiles may show `auth required` on a remote until you sign in locally on that machine.

## How it works

- The primary builds a manifest with revision + checksum.
- Connected clients push the manifest to remotes over existing authenticated environment RPC connections.
- Remotes validate authority (sync group + primary environment id), reject tampered/stale manifests, apply atomically, and can restore drift.
- Auto sync polls connected environments and retries after reconnect/failures.

## Limits

- Sync requires both environments to be connected in the same T3 Code client.
- Real LAN/Tailscale headless validation depends on your network/setup and should be verified in your environment.
