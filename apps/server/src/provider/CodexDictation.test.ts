import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient, HttpClient } from "effect/http";
import type * as CodexClient from "effect-codex-app-server/client";
import { expect, vi } from "vite-plus/test";
import { readDictationLogin, transcribeCodexAudio } from "./CodexDictation.ts";

function loginFixture(input: { account?: string; provider?: string; authMethod?: string }) {
  const request = vi.fn((method: string) => {
    switch (method) {
      case "account/read":
        return Effect.succeed({
          requiresOpenaiAuth: true,
          account: { type: input.account ?? "chatgpt" },
        });
      case "config/read":
        return Effect.succeed({ config: { model_provider: input.provider ?? "openai" } });
      case "getAuthStatus":
        return Effect.succeed({
          authMethod: input.authMethod ?? "chatgpt",
          authToken: "fixture",
          requiresOpenaiAuth: true,
        });
      default:
        return Effect.die("Dictation must not start a conversation");
    }
  });
  const client = { request } as unknown as Pick<
    CodexClient.CodexAppServerClient["Service"],
    "request"
  >;
  return { request, login: readDictationLogin(client) };
}

it.effect("only posts the finished clip to Codex, with no redirects or language override", () =>
  Effect.gen(function* () {
    const { request, login } = loginFixture({});
    const http = yield* HttpClient.HttpClient;
    const upstream = vi.fn<typeof fetch>(async () =>
      Response.json({ text: "Amanhã. See you then." }),
    );
    const audio = new Uint8Array([5, 2, 8, 4]);
    const result = yield* transcribeCodexAudio(http, login, audio.buffer).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toBe("Amanhã. See you then.");
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "account/read",
      "config/read",
      "getAuthStatus",
    ]);
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://chatgpt.com/backend-api/transcribe");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
    const form = init?.body as FormData;
    expect([...form.keys()]).toEqual(["file"]);
    const file = form.get("file") as File;
    expect(file.type).toBe("audio/wav");
    expect(file.name).toBe("audio.wav");
    expect(new Uint8Array(yield* Effect.promise(() => file.arrayBuffer()))).toEqual(audio);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect.each([{ account: "apiKey" }, { provider: "custom" }, { authMethod: "apiKey" }])(
  "rejects a non-subscription account or provider before audio leaves the host (%o)",
  (fixture) =>
    Effect.gen(function* () {
      const { request, login } = loginFixture(fixture);
      const http = yield* HttpClient.HttpClient;
      const upstream = vi.fn<typeof fetch>();
      const error = yield* transcribeCodexAudio(http, login, new ArrayBuffer(4)).pipe(
        Effect.provideService(FetchHttpClient.Fetch, upstream),
        Effect.flip,
      );
      if (!("authMethod" in fixture))
        expect(request.mock.calls.map(([method]) => method)).not.toContain("getAuthStatus");
      expect(error.reason).toBe("subscription-unavailable");
      expect(upstream).not.toHaveBeenCalled();
    }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect.each([
  [401, "subscription-rejected"],
  [403, "subscription-rejected"],
  [429, "rate-limit"],
  [307, "unavailable"],
  [500, "unavailable"],
  [200, "unavailable"],
] as const)(
  "does not retry, follow redirects, or expose upstream content (%s)",
  ([status, reason]) =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json(
          { detail: "private diagnostic" },
          { status, headers: { location: "https://other.invalid" } },
        ),
      );
      const http = yield* HttpClient.HttpClient;
      const failure = yield* transcribeCodexAudio(
        http,
        Effect.succeed(Redacted.make("fixture")),
        new ArrayBuffer(4),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
      expect(upstream).toHaveBeenCalledOnce();
      expect(failure.reason).toBe(reason);
      expect(JSON.stringify(failure)).not.toMatch(/private diagnostic|fixture/);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
);
