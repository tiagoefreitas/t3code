// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Device-code polling, token expiry checks, and Realtime calls own their timers and epoch timestamps.
import type { Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentThreadState } from "../state/threadState.ts";
import { VoiceTranscriptionError } from "../voice-input/transcription.ts";
import type { VoiceBindingDriver, VoiceModePlatform } from "./controller.ts";
import { handoffVoiceRequest } from "./macVoice.ts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type * as Context from "effect/Context";

type Registry = Context.Service.Shape<typeof EnvironmentRegistry>;

export const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OPENAI_CODEX_AUTH_BASE_URL = "https://auth.openai.com";
export const OPENAI_CODEX_TOKEN_URL = `${OPENAI_CODEX_AUTH_BASE_URL}/oauth/token`;
export const OPENAI_CODEX_DEVICE_USER_CODE_URL = `${OPENAI_CODEX_AUTH_BASE_URL}/api/accounts/deviceauth/usercode`;
export const OPENAI_CODEX_DEVICE_TOKEN_URL = `${OPENAI_CODEX_AUTH_BASE_URL}/api/accounts/deviceauth/token`;
export const OPENAI_CODEX_DEVICE_VERIFICATION_URI = `${OPENAI_CODEX_AUTH_BASE_URL}/codex/device`;
export const OPENAI_CODEX_DEVICE_REDIRECT_URI = `${OPENAI_CODEX_AUTH_BASE_URL}/deviceauth/callback`;
export const OPENAI_CODEX_TRANSCRIBE_URL = "https://chatgpt.com/backend-api/transcribe";
export const OPENAI_CODEX_REALTIME_CALLS_URL =
  "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas";
export const OPENAI_API_REALTIME_CALLS_URL = "https://api.openai.com/v1/realtime/calls";

const DEVICE_CODE_TIMEOUT_MS = 900_000;
const REFRESH_MARGIN_MS = 60_000;
const API_EXHAUSTION_COOLDOWN_MS = 10 * 60_000;
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const DIRECT_REALTIME_MODEL = "gpt-live-1.1-codex";
const DIRECT_REALTIME_VOICE = "cove";
const OPENAI_API_REALTIME_MODEL = "gpt-realtime";
const OPENAI_API_REALTIME_VOICE = "cedar";
const DELEGATE_TOOL_NAME = "delegate_to_thread";
const DIRECT_VOICE_INSTRUCTIONS = [
  "You are the live voice interface for the user's current T3 Code thread.",
  "Reply in the user's current language. Use European Portuguese from Portugal for Portuguese, and English for English.",
  "Delegate every question about the user's conversation, project, files, tools, or carrying out work to the client. Use the user's words and language. Never invent results or progress.",
  "Keep acknowledgements short. When the client replies, speak the result concisely. Handle greetings and voice controls directly.",
].join(" ");
const OPENAI_API_VOICE_INSTRUCTIONS = [
  DIRECT_VOICE_INSTRUCTIONS,
  `Use the ${DELEGATE_TOOL_NAME} function tool for any question or task about the user's conversation, project, files, code, tools, or carrying out work.`,
].join(" ");
const API_EXHAUSTION_MARKERS = [
  "insufficient_quota",
  "billing_hard_limit_reached",
  "exceeded your current quota",
  "credit balance",
  "billing_not_active",
  "quota",
] as const;

export function isOpenAiApiCreditsExhausted(status: number, body: string): boolean {
  if (status === 402) return true;
  if (status !== 403 && status !== 429) return false;
  const lower = body.toLowerCase();
  if (status === 403) {
    return lower.includes("billing") || lower.includes("quota") || lower.includes("credit");
  }
  return API_EXHAUSTION_MARKERS.some((marker) => lower.includes(marker));
}

