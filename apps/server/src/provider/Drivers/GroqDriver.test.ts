import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";
import { vi } from "vite-plus/test";

import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import { makeGroqAdapter } from "../../orchestration-v2/Adapters/GroqAdapterV2.ts";
import { makeGroqConnection } from "./GroqDriver.ts";

const first = ProviderInstanceId.make("groq-account-01234567-1234-4123-8123-abcdef123456");
const second = ProviderInstanceId.make("groq-account-01234567-1234-4123-8123-abcdef123457");
const runtimePolicy = {
  cwd: ".",
  runtimeMode: "approval-required",
  interactionMode: "default",
} as const;

it.effect(
  "routes concurrent Groq turns to the selected keys and refuses cross-profile resumption",
  () => {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      assert.equal(String(url), "https://api.groq.com/openai/v1/chat/completions");
      assert.equal(init?.redirect, "error");
      const { model, messages } = JSON.parse(String(init?.body));
      assert.deepEqual(messages, [{ role: "user", content: model }]);
      const authorization = new Headers(init?.headers).get("authorization");
      assert.equal(authorization, "Bearer fixture-" + model);
      return Response.json({ choices: [{ message: { content: "Answer for " + model } }] });
    });
    return Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const sessions = yield* Effect.forEach(
        [first, second],
        (instanceId, i) =>
          Effect.gen(function* () {
            const model = "model-" + i;
            const connection = makeGroqConnection(instanceId, "fixture-" + model, http);
            const adapter = makeGroqAdapter(instanceId, connection.chat);
            const threadId = ThreadId.make("thread-" + i);
            const modelSelection = { instanceId, model };
            const session = yield* adapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("session-" + i),
              modelSelection,
              runtimePolicy,
            });
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
            });
            const turn = makeTurnInput({
              threadId,
              instanceId,
              modelSelection,
              providerThread,
              runtimePolicy,
              now: yield* DateTime.now,
              messageText: model,
            });
            yield* session.startTurn(turn);
            const events = yield* Stream.runCollect(
              session.events.pipe(Stream.takeUntil((e) => e.type === "turn.terminal")),
            );
            assert.deepEqual(
              events.map((e) => e.type),
              ["provider_turn.updated", "message.updated", "turn_item.updated", "turn.terminal"],
            );
            assert.equal(
              events.find((e) => e.type === "message.updated")?.message.text,
              "Answer for " + model,
            );
            return { session, providerThread, turn };
          }),
        { concurrency: "unbounded" },
      );
      yield* Effect.flip(
        sessions[0]!.session.resumeThread({ providerThread: sessions[1]!.providerThread }),
      );
      yield* Effect.flip(
        sessions[1]!.session.startTurn({
          ...sessions[1]!.turn,
          modelSelection: sessions[0]!.turn.modelSelection,
        }),
      );
      yield* Effect.flip(
        sessions[0]!.session.ensureThread({
          threadId: sessions[0]!.turn.threadId,
          modelSelection: sessions[1]!.turn.modelSelection,
          runtimePolicy,
        }),
      );
      assert.equal(upstream.mock.calls.length, 2);
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
  },
);

it.effect("cancels an active Groq request only from its owner and emits one terminal event", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const cancelled = yield* Deferred.make<void>();
    const threadId = ThreadId.make("groq-active");
    const modelSelection = { instanceId: first, model: "test-chat" };
    const adapter = makeGroqAdapter(first, () =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
      ),
    );
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("active"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
    const turn = makeTurnInput({
      threadId,
      instanceId: first,
      modelSelection,
      providerThread,
      runtimePolicy,
      now: yield* DateTime.now,
      messageText: "pending",
    });
    yield* session.startTurn(turn);
    yield* Deferred.await(started);
    const event = yield* Stream.runHead(session.events);
    if (event._tag !== "Some" || event.value.type !== "provider_turn.updated")
      return assert.fail("Expected a running turn");
    const providerTurnId = event.value.providerTurn.id;
    yield* session.interruptTurn({
      providerThread: { ...providerThread, providerInstanceId: second },
      providerTurnId,
    });
    assert.isFalse(yield* Deferred.isDone(cancelled));
    yield* Effect.flip(session.startTurn(turn));
    yield* session.interruptTurn({ providerThread, providerTurnId });
    yield* Deferred.await(cancelled);
    const completed = yield* Stream.runHead(session.events);
    if (completed._tag !== "Some" || completed.value.type !== "turn.terminal")
      return assert.fail("Expected terminal event");
    assert.equal(completed.value.status, "interrupted");
  }),
);

it.effect(
  "validates model access, sanitizes errors and never retries with another credential",
  () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ error: { message: "echo fixture-value" } }, { status: 401 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [
            { id: "test-chat" },
            { id: "whisper-large" },
            { id: "old", active: false },
            { id: "test-chat" },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json({}, { status: 429 }));
    return Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const connection = makeGroqConnection(first, "fixture-value", http);
      const failure = yield* Effect.flip(connection.listModels);
      assert.equal(failure.status, 401);
      assert.notInclude(JSON.stringify(failure), "fixture-value");
      assert.deepEqual(
        (yield* connection.listModels).map((m) => m.slug),
        ["test-chat"],
      );
      const limited = yield* Effect.flip(
        connection.chat({ instanceId: first, model: "test-chat" }, []),
      );
      assert.equal(limited.status, 429);
      yield* Effect.flip(connection.chat({ instanceId: second, model: "test-chat" }, []));
      yield* Effect.flip(makeGroqConnection(second, "", http).listModels);
      assert.equal(upstream.mock.calls.length, 3);
      assert.equal(String(upstream.mock.calls[0]?.[0]), "https://api.groq.com/openai/v1/models");
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
  },
);
