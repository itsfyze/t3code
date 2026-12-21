// Node fixture for Claude's documented interactive login/status/logout subprocess contract.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

const home = process.env.CLAUDE_CONFIG_DIR;
if (!home || home !== process.env.FIXTURE_HOME || process.env.ANTHROPIC_API_KEY) process.exit(2);
const marker = NodePath.join(home, "fixture-session");
const [auth, command, method] = process.argv.slice(2);
if (auth !== "auth") process.exit(3);
if (command === "login") {
  if (method !== "--claudeai") process.exit(4);
  process.stdout.write("https://claude.ai/oauth/authorize?state=fixture\n");
  const lines = NodeReadline.createInterface({ input: process.stdin });
  lines.once("line", (line) => {
    if (line !== "fixture") process.exit(5);
    NodeFS.writeFileSync(marker, "signed-in");
    process.exit(0);
  });
} else if (command === "status") {
  process.stdout.write(
    JSON.stringify({ loggedIn: NodeFS.existsSync(marker), authMethod: "claude.ai" }),
  );
} else if (command === "logout") {
  NodeFS.rmSync(marker, { force: true });
} else process.exit(6);