function buildOpenAiRealtimeMultipart(
  offerSdp: string,
  model: string,
  voice: string,
  boundary: string,
): string {
  const session = JSON.stringify({
    type: "realtime",
    model,
    instructions: OPENAI_API_VOICE_INSTRUCTIONS,
    audio: {
      input: { transcription: { model: "gpt-4o-mini-transcribe" } },
      output: { voice },
    },
    tools: [
      {
        type: "function",
        name: DELEGATE_TOOL_NAME,
        description:
          "Send the user's request or question about their conversation, project, files, code, or tools to the active T3 Code thread and return the answer.",
        parameters: {
          type: "object",
          properties: {
            request: {
              type: "string",
              description: "The user's request in the user's own words and language.",
            },
          },
          required: ["request"],
        },
      },
    ],
    tool_choice: "auto",
  });
  return [
    `--${boundary}`,
    'Content-Disposition: form-data; name="sdp"',
    "Content-Type: application/sdp",
    "",
    offerSdp,
    `--${boundary}`,
    'Content-Disposition: form-data; name="session"',
    "Content-Type: application/json",
    "",
    session,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface DirectCodexTokens {
  readonly access: string;
  readonly refresh: string;
  readonly expires: number;
  readonly accountId: string;
}

export interface DirectCodexDeviceAuth {
  readonly deviceAuthId: string;
  readonly userCode: string;
  readonly intervalSeconds: number;
  readonly verificationUri: string;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function decodeBase64UrlUtf8(segment: string): string {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  if (typeof atob === "function") {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < padded.length; i++) {
    const ch = padded[i]!;
    if (ch === "=") break;
    const val = BASE64_ALPHABET.indexOf(ch);
    if (val === -1) continue;
    buffer = (buffer << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new TextDecoder().decode(new Uint8Array(out));
}

export function decodeChatGptAccountId(accessToken: string): string {
  const parts = accessToken.split(".");
  if (parts.length !== 3 || !parts[1]) {
    throw new Error("Invalid Codex access token.");
  }
  const payload = JSON.parse(decodeBase64UrlUtf8(parts[1])) as Record<string, unknown>;
  const claim = payload["https://api.openai.com/auth"];
  if (!claim || typeof claim !== "object") {
    throw new Error("Missing ChatGPT account claim in Codex token.");
  }
  const accountId = (claim as Record<string, unknown>).chatgpt_account_id;
  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new Error("Missing ChatGPT account ID in Codex token.");
  }
  return accountId;
}

function encodeFormBody(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

async function parseTokenResponse(
  response: Response,
  operation: string,
): Promise<DirectCodexTokens> {
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `Codex token ${operation} failed (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
    );
  }
  const json = (await response.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  };
  if (
    typeof json.access_token !== "string" ||
    !json.access_token ||
    typeof json.refresh_token !== "string" ||
    !json.refresh_token ||
    typeof json.expires_in !== "number"
  ) {
    throw new Error(`Codex token ${operation} response was incomplete.`);
  }
  const accountId = decodeChatGptAccountId(json.access_token);
  return {
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
    accountId,
  };
}

export async function startDirectCodexDeviceAuth(
  fetchFn: FetchLike,
  signal?: AbortSignal,
): Promise<DirectCodexDeviceAuth> {
  const response = await fetchFn(OPENAI_CODEX_DEVICE_USER_CODE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: OPENAI_CODEX_CLIENT_ID }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `Could not start Codex sign-in (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
    );
  }
  const json = (await response.json()) as {
    device_auth_id?: unknown;
    user_code?: unknown;
    interval?: unknown;
  };
  const intervalSeconds =
    typeof json.interval === "string" ? Number(json.interval.trim()) : json.interval;
  if (
    typeof json.device_auth_id !== "string" ||
    !json.device_auth_id ||
    typeof json.user_code !== "string" ||
    !json.user_code ||
    typeof intervalSeconds !== "number" ||
    !Number.isFinite(intervalSeconds) ||
    intervalSeconds < 0
  ) {
    throw new Error("Invalid Codex device sign-in response.");
  }
  return {
    deviceAuthId: json.device_auth_id,
    userCode: json.user_code,
    intervalSeconds: Math.max(2, intervalSeconds),
    verificationUri: OPENAI_CODEX_DEVICE_VERIFICATION_URI,
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Sign-in cancelled."));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Sign-in cancelled."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollDirectCodexDeviceAuth(
  fetchFn: FetchLike,
  device: DirectCodexDeviceAuth,
  signal?: AbortSignal,
): Promise<DirectCodexTokens> {
  const deadline = Date.now() + DEVICE_CODE_TIMEOUT_MS;
  let intervalMs = Math.max(2000, device.intervalSeconds * 1000);

  while (Date.now() < deadline) {
    await sleepAbortable(intervalMs, signal);
    const response = await fetchFn(OPENAI_CODEX_DEVICE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        device_auth_id: device.deviceAuthId,
        user_code: device.userCode,
      }),
      ...(signal ? { signal } : {}),
    });
    if (response.ok) {
      const json = (await response.json()) as {
        authorization_code?: unknown;
        code_verifier?: unknown;
      };
      if (
        typeof json.authorization_code !== "string" ||
        !json.authorization_code ||
        typeof json.code_verifier !== "string" ||
        !json.code_verifier
      ) {
        throw new Error("Codex sign-in returned an incomplete authorization response.");
      }
      const tokenResponse = await fetchFn(OPENAI_CODEX_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: encodeFormBody({
          grant_type: "authorization_code",
          client_id: OPENAI_CODEX_CLIENT_ID,
          code: json.authorization_code,
          code_verifier: json.code_verifier,
          redirect_uri: OPENAI_CODEX_DEVICE_REDIRECT_URI,
        }),
        ...(signal ? { signal } : {}),
      });
      return parseTokenResponse(tokenResponse, "exchange");
    }
    if (response.status === 403 || response.status === 404) {
      continue;
    }
    const body = await response.text().catch(() => "");
    let errorCode: string | undefined;
    try {
      const parsed = JSON.parse(body) as { error?: string | { code?: string } };
      errorCode = typeof parsed.error === "object" ? parsed.error?.code : parsed.error;
    } catch {}
    if (errorCode === "deviceauth_authorization_pending") continue;
    if (errorCode === "slow_down") {
      intervalMs += 2000;
      continue;
    }
    throw new Error(
      `Codex sign-in failed (${response.status})${body ? `: ${body.slice(0, 200)}` : ""}`,
    );
  }
  throw new Error("Codex sign-in timed out. Start sign-in again.");
}

export async function refreshDirectCodexTokens(
  fetchFn: FetchLike,
  refreshToken: string,
  signal?: AbortSignal,
): Promise<DirectCodexTokens> {
  const response = await fetchFn(OPENAI_CODEX_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: encodeFormBody({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: OPENAI_CODEX_CLIENT_ID,
    }),
    ...(signal ? { signal } : {}),
  });
  return parseTokenResponse(response, "refresh");
}

export async function ensureFreshDirectCodexTokens(
  fetchFn: FetchLike,
  tokens: DirectCodexTokens,
  saveTokens: (next: DirectCodexTokens) => Promise<void>,
  signal?: AbortSignal,
): Promise<DirectCodexTokens> {
  if (Date.now() < tokens.expires - REFRESH_MARGIN_MS) return tokens;
  const refreshed = await refreshDirectCodexTokens(fetchFn, tokens.refresh, signal);
  await saveTokens(refreshed);
  return refreshed;
}

export function encodePcm16Wav(pcmS16Le: Uint8Array, sampleRate = 16_000): Uint8Array {
  const out = new Uint8Array(44 + pcmS16Le.byteLength);
  const view = new DataView(out.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + pcmS16Le.byteLength, true);
  writeAscii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, pcmS16Le.byteLength, true);
  out.set(pcmS16Le, 44);
  return out;
}

