import {
  GroqSettings,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
  settingsSecretLiteral,
  TextGenerationError,
} from "@t3tools/contracts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  decodeJsonReply,
  fromRunner,
  withoutInvestigation,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { makeGroqAdapter } from "../../orchestration-v2/Adapters/GroqAdapterV2.ts";

const driverKind = ProviderDriverKind.make("groq");
const catalog = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      active: Schema.optional(Schema.Boolean),
    }),
  ),
});
const completion = Schema.Struct({
  choices: Schema.Array(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) })),
});

export interface GroqMessage {
  readonly role: "user" | "assistant" | "system";
  readonly content: string;
}

export class GroqError extends Schema.TaggedError<GroqError>()("GroqError", {
  detail: Schema.String,
  status: Schema.optional(Schema.Number),
}) {}

const decodeGroqSettings = Schema.decodeSync(GroqSettings);
const isGroqError = Schema.is(GroqError);
const error = (detail: string, status?: number) => new GroqError({ detail, status });

// Keep authentication in this instance's closure. Neither HTTP failures nor response bodies
// cross into events or diagnostics, including when the upstream echoes a rejected credential.
export function makeGroqConnection(
  instanceId: ProviderInstanceId,
  key: string,
  http: HttpClient.HttpClient,
) {
  const send = Effect.fn("Groq.request")(function* (request: HttpClientRequest.HttpClientRequest) {
    if (!key || /\s/u.test(key)) return yield* error("Enter a valid Groq API key.", 401);
    const response = yield* http.execute(HttpClientRequest.bearerToken(request, key)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError(() => error("Could not connect to Groq.")),
    );
    const status = response.status;
    const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
    if (status === 401 || status === 403)
      return yield* error(
        "Groq rejected this profile's API key. Update it in provider settings.",
        status,
      );
    if (status === 429)
      return yield* error("Groq rate limit reached for this profile. Try again later.", status);
    if (status < 200 || status >= 300)
      return yield* error(
        `Groq request failed (HTTP ${status}). Check the model and prompt length.`,
        status,
      );
    return body;
  });
  const listModels = send(HttpClientRequest.get("https://api.groq.com/openai/v1/models")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(catalog)),
    Effect.mapError((cause) =>
      isGroqError(cause) ? cause : error("Groq returned an invalid model list."),
    ),
    Effect.map(({ data }) =>
      Array.from(
        new Set(
          data.flatMap(({ id, active }) =>
            active === false ||
            /whisper|tts|speech|orpheus|playai|guard|embed/iu.test(id) ||
            !/^[a-zA-Z0-9][a-zA-Z0-9._\-/:]{0,199}$/u.test(id) ||
            id.includes(key)
              ? []
              : [id],
          ),
        ),
      )
        .toSorted()
        .map((slug, i): ServerProviderModel => ({
          slug,
          name: slug,
          isDefault: i === 0,
          isCustom: false,
          capabilities: null,
        })),
    ),
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(error("Groq model lookup timed out.")),
    }),
  );
  const chat = Effect.fn("Groq.chat")(function* (
    selection: { readonly instanceId: ProviderInstanceId; readonly model: string },
    messages: ReadonlyArray<GroqMessage>,
  ) {
    if (selection.instanceId !== instanceId)
      return yield* error("The selected Groq profile changed. Select the account again.");
    const body = yield* send(
      HttpClientRequest.post("https://api.groq.com/openai/v1/chat/completions").pipe(
        HttpClientRequest.bodyJsonUnsafe({ model: selection.model, messages }),
      ),
    ).pipe(
      Effect.timeoutOrElse({
        duration: "2 minutes",
        orElse: () => Effect.fail(error("Groq response timed out.")),
      }),
    );
    const result = yield* Schema.decodeUnknownEffect(completion)(body).pipe(
      Effect.mapError(() => error("Groq returned an invalid chat response.")),
    );
    const text = result.choices[0]?.message.content;
    if (!text?.trim() || text.includes(key)) return yield* error("Groq returned no usable text.");
    return text;
  });
  return { listModels, chat };
}

export type GroqDriverEnv = HttpClient.HttpClient | ProviderHost.ProviderHost;
export const GroqDriver: ProviderDriver<GroqSettings, GroqDriverEnv> = {
  driverKind,
  metadata: { displayName: "Groq", supportsMultipleInstances: true, hasDefaultInstance: false },
  configSchema: GroqSettings,
  defaultConfig: () => decodeGroqSettings({}),
  create: Effect.fn("GroqDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    enabled,
    config,
  }) {
    const continuationIdentity = defaultProviderContinuationIdentity({ driverKind, instanceId });
    const connection = makeGroqConnection(
      instanceId,
      enabled ? settingsSecretLiteral(config.apiKey).trim() : "",
      yield* HttpClient.HttpClient,
    );
    const probe = Effect.fn("Groq.probe")(function* (check: boolean) {
      const result = check && enabled ? yield* Effect.result(connection.listModels) : undefined;
      const models = result?._tag === "Success" ? result.success : [];
      const failure = result?._tag === "Failure" ? result.failure : undefined;
      const rejected = failure?.status === 401 || failure?.status === 403;
      return {
        ...buildServerProvider({
          presentation: {
            displayName: displayName ?? "Groq",
            badgeLabel: "Chat",
            showInteractionModeToggle: false,
            supportsConversationRollback: false,
          },
          enabled,
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          models,
          probe: {
            installed: true,
            version: null,
            status: failure ? "error" : models.length ? "ready" : "warning",
            auth: {
              status: rejected
                ? "unauthenticated"
                : result?._tag === "Success"
                  ? "authenticated"
                  : "unknown",
            },
            ...(failure
              ? { message: failure.detail }
              : result && !models.length
                ? { message: "Groq returned no chat models for this key." }
                : {}),
          },
        }),
        instanceId,
        driver: driverKind,
        ...(accentColor ? { accentColor } : {}),
        continuation: { groupKey: continuationIdentity.continuationKey },
      } satisfies ServerProvider;
    });
    const settings = yield* makeProviderSnapshotSettingsSource({ enabled });
    const snapshot = yield* makeManagedServerProvider({
      ...settings,
      resolveMaintenance: () =>
        Effect.succeed({ provider: driverKind, packageName: null, update: null }),
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: () => probe(false),
      checkProvider: probe(true),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            cause,
            driver: driverKind,
            instanceId,
            detail: "Could not initialize Groq.",
          }),
      ),
    );
    // A revoked key can surface between health checks. Revalidate only this instance.
    const chat = (
      selection: Parameters<typeof connection.chat>[0],
      messages: ReadonlyArray<GroqMessage>,
    ) =>
      connection
        .chat(selection, messages)
        .pipe(
          Effect.tapError((failure) =>
            failure.status === 401 || failure.status === 403
              ? snapshot.refresh.pipe(Effect.ignoreCause())
              : Effect.void,
          ),
        );
    return {
      instanceId,
      displayName,
      accentColor,
      driverKind,
      continuationIdentity,
      enabled,
      snapshot,
      orchestrationAdapter: makeGroqAdapter(instanceId, chat),
      textGeneration: fromRunner(
        "Groq",
        withoutInvestigation("Groq", (request) =>
          chat(request.modelSelection, [{ role: "user", content: request.prompt }]).pipe(
            Effect.mapError(
              (cause) =>
                new TextGenerationError({ operation: request.operation, detail: cause.detail }),
            ),
            Effect.flatMap((text) => decodeJsonReply(request, "Groq", text)),
          ),
        ),
      ),
    };
  }),
};
