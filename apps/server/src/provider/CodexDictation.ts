import { CloudSpeechError, EnvironmentSpeechTranscriptionResult } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import type * as CodexClient from "effect-codex-app-server/client";
import { codexAllowsSubscriptionVoice } from "./CodexProvider.ts";

const failed = (reason: CloudSpeechError["reason"]) =>
  new CloudSpeechError({ provider: "codex", reason });

// The helper is private to this provider instance, with protocol logging off. Recheck the
// login and route for each recording, even when the last provider snapshot looked eligible.
export const readDictationLogin = Effect.fn("CodexDictation.readLogin")(function* (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
) {
  const account = yield* client.request("account/read", { refreshToken: false });
  const { config } = yield* client.request("config/read", { includeLayers: false });
  if (!codexAllowsSubscriptionVoice(account, config)) return null;
  const status = yield* client.request("getAuthStatus", {
    includeToken: true,
    refreshToken: false,
  });
  if (status.authMethod !== "chatgpt" || !status.requiresOpenaiAuth || !status.authToken)
    return null;
  return Redacted.make(status.authToken);
});

// Match the Codex backend client's transcribe_audio request. The only upstream form field is
// the finished clip. No model, prompt, locale, project name, or surrounding draft is sent.
export const transcribeCodexAudio = Effect.fn("CodexDictation.transcribe")(
  function* <E>(
    http: HttpClient.HttpClient,
    login: Effect.Effect<Redacted.Redacted<string> | null, E>,
    audio: ArrayBuffer,
  ) {
    const unavailable = () => failed("unavailable");
    const authorization = yield* login.pipe(Effect.mapError(unavailable));
    if (!authorization) return yield* failed("subscription-unavailable");
    const form = new FormData();
    form.set("file", new Blob([audio], { type: "audio/wav" }), "audio.wav");
    const request = HttpClientRequest.post("https://chatgpt.com/backend-api/transcribe").pipe(
      HttpClientRequest.bearerToken(authorization),
      HttpClientRequest.bodyFormData(form),
    );
    // The provider helper retries its own reads. Never replay a recording on an upstream error.
    const response = yield* http
      .execute(request)
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(unavailable),
      );
    if (response.status === 429) return yield* failed("rate-limit");
    if ([401, 402, 403].includes(response.status)) return yield* failed("subscription-rejected");
    if (response.status < 200 || response.status >= 300) return yield* unavailable();
    const { text } = yield* HttpClientResponse.schemaBodyJson(EnvironmentSpeechTranscriptionResult)(
      response,
    ).pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(64 * 1024)),
      Effect.mapError(unavailable),
    );
    return text;
  },
  (effect) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: "2 minutes",
        orElse: () => Effect.fail(failed("unavailable")),
      }),
    ),
);