export function buildMultipartWavBody(
  wav: Uint8Array,
  boundary = "----T3CodeVoiceBoundary7MA4YWxkTrZu0gW",
): { readonly contentType: string; readonly body: Uint8Array } {
  const encoder = new TextEncoder();
  const header = encoder.encode(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="audio.wav"\r\n` +
      `Content-Type: audio/wav\r\n\r\n`,
  );
  const footer = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(header.byteLength + wav.byteLength + footer.byteLength);
  body.set(header, 0);
  body.set(wav, header.byteLength);
  body.set(footer, header.byteLength + wav.byteLength);
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body,
  };
}

export async function transcribeDirectCodex(
  fetchFn: FetchLike,
  getTokens: (signal?: AbortSignal) => Promise<DirectCodexTokens | null>,
  pcmS16Le: Uint8Array,
  signal?: AbortSignal,
): Promise<string> {
  if (
    !pcmS16Le.byteLength ||
    pcmS16Le.byteLength % 2 !== 0 ||
    pcmS16Le.byteLength > MAX_AUDIO_BYTES
  ) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message: "Recording is empty or exceeds the maximum length.",
    });
  }
  const tokens = await getTokens(signal);
  if (!tokens) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message: "Sign in to your Codex subscription in Settings → Voice to transcribe directly.",
    });
  }
  const wav = encodePcm16Wav(pcmS16Le);
  const multipart = buildMultipartWavBody(wav);
  const response = await fetchFn(OPENAI_CODEX_TRANSCRIBE_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokens.access}`,
      "chatgpt-account-id": tokens.accountId,
      "Content-Type": multipart.contentType,
    },
    body: multipart.body as unknown as BodyInit,
    ...(signal ? { signal } : {}),
  });
  if (response.status === 429) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message: "Codex transcription rate limit reached. Try again shortly.",
    });
  }
  if (response.status === 401 || response.status === 402 || response.status === 403) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message:
        "Codex subscription sign-in expired or was rejected. Sign in again in Settings → Voice.",
    });
  }
  if (!response.ok) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message: `Codex transcription failed (HTTP ${response.status}).`,
    });
  }
  const json = (await response.json()) as { text?: unknown };
  if (typeof json.text !== "string") {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message: "Codex returned an invalid transcription response.",
    });
  }
  return json.text.trim();
}

