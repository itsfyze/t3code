import {
  ClaudeSettings,
  CodexSettings,
  isProviderAccount,
  providerAccountHome,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const decodeCodex = Schema.decodeUnknownOption(CodexSettings);
const decodeClaude = Schema.decodeUnknownOption(ClaudeSettings);

/** A settings import or an older client must not rebind a saved account to the host login. */
export function accountConfigurationProblem(
  instanceId: string,
  entry: ProviderInstanceConfig,
): string | undefined {
  if (!isProviderAccount(instanceId)) return undefined;
  if (!instanceId.startsWith(`${entry.driver}-account-`)) {
    return "This account belongs to another provider. Restore the original provider settings.";
  }
  if (entry.driver === "groq") return undefined;
  const config =
    entry.driver === "codex"
      ? Option.getOrUndefined(decodeCodex(entry.config))
      : Option.getOrUndefined(decodeClaude(entry.config));
  if (
    !config ||
    config.homePath !== providerAccountHome(instanceId) ||
    config.launchArgs ||
    ("shadowHomePath" in config && (config.shadowHomePath || config.setupMode !== "existing")) ||
    entry.environment?.length
  ) {
    return "This account needs its original private home without launch or environment overrides.";
  }
  return undefined;
}

export function isAccountHome(home: string | undefined): boolean {
  const id = home && /[\\/]\.t3[\\/]accounts[\\/]([^\\/]+)$/u.exec(home)?.[1];
  return !!id && isProviderAccount(id);
}

export const prepareAccountHome = Effect.fn("ProviderAccounts.prepareAccountHome")(function* (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
) {
  if (!isProviderAccount(instanceId)) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = expandHomePath(
    providerAccountHome(instanceId),
    yield* HostProcess.HomeDirectory,
  );
  const unsafe = new ProviderDriverError({
    instanceId,
    driver,
    detail: "Could not prepare a private account directory. Check its permissions and links.",
  });
  for (const folder of [path.dirname(directory), directory]) {
    yield* fs
      .makeDirectory(folder, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(() => unsafe));
    const info = yield* fs.lstat(folder).pipe(Effect.mapError(() => unsafe));
    if (info.type !== "Directory") return yield* unsafe;
    if ((yield* HostProcess.Platform) !== "win32" && (info.mode & 0o077) !== 0) {
      yield* fs.chmod(folder, 0o700).pipe(Effect.mapError(() => unsafe));
    }
  }
  const credentialFiles =
    driver === "codex"
      ? ["auth.json", "config.toml", "auth.lock"]
      : [".credentials.json", ".claude.json", "settings.json"];
  const configFile = driver === "codex" ? "config.toml" : "settings.json";
  for (const file of credentialFiles) {
    const info = yield* fs.lstat(path.join(directory, file)).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.mapError(() => unsafe),
    );
    if (info && (info.type !== "File" || Option.exists(info.nlink, (links) => links > 1n))) {
      return yield* unsafe;
    }
    // A terminal opened for the profile must use the same sign-in store as the app.
    // Never overwrite customizations the CLI or the owner subsequently writes here.
    if (file === configFile && !info) {
      const defaults =
        driver === "codex"
          ? 'cli_auth_credentials_store = "auto"\nforced_login_method = "chatgpt"\n'
          : '{"forceLoginMethod":"claudeai"}\n';
      yield* fs
        .writeFileString(path.join(directory, file), defaults, { mode: 0o600, flag: "wx" })
        .pipe(Effect.mapError(() => unsafe));
    }
  }
});

// Windows passes the first case-insensitive spelling of each name to a child. Filter all spellings.
export function isAccountEnvironmentOverride(name: string): boolean {
  const key = name.toUpperCase();
  return (
    key !== "CODEX_CA_CERTIFICATE" &&
    /^(?:(?:OPENAI|AZURE_OPENAI|CODEX|CHATGPT|CLAUDE|ANTHROPIC|GROQ|XAI)_|(?:ACCESS_TOKEN|CLAUDECODE|T3CODE_CODEX_LAUNCH_ARGS)$)/u.test(
      key,
    )
  );
}

export function accountEnvironment(
  environment: NodeJS.ProcessEnv,
  driver: "codex" | "claudeAgent",
  directory: string,
): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(environment).filter(([name]) => !isAccountEnvironmentOverride(name)),
  );
  return driver === "codex"
    ? { ...env, CODEX_HOME: directory }
    : {
        ...env,
        CLAUDE_CODE_ENTRYPOINT: "t3-code",
        CLAUDE_CONFIG_DIR: directory,
        // Claude can otherwise fall back to the ant CLI's active profile when a login expires.
        ANTHROPIC_CONFIG_DIR: `${directory}/anthropic`,
      };
}
