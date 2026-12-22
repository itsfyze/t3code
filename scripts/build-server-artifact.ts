/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");

type Arch = "x64" | "arm64";
const arch = (process.argv[2] as Arch | undefined) ?? "x64";
if (arch !== "x64" && arch !== "arm64") {
  console.error(`Unsupported arch '${process.argv[2]}'. Use x64 or arm64.`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(repoRoot, "apps/server/package.json"), "utf8")) as { version: string };
const version = pkg.version;
const platformKey = `linux-${arch}` as const;
const artifactName = `t3-${version}-${platformKey}.tar.gz`;
const outDir = join(repoRoot, "release", "server");
const stage = mkdtempSync(join(tmpdir(), "t3-headless-"));
const deployDir = join(stage, "deploy");

function run(command: string, args: string[], cwd = repoRoot) {
  const r = spawnSync(command, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

run("pnpm", ["--filter", "t3", "run", "build:bundle"]);
// Self-contained file bundle (includes prod node_modules); still requires Node 22+ on host.
run("pnpm", ["--filter", "t3", "--prod", "deploy", deployDir]);

const stem = artifactName.replace(/\.tar\.gz$/, "");
const root = join(stage, stem);
mkdirSync(root, { recursive: true });
for (const name of ["dist", "node_modules", "package.json"]) {
  const src = join(deployDir, name);
  if (existsSync(src)) cpSync(src, join(root, name), { recursive: true });
}
for (const file of ["LICENSE", "README.md"]) {
  const src = join(repoRoot, file);
  if (existsSync(src)) cpSync(src, join(root, file));
}

const launcher = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  'DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
  'exec node "$DIR/dist/bin.mjs" "$@"',
  "",
].join("\n");
writeFileSync(join(root, "t3"), launcher);
try { chmodSync(join(root, "t3"), 0o755); } catch {}
writeFileSync(join(root, "t3.cmd"), "@echo off\r\nnode \"%~dp0dist\\bin.mjs\" %*\r\n");

const installSh = `#!/usr/bin/env bash
set -euo pipefail

# T3 Code headless server installer (Linux)
# Installs the server bundle for a dedicated non-root user and optionally configures
# a systemd user service. No desktop/Electron dependencies.

PREFIX="\${T3CODE_SERVER_PREFIX:-$HOME/.local/share/t3code-server}"
BIN_DIR="\${T3CODE_BIN_DIR:-$HOME/.local/bin}"
SERVICE_NAME="t3code-server"
PORT="\${T3CODE_PORT:-3773}"
HOST="\${T3CODE_HOST:-0.0.0.0}"
NO_SERVICE=0

usage() {
  cat <<USAGE
Usage: ./install.sh [--prefix DIR] [--bin-dir DIR] [--port PORT] [--host HOST] [--no-service]
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2;;
    --bin-dir) BIN_DIR="$2"; shift 2;;
    --port) PORT="$2"; shift 2;;
    --host) HOST="$2"; shift 2;;
    --no-service) NO_SERVICE=1; shift;;
    -h|--help) usage; exit 0;;
    *) echo "Unknown arg: $1" >&2; usage; exit 1;;
  esac
done

if [[ "$(id -u)" -eq 0 ]]; then
  echo "Do not run as root. Run as the dedicated service user." >&2
  exit 1
fi

command -v node >/dev/null 2>&1 || { echo "Node.js 22+ is required." >&2; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "Node.js 22+ is required (found $(node -v))." >&2
  exit 1
fi

mkdir -p "$PREFIX" "$BIN_DIR"
cp -R dist node_modules package.json "$PREFIX/"
[[ -f README.md ]] && cp README.md "$PREFIX/" || true
[[ -f LICENSE ]] && cp LICENSE "$PREFIX/" || true
[[ -f t3 ]] && cp t3 "$PREFIX/" && chmod +x "$PREFIX/t3" || true

cat > "$BIN_DIR/t3code-server" <<LAUNCH
#!/usr/bin/env bash
set -euo pipefail
export T3CODE_HOST="\${T3CODE_HOST:-$HOST}"
export T3CODE_PORT="\${T3CODE_PORT:-$PORT}"
exec node "$PREFIX/dist/bin.mjs" "\$@"
LAUNCH
chmod +x "$BIN_DIR/t3code-server"

echo "Installed server to $PREFIX"
echo "Launcher: $BIN_DIR/t3code-server"

if [[ "$NO_SERVICE" -eq 0 ]] && command -v systemctl >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/\${SERVICE_NAME}.service" <<UNIT
[Unit]
Description=T3 Code headless server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$BIN_DIR/t3code-server
Restart=always
RestartSec=3
Environment=T3CODE_HOST=$HOST
Environment=T3CODE_PORT=$PORT
WorkingDirectory=$PREFIX
NoNewPrivileges=true

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload || true
  systemctl --user enable --now "\${SERVICE_NAME}.service" || echo "Service installed but not started. Run: systemctl --user enable --now \${SERVICE_NAME}.service"
  echo "Service: \${SERVICE_NAME}.service (user systemd)"
else
  echo "Skipped systemd service setup."
fi
`;
writeFileSync(join(root, "install.sh"), installSh);
try { chmodSync(join(root, "install.sh"), 0o755); } catch {}

const uninstallSh = `#!/usr/bin/env bash
set -euo pipefail
PREFIX="\${T3CODE_SERVER_PREFIX:-$HOME/.local/share/t3code-server}"
BIN_DIR="\${T3CODE_BIN_DIR:-$HOME/.local/bin}"
SERVICE_NAME="t3code-server"
if command -v systemctl >/dev/null 2>&1; then
  systemctl --user disable --now "\${SERVICE_NAME}.service" >/dev/null 2>&1 || true
  rm -f "$HOME/.config/systemd/user/\${SERVICE_NAME}.service"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi
rm -f "$BIN_DIR/t3code-server"
rm -rf "$PREFIX"
echo "Removed T3 Code headless server."
`;
writeFileSync(join(root, "uninstall.sh"), uninstallSh);
try { chmodSync(join(root, "uninstall.sh"), 0o755); } catch {}

mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, artifactName);
try { rmSync(outPath, { force: true }); } catch {}
const tar = spawnSync("tar", ["--dereference", "-czf", outPath, "-C", stage, stem], { stdio: "inherit", shell: process.platform === "win32" });
if (tar.status !== 0) {
  console.error("Failed to create tar.gz archive.");
  process.exit(tar.status ?? 1);
}
rmSync(stage, { recursive: true, force: true });
const hash = createHash("sha256").update(readFileSync(outPath)).digest("hex");
writeFileSync(join(outDir, "SHA256SUMS"), `${hash} *${artifactName}\n`);
console.log(outPath);