export interface DirectCodexVoicePlatform {
  readonly creationSource: "mobile" | "web";
  readonly appAtomRegistry: AtomRegistry.AtomRegistry;
  readonly threadState: (ref: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
  }) => Atom.Atom<EnvironmentThreadState>;
  readonly getRegistry: (signal: AbortSignal) => Promise<Registry>;
  readonly getTokens: (signal?: AbortSignal) => Promise<DirectCodexTokens | null>;
  readonly getOpenAiApiKey?: (signal?: AbortSignal) => Promise<string | null>;
  readonly openAiRealtimeModel?: string;
  readonly openAiRealtimeVoice?: string;
  readonly fetchFn: FetchLike;
  readonly uuid: () => string;
  readonly resolveDriver?: (id: EnvironmentId, instanceId: string) => VoiceBindingDriver | null;
}

function readFunctionDelegationInput(
  msg: Record<string, unknown>,
): { id: string; text: string } | null {
  if (msg.name !== DELEGATE_TOOL_NAME) return null;
  const id = typeof msg.call_id === "string" ? msg.call_id.trim() : "";
  if (!id || typeof msg.arguments !== "string") return null;
  try {
    const parsed = JSON.parse(msg.arguments) as Record<string, unknown>;
    const text = typeof parsed.request === "string" ? parsed.request.trim() : "";
    return text ? { id, text } : null;
  } catch {
    return null;
  }
}

function readTranscriptText(item: unknown): string {
  if (!item || typeof item !== "object") return "";
  const rec = item as Record<string, unknown>;
  if (typeof rec.transcript === "string") return rec.transcript.trim();
  if (typeof rec.text === "string") return rec.text.trim();
  if (Array.isArray(rec.content)) {
    return rec.content
      .flatMap((part) => {
        if (!part || typeof part !== "object") return [];
        const p = part as Record<string, unknown>;
        if (typeof p.transcript === "string") return [p.transcript];
        if (typeof p.text === "string") return [p.text];
        return [];
      })
      .join("")
      .trim();
  }
  return "";
}

function readDelegationInput(item: unknown): { id: string; text: string } | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  if (rec.type !== "delegation" || rec.target !== "client") return null;
  const id = typeof rec.id === "string" ? rec.id : "";
  if (!id || !Array.isArray(rec.content)) return null;
  const text = rec.content
    .flatMap((part) => {
      if (!part || typeof part !== "object") return [];
      const p = part as Record<string, unknown>;
      return p.type === "input_text" && typeof p.text === "string" ? [p.text] : [];
    })
    .join("")
    .trim();
  return text ? { id, text } : null;
}

