import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  createProviderAccount,
  providerAccountHome,
  type ProviderAuthState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeClaudeAuth } from "../ClaudeAuth.ts";
import { makeCodexCliAuth } from "../CodexCliAuth.ts";
import {
  accountConfigurationProblem,
  accountEnvironment,
  prepareAccountHome,
} from "./ProviderAccounts.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.live.each(["codex", "claudeAgent"] as const)(
  "keeps concurrent %s sign-ins, reauthentication and logout isolated",
  (driver) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-accounts-" });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const peer = path.resolve(
        import.meta.dirname,
        "../testFixtures",
        driver === "codex" ? "codexLoginMockPeer.mjs" : "claudeAccountPeer.mjs",
      );
      const fixture = ChildProcessSpawner.make((cmd) =>
        ChildProcess.isStandardCommand(cmd)
          ? spawner.spawn(ChildProcess.make(process.execPath, [peer, ...cmd.args], cmd.options))
          : spawner.spawn(cmd),
      );
      const profiles = yield* Effect.forEach(
        ["Work", "School"],
        (name, index) =>
          Effect.gen(function* () {
            const { instanceId, config } = createProviderAccount(
              driver,
              name,
              `18df1917-8313-4f56-8091-850687fbb90${index}`,
            );
            assert.isUndefined(accountConfigurationProblem(instanceId, config));
            assert.isDefined(
              accountConfigurationProblem(instanceId, {
                ...config,
                config: { homePath: "~/.codex" },
              }),
            );
            assert.isDefined(
              accountConfigurationProblem(instanceId, {
                ...config,
                config: {
                  homePath: providerAccountHome(instanceId),
                  launchArgs: "--config override",
                },
              }),
            );
            const dir = path.join(root, ".t3", "accounts", instanceId);
            const prepare = prepareAccountHome(instanceId, config.driver).pipe(
              Effect.provideService(HostProcess.HomeDirectory, root),
            );
            yield* prepare;
            const marker = path.join(dir, "fixture-session");
            const base = {
              OPENAI_API_KEY: "fixture",
              ANTHROPIC_API_KEY: "fixture",
              OpenAI_Api_Key: "fixture",
              Claude_Config_dir: "other",
              CODEX_HOME: "other",
              CLAUDE_CODE_OAUTH_TOKEN: "fixture",
              FIXTURE_HOME: dir,
              T3_CODEX_LOGIN_LOG: path.join(dir, "fixture.jsonl"),
            };
            const environment = accountEnvironment(base, driver, dir);
            assert.equal(base.CODEX_HOME, "other");
            assert.isUndefined(environment.OpenAI_Api_Key);
            assert.isUndefined(environment.CLAUDE_CODE_OAUTH_TOKEN);
            assert.isUndefined(environment.Claude_Config_dir);
            const credentialKey = driver + ":" + dir;
            const options = { instanceId, credentialKey, onChanged: Effect.void };
            const auth = yield* (
              driver === "codex"
                ? makeCodexCliAuth({
                    ...options,
                    launch: { binaryPath: process.execPath, homePath: dir, environment },
                  })
                : makeClaudeAuth({ ...options, binaryPath: process.execPath, environment })
            ).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fixture),
              Effect.provideService(HostProcess.HomeDirectory, root),
            );
            const waitFor = (phase: ProviderAuthState["phase"]) =>
              auth.subscribe("client").pipe(
                Stream.filter((s) => s.phase === phase || s.phase === "failed"),
                Stream.runHead,
                Effect.map(Option.getOrThrow),
              );
            const login = Effect.gen(function* () {
              yield* auth.start("client", Effect.void, undefined, undefined, "client");
              if (driver === "claudeAgent") {
                const prompt = yield* waitFor("waiting");
                assert.equal(prompt.phase, "waiting");
                yield* auth.complete("client", { flowId: prompt.flowId!, callbackUrl: "fixture" });
              }
              const done = yield* waitFor("succeeded");
              assert.equal(done.phase, "succeeded");
              assert.deepEqual(
                done.methods?.map((m) => m.id),
                [driver === "codex" ? "chatgpt" : "claudeai"],
              );
              assert.isTrue(yield* fs.exists(marker));
            });
            yield* login;
            return { marker, prepare, auth, login, instanceId, config };
          }),
        { concurrency: "unbounded" },
      );
      const [one, two] = [profiles[0]!, profiles[1]!];
      assert.notEqual(one.auth.credentialBinding?.key, two.auth.credentialBinding?.key);
      assert.isDefined(accountConfigurationProblem(one.instanceId, two.config));
      assert.isUndefined(
        accountConfigurationProblem(one.instanceId, { ...one.config, displayName: "Renamed" }),
      );
      yield* one.prepare;
      assert.isTrue(yield* fs.exists(one.marker));
      yield* one.auth.logout(Effect.void);
      assert.isFalse(yield* fs.exists(one.marker));
      assert.isTrue(yield* fs.exists(two.marker));
      yield* one.login;
      yield* two.auth.logout(Effect.void);
      assert.isFalse(yield* fs.exists(two.marker));
      assert.isTrue(yield* fs.exists(one.marker));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
