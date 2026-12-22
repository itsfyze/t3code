# Headless Linux server (custom fork)

This fork can package a headless Linux server artifact for remote environments.

## Build artifact

From the repo root:

```bash
pnpm install
node scripts/build-server-artifact.ts x64
```

Output:

- `release/server/t3-<version>-linux-x64.tar.gz`
- `release/server/SHA256SUMS`

The archive contains a Node-based `t3` launcher (`dist/bin.mjs`) and install scripts. The target host needs Node.js 22+.

## Install

```bash
tar -xzf t3-<version>-linux-x64.tar.gz
cd t3-<version>-linux-x64
./install.sh --host 0.0.0.0 --port 3773
```

The installer configures a user `systemd` service by default (`--no-service` to skip).

## Custom fork releases

Pinned runtime/self-update can resolve releases from a custom fork:

- `T3CODE_RELEASE_REPOSITORY=owner/repo`
- `T3CODE_RELEASE_BASE_URL=https://.../releases/download` (optional)

Publish release assets with the expected `t3-<version>-<platform>.tar.gz/.zip` names and `SHA256SUMS`.

## Security

- Run as a dedicated non-root user.
- Expose only via trusted LAN/Tailscale/VPN as appropriate.
- Keep auth enabled; do not copy secrets between machines.
