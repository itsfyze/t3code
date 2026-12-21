// oxlint-disable-next-line effecttsgo/node-builtin-import -- Binary stdin/stdout only. Never put credentials in arguments, environment or process diagnostics.
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { SecretStoreSecureError } from "./ServerSecretStore.ts";

const prefix = Buffer.from("T3-DPAPI-1\0");
const field = (value: string) => Buffer.from(value).toString("base64url");
const suffix = `-${field("groq")}-${field("apiKey")}`;
const isGroqKey = (slot: string) => slot.startsWith("provider-config-") && slot.endsWith(suffix);
const denied = () =>
  new SecretStoreSecureError({
    resource: "Groq profile key",
    cause: "Windows credential protection unavailable.",
  });

// The desktop server can run independently of Electron. Bind the ciphertext both to the
// Windows user and to this exact settings slot. A backup from another user cannot log in.
const transform = Effect.fn("ProviderKeyProtection.transform")(function* (
  slot: string,
  bytes: Uint8Array,
  operation: "Protect" | "Unprotect",
) {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  if (!root || !path.isAbsolute(root)) return yield* denied();
  const executable = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$stream=[IO.MemoryStream]::new()",
    "[Console]::OpenStandardInput().CopyTo($stream)",
    `$binding=[Convert]::FromBase64String('${Buffer.from(slot).toString("base64")}')`,
    `$result=[Security.Cryptography.ProtectedData]::${operation}($stream.ToArray(),$binding,[Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::OpenStandardOutput().Write($result,0,$result.Length)",
  ].join(";");
  return yield* Effect.callback<Uint8Array, SecretStoreSecureError>((resume, signal) => {
    const child = NodeChildProcess.execFile(
      executable,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      {
        encoding: "buffer",
        windowsHide: true,
        timeout: 15000,
        signal,
        cwd: root,
        maxBuffer: 65536,
      },
      (failure, output) =>
        resume(failure || !output.length ? Effect.fail(denied()) : Effect.succeed(output)),
    );
    child.stdin?.on("error", () => resume(Effect.fail(denied())));
    child.stdin?.end(bytes);
  });
});

export const protectProviderKey = (slot: string, bytes: Uint8Array) =>
  !isGroqKey(slot)
    ? Effect.succeed(bytes)
    : Effect.gen(function* () {
        if (!(yield* HostProcess.isWindows)) return bytes;
        const protectedBytes = yield* transform(slot, bytes, "Protect");
        return Buffer.concat([prefix, protectedBytes]);
      });

export const readProviderKey = (slot: string, bytes: Uint8Array) =>
  !isGroqKey(slot)
    ? Effect.succeed(bytes)
    : Effect.gen(function* () {
        const protectedKey = prefix.equals(bytes.subarray(0, prefix.length));
        if (!(yield* HostProcess.isWindows)) return protectedKey ? new Uint8Array() : bytes;
        if (!protectedKey) return new Uint8Array();
        // Keep the stored bytes for recovery. An unreadable profile must not block other accounts.
        return yield* transform(slot, bytes.subarray(prefix.length), "Unprotect").pipe(
          Effect.orElseSucceed(() => new Uint8Array()),
        );
      });