export function makeDirectCodexVoiceOpener(
  platform: DirectCodexVoicePlatform,
): VoiceModePlatform["openSession"] {
  let exhaustedApiKey: { readonly key: string; readonly until: number } | null = null;
  return (input, handlers) => {
    const { binding, events } = input;
    if (!binding) {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- Internal guard when caller omits voice binding.
      handlers.onError("Missing voice session binding.");
      return () => undefined;
    }
    const bindingRef = { current: binding };
    const id = EnvironmentId.make(input.environmentId);
    const threadId = ThreadId.make(input.threadId);
    const controller = new AbortController();
    const { signal } = controller;
    const seen = new Set<string>();
    let stopped = false;

    const cleanupChannel = () => {
      if (!events) return;
      events.onmessage = null;
      events.onopen = null;
    };

    const stop = () => {
      if (stopped) return;
      stopped = true;
      controller.abort();
      cleanupChannel();
    };

    const fail = (message: string) => {
      if (stopped) return;
      stop();
      handlers.onError(message);
    };

    void (async () => {
      const rawApiKey = platform.getOpenAiApiKey
        ? (await platform.getOpenAiApiKey(signal))?.trim() || null
        : null;
      if (signal.aborted) return;
      const apiKeyUsable =
        rawApiKey !== null &&
        !(exhaustedApiKey && exhaustedApiKey.key === rawApiKey && Date.now() < exhaustedApiKey.until);
      const tokens = await platform.getTokens(signal);
      if (signal.aborted) return;
      if (!apiKeyUsable && !tokens) {
        return fail(
          "Sign in to your Codex subscription in Settings → Voice to use Live Voice directly.",
        );
      }
      const registry = await platform.getRegistry(signal);
      if (signal.aborted) return;

      const dispatchDelegation = (
        delegation: { readonly id: string; readonly text: string },
        mode: "quicksilver" | "openai-realtime",
      ) => {
        if (seen.has(delegation.id)) return;
        if (delegation.text.length > 12_000 || seen.size >= 300) {
          return fail("Voice request limit reached.");
        }
        seen.add(delegation.id);
        void handoffVoiceRequest(
          {
            creationSource: platform.creationSource,
            appAtomRegistry: platform.appAtomRegistry,
            threadState: platform.threadState,
            uuid: platform.uuid,
            ...(platform.resolveDriver ? { resolveDriver: platform.resolveDriver } : {}),
            enabled: () => !stopped,
          },
          bindingRef,
          registry,
          id,
          threadId,
          delegation.text,
          signal,
        )
          .then((answer) => {
            if (stopped || signal.aborted) return;
            if (!answer) {
              return fail("Check the selected thread for the result of your voice request.");
            }
            if (!events || events.readyState !== "open" || !events.send) return;
            if (mode === "openai-realtime") {
              events.send(
                JSON.stringify({
                  type: "conversation.item.create",
                  item: {
                    type: "function_call_output",
                    call_id: delegation.id,
                    output: answer,
                  },
                }),
              );
              events.send(JSON.stringify({ type: "response.create" }));
              return;
            }
            events.send(
              JSON.stringify({
                type: "delegation.context.append",
                delegation_item_id: delegation.id,
                channel: "speakable",
                content: [{ type: "input_text", text: answer }],
              }),
            );
          })
          .catch(() => fail("Check the selected thread for the result of your voice request."));
      };

      if (events) {
        events.onmessage = (event) => {
          if (stopped || typeof event.data !== "string") return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(event.data) as Record<string, unknown>;
          } catch {
            return;
          }
          const type = msg.type;
          if (type === "input_transcript.added") {
            const text = readTranscriptText(msg.item);
            if (text) handlers.onEvent({ type: "transcript.done", role: "user", text });
            return;
          }
          if (type === "output_transcript.added") {
            const text = readTranscriptText(msg.item);
            if (text) handlers.onEvent({ type: "transcript.done", role: "assistant", text });
            return;
          }
          if (type === "conversation.item.input_audio_transcription.completed") {
            const text = typeof msg.transcript === "string" ? msg.transcript.trim() : "";
            if (text) handlers.onEvent({ type: "transcript.done", role: "user", text });
            return;
          }
          if (
            type === "response.output_audio_transcript.delta" ||
            type === "response.audio_transcript.delta"
          ) {
            const delta = typeof msg.delta === "string" ? msg.delta : "";
            if (delta) handlers.onEvent({ type: "transcript.delta", role: "assistant", delta });
            return;
          }
          if (
            type === "response.output_audio_transcript.done" ||
            type === "response.audio_transcript.done"
          ) {
            const text = typeof msg.transcript === "string" ? msg.transcript.trim() : "";
            if (text) handlers.onEvent({ type: "transcript.done", role: "assistant", text });
            return;
          }
          if (type === "turn.done" && msg.turn && typeof msg.turn === "object") {
            const turn = msg.turn as Record<string, unknown>;
            const role =
              turn.role === "user" ? "user" : turn.role === "assistant" ? "assistant" : null;
            const text = readTranscriptText(turn);
            if (role && text) handlers.onEvent({ type: "transcript.done", role, text });
            return;
          }
          if (type === "error") {
            const errObj =
              msg.error && typeof msg.error === "object"
                ? (msg.error as Record<string, unknown>)
                : null;
            if (errObj?.code === "response_cancel_not_active") return;
            return fail("Direct Codex voice session reported an error.");
          }
          if (type === "delegation.created") {
            const delegation = readDelegationInput(msg.item);
            if (delegation) dispatchDelegation(delegation, "quicksilver");
            return;
          }
          if (type === "response.function_call_arguments.done") {
            const delegation = readFunctionDelegationInput(msg);
            if (delegation) dispatchDelegation(delegation, "openai-realtime");
          }
        };
      }

      if (apiKeyUsable && rawApiKey) {
        const boundary = `----T3VoiceRealtime${platform.uuid().replaceAll("-", "")}`;
        const apiResponse = await platform.fetchFn(OPENAI_API_REALTIME_CALLS_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawApiKey}`,
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
          },
          body: buildOpenAiRealtimeMultipart(
            input.offerSdp,
            platform.openAiRealtimeModel ?? OPENAI_API_REALTIME_MODEL,
            platform.openAiRealtimeVoice ?? OPENAI_API_REALTIME_VOICE,
            boundary,
          ),
          signal,
        });
        if (signal.aborted) return;
        const apiAnswer = await apiResponse.text();
        if ((apiResponse.status === 200 || apiResponse.status === 201) && apiAnswer.startsWith("v=0")) {
          handlers.onEvent({ type: "answer", sdp: apiAnswer });
          handlers.onEvent({ type: "started" });
          return;
        }
        if (isOpenAiApiCreditsExhausted(apiResponse.status, apiAnswer)) {
          exhaustedApiKey = { key: rawApiKey, until: Date.now() + API_EXHAUSTION_COOLDOWN_MS };
        }
        const canFallback =
          tokens !== null &&
          [401, 402, 403, 429, 500, 502, 503, 504].includes(apiResponse.status);
        if (!canFallback) {
          return fail(`OpenAI Realtime API voice call failed (HTTP ${apiResponse.status}).`);
        }
      }

      if (!tokens) {
        return fail(
          "Sign in to your Codex subscription in Settings → Voice to use Live Voice directly.",
        );
      }

      const response = await platform.fetchFn(OPENAI_CODEX_REALTIME_CALLS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.access}`,
          "chatgpt-account-id": tokens.accountId,
          "openai-alpha": "quicksilver=v2",
          "content-type": "application/json",
          originator: "codex_cli_rs",
          "x-session-id": platform.uuid(),
        },
        body: JSON.stringify({
          sdp: input.offerSdp,
          session: {
            model: DIRECT_REALTIME_MODEL,
            instructions: DIRECT_VOICE_INSTRUCTIONS,
            audio: { output: { voice: DIRECT_REALTIME_VOICE } },
            delegation: { type: "client", ack_filler: true },
          },
        }),
        signal,
      });
      if (signal.aborted) return;
      const answerSdp = await response.text();
      if (response.status === 401) {
        return fail("Codex subscription sign-in expired. Sign in again in Settings → Voice.");
      }
      if (response.status === 403) {
        return fail("Codex voice access was denied (HTTP 403). Check your ChatGPT account access.");
      }
      if (response.status !== 201 || !answerSdp.startsWith("v=0")) {
        return fail(`Direct Codex voice call failed (HTTP ${response.status}).`);
      }
      handlers.onEvent({ type: "answer", sdp: answerSdp });
      handlers.onEvent({ type: "started" });
    })().catch((cause) => {
      if (!signal.aborted) {
        fail(cause instanceof Error ? cause.message : "Direct Codex voice failed.");
      }
    });

    return stop;
  };
}
