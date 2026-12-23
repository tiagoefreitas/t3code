import { describe, expect, it, vi } from "vite-plus/test";
import {
  OPENAI_API_REALTIME_CALLS_URL,
  OPENAI_CODEX_DEVICE_TOKEN_URL,
  OPENAI_CODEX_DEVICE_USER_CODE_URL,
  OPENAI_CODEX_DEVICE_VERIFICATION_URI,
  OPENAI_CODEX_REALTIME_CALLS_URL,
  OPENAI_CODEX_TOKEN_URL,
  OPENAI_CODEX_TRANSCRIBE_URL,
  buildMultipartWavBody,
  decodeChatGptAccountId,
  encodePcm16Wav,
  ensureFreshDirectCodexTokens,
  isOpenAiApiCreditsExhausted,
  makeDirectCodexVoiceOpener,
  pollDirectCodexDeviceAuth,
  refreshDirectCodexTokens,
  startDirectCodexDeviceAuth,
  transcribeDirectCodex,
  type DirectCodexTokens,
  type FetchLike,
} from "./directCodex.ts";
import { Atom, AtomRegistry } from "effect/reactivity";

function makeJwt(accountId: string): string {
  const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${encode({ alg: "RS256" })}.${encode({
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })}.sig`;
}

describe("directCodex", () => {
  it("decodes chatgpt_account_id from a JWT access token", () => {
    expect(decodeChatGptAccountId(makeJwt("acct-123"))).toBe("acct-123");
    expect(() => decodeChatGptAccountId("not-a-jwt")).toThrow();
  });

  it("encodes 16-bit PCM into a valid RIFF WAV header and multipart body", () => {
    const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    const wav = encodePcm16Wav(pcm, 16_000);
    expect(wav.byteLength).toBe(48);
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.slice(8, 12))).toBe("WAVE");
    expect(new TextDecoder().decode(wav.slice(36, 40))).toBe("data");
    const multipart = buildMultipartWavBody(wav, "BOUND");
    expect(multipart.contentType).toBe("multipart/form-data; boundary=BOUND");
    const text = new TextDecoder().decode(multipart.body);
    expect(text).toContain('filename="audio.wav"');
    expect(text).toContain("--BOUND--");
  });

  it("starts and polls device-code OAuth and exchanges tokens", async () => {
    const access = makeJwt("acct-device");
    let pollAttempts = 0;
    const fetchFn: FetchLike = vi.fn(async (url: string) => {
      if (url === OPENAI_CODEX_DEVICE_USER_CODE_URL) {
        return new Response(
          JSON.stringify({
            device_auth_id: "dev-1",
            user_code: "ABCD-EFGH",
            interval: "0",
          }),
          { status: 200 },
        );
      }
      if (url === OPENAI_CODEX_DEVICE_TOKEN_URL) {
        pollAttempts += 1;
        if (pollAttempts === 1) {
          return new Response(JSON.stringify({ error: "deviceauth_authorization_pending" }), {
            status: 403,
          });
        }
        return new Response(
          JSON.stringify({ authorization_code: "code-1", code_verifier: "verifier-1" }),
          { status: 200 },
        );
      }
      if (url === OPENAI_CODEX_TOKEN_URL) {
        return new Response(
          JSON.stringify({
            access_token: access,
            refresh_token: "rt-1",
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    vi.useFakeTimers();
    try {
      const device = await startDirectCodexDeviceAuth(fetchFn);
      expect(device).toEqual({
        deviceAuthId: "dev-1",
        userCode: "ABCD-EFGH",
        intervalSeconds: 2,
        verificationUri: OPENAI_CODEX_DEVICE_VERIFICATION_URI,
      });

      const pollPromise = pollDirectCodexDeviceAuth(fetchFn, device);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(2000);
      const tokens = await pollPromise;
      expect(tokens.accountId).toBe("acct-device");
      expect(tokens.access).toBe(access);
      expect(tokens.refresh).toBe("rt-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes expiring tokens via ensureFreshDirectCodexTokens", async () => {
    const freshAccess = makeJwt("acct-fresh");
    const fetchFn: FetchLike = vi.fn(async (url: string) => {
      expect(url).toBe(OPENAI_CODEX_TOKEN_URL);
      return new Response(
        JSON.stringify({
          access_token: freshAccess,
          refresh_token: "rt-new",
          expires_in: 7200,
        }),
        { status: 200 },
      );
    });
    const save = vi.fn(async () => {});
    const expired: DirectCodexTokens = {
      access: makeJwt("acct-old"),
      refresh: "rt-old",
      expires: 0,
      accountId: "acct-old",
    };

    const next = await ensureFreshDirectCodexTokens(fetchFn, expired, save);
    expect(next.accountId).toBe("acct-fresh");
    expect(next.refresh).toBe("rt-new");
    expect(save).toHaveBeenCalledWith(next);

    const directRefreshed = await refreshDirectCodexTokens(fetchFn, "rt-new");
    expect(directRefreshed.accountId).toBe("acct-fresh");
  });

  it("transcribes audio directly against chatgpt.com/backend-api/transcribe", async () => {
    const token: DirectCodexTokens = {
      access: makeJwt("acct-dict"),
      refresh: "rt",
      expires: Number.MAX_SAFE_INTEGER,
      accountId: "acct-dict",
    };
    const fetchFn: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(OPENAI_CODEX_TRANSCRIBE_URL);
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe(`Bearer ${token.access}`);
      expect(headers["chatgpt-account-id"]).toBe("acct-dict");
      expect(headers["Content-Type"]).toContain("multipart/form-data; boundary=");
      return new Response(JSON.stringify({ text: "  Olá mundo  " }), { status: 200 });
    });

    const text = await transcribeDirectCodex(
      fetchFn,
      async () => token,
      new Uint8Array([0, 0, 1, 0]),
    );
    expect(text).toBe("Olá mundo");
  });

  it("opens a direct realtime call and emits SDP answer and transcripts", async () => {
    const token: DirectCodexTokens = {
      access: makeJwt("acct-live"),
      refresh: "rt",
      expires: Number.MAX_SAFE_INTEGER,
      accountId: "acct-live",
    };
    const fetchFn: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(OPENAI_CODEX_REALTIME_CALLS_URL);
      const headers = init?.headers as Record<string, string>;
      expect(headers["openai-alpha"]).toBe("quicksilver=v2");
      expect(headers["chatgpt-account-id"]).toBe("acct-live");
      const parsed = JSON.parse(String(init?.body)) as { sdp: string; session: { model: string } };
      expect(parsed.sdp).toBe("v=0\r\noffer");
      expect(parsed.session.model).toBe("gpt-live-1.1-codex");
      return new Response("v=0\r\nanswer", { status: 201 });
    });

    const registry = AtomRegistry.make();
    const events = {
      readyState: "open",
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onopen: null as (() => void) | null,
      send: vi.fn(),
      close: vi.fn(),
    };
    const received: unknown[] = [];
    const errors: string[] = [];

    const open = makeDirectCodexVoiceOpener({
      creationSource: "mobile",
      appAtomRegistry: registry,
      threadState: () => Atom.make({ status: "loading" } as unknown as never) as unknown as never,
      getRegistry: async () => ({}) as never,
      getTokens: async () => token,
      fetchFn,
      uuid: () => "uuid-1",
    });

    const stop = open(
      {
        environmentId: "env-any",
        threadId: "thread-1",
        offerSdp: "v=0\r\noffer",
        binding: {
          instanceId: "antigravity",
          driver: "antigravity",
          providerThreadId: null,
          model: "gemini-4-neon",
        },
        events,
      },
      {
        onEvent: (event) => received.push(event),
        onError: (msg) => errors.push(msg),
        onEnd: () => {},
      },
    );

    await vi.waitFor(() => {
      expect(received).toContainEqual({ type: "answer", sdp: "v=0\r\nanswer" });
      expect(received).toContainEqual({ type: "started" });
    });

    events.onmessage?.({
      data: JSON.stringify({
        type: "input_transcript.added",
        item: { transcript: "Hello from iPhone" },
      }),
    });
    expect(received).toContainEqual({
      type: "transcript.done",
      role: "user",
      text: "Hello from iPhone",
    });
    expect(errors).toEqual([]);
    stop();
  });

  it("uses OpenAI API credits first and falls back to ChatGPT subscription when credits run out", async () => {
    const token: DirectCodexTokens = {
      access: makeJwt("acct-sub"),
      refresh: "rt",
      expires: Number.MAX_SAFE_INTEGER,
      accountId: "acct-sub",
    };
    const calls: string[] = [];
    let failWithQuota = false;
    const fetchFn: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url === OPENAI_API_REALTIME_CALLS_URL) {
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe("Bearer sk-test-credits-123456");
        expect(headers["Content-Type"]).toContain("multipart/form-data; boundary=");
        expect(String(init?.body)).toContain('"type":"realtime"');
        expect(String(init?.body)).toContain('"delegate_to_thread"');
        if (failWithQuota) {
          return new Response(
            JSON.stringify({
              error: { code: "insufficient_quota", message: "You exceeded your current quota" },
            }),
            { status: 429 },
          );
        }
        return new Response("v=0\r\napi-answer", { status: 201 });
      }
      expect(url).toBe(OPENAI_CODEX_REALTIME_CALLS_URL);
      return new Response("v=0\r\nsub-answer", { status: 201 });
    });

    const registry = AtomRegistry.make();
    const open = makeDirectCodexVoiceOpener({
      creationSource: "web",
      appAtomRegistry: registry,
      threadState: () => Atom.make({ status: "loading" } as unknown as never) as unknown as never,
      getRegistry: async () => ({}) as never,
      getTokens: async () => token,
      getOpenAiApiKey: async () => "sk-test-credits-123456",
      fetchFn,
      uuid: () => "uuid-api",
    });

    const target = {
      environmentId: "env-any",
      threadId: "thread-1",
      offerSdp: "v=0\r\noffer",
      binding: {
        instanceId: "antigravity",
        driver: "antigravity" as const,
        providerThreadId: null,
        model: "gemini-4-neon",
      },
    };

    // 1) First call uses API credits directly and handles OpenAI Realtime API transcripts
    const received1: unknown[] = [];
    const events1 = {
      readyState: "open",
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onopen: null as (() => void) | null,
      send: vi.fn(),
      close: vi.fn(),
    };
    const stop1 = open(
      { ...target, events: events1 },
      {
        onEvent: (event) => received1.push(event),
        onError: (msg) => {
          throw new Error(msg);
        },
        onEnd: () => {},
      },
    );
    await vi.waitFor(() => {
      expect(received1).toContainEqual({ type: "answer", sdp: "v=0\r\napi-answer" });
      expect(received1).toContainEqual({ type: "started" });
    });
    events1.onmessage?.({
      data: JSON.stringify({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "Olá no modo API",
      }),
    });
    events1.onmessage?.({
      data: JSON.stringify({
        type: "response.output_audio_transcript.delta",
        delta: "Resposta ",
      }),
    });
    events1.onmessage?.({
      data: JSON.stringify({
        type: "response.output_audio_transcript.done",
        transcript: "Resposta em português",
      }),
    });
    expect(received1).toContainEqual({
      type: "transcript.done",
      role: "user",
      text: "Olá no modo API",
    });
    expect(received1).toContainEqual({
      type: "transcript.delta",
      role: "assistant",
      delta: "Resposta ",
    });
    expect(received1).toContainEqual({
      type: "transcript.done",
      role: "assistant",
      text: "Resposta em português",
    });
    stop1();

    // 2) Once API credits run out (429 insufficient_quota), immediately falls back to subscription
    failWithQuota = true;
    const received2: unknown[] = [];
    const stop2 = open(
      { ...target },
      {
        onEvent: (event) => received2.push(event),
        onError: (msg) => {
          throw new Error(msg);
        },
        onEnd: () => {},
      },
    );
    await vi.waitFor(() => {
      expect(received2).toContainEqual({ type: "answer", sdp: "v=0\r\nsub-answer" });
      expect(received2).toContainEqual({ type: "started" });
    });
    stop2();

    // 3) Next call during cooldown skips exhausted API and goes straight to subscription
    const received3: unknown[] = [];
    const stop3 = open(
      { ...target },
      {
        onEvent: (event) => received3.push(event),
        onError: (msg) => {
          throw new Error(msg);
        },
        onEnd: () => {},
      },
    );
    await vi.waitFor(() => {
      expect(received3).toContainEqual({ type: "answer", sdp: "v=0\r\nsub-answer" });
    });
    stop3();

    expect(calls).toEqual([
      OPENAI_API_REALTIME_CALLS_URL,
      OPENAI_API_REALTIME_CALLS_URL,
      OPENAI_CODEX_REALTIME_CALLS_URL,
      OPENAI_CODEX_REALTIME_CALLS_URL,
    ]);
    expect(isOpenAiApiCreditsExhausted(402, "")).toBe(true);
    expect(isOpenAiApiCreditsExhausted(429, '{"error":{"code":"rate_limit_exceeded"}}')).toBe(
      false,
    );
  });
});
