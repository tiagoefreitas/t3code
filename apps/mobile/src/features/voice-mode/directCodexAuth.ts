import {
  ensureFreshDirectCodexTokens,
  pollDirectCodexDeviceAuth,
  startDirectCodexDeviceAuth,
  type DirectCodexDeviceAuth,
  type DirectCodexTokens,
  type FetchLike,
} from "@t3tools/client-runtime/voice-mode";
import * as Effect from "effect/Effect";
import { Atom, AsyncResult } from "effect/reactivity";
import { fetch as expoFetch } from "expo/fetch";
import * as SecureStore from "expo-secure-store";

import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { appAtomRegistry } from "../../state/atom-registry";

const AUTH_KEY = "t3code.voice.direct-codex-auth.v1";
const DICTATION_KEY = "t3code.voice.direct-codex-dictation.v1";
const OPENAI_API_KEY_STORE = "t3code.voice.direct-openai-api-key.v1";
const DEVICE_ONLY = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export const directCodexFetch: FetchLike = (input, init) =>
  expoFetch(input, {
    ...(init as Record<string, unknown> | undefined),
    redirect: "error",
  } as never) as unknown as Promise<Response>;

function parseStoredTokens(raw: string | null): DirectCodexTokens | null {
  if (!raw || raw === "null") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DirectCodexTokens> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.access !== "string" ||
      !parsed.access ||
      typeof parsed.refresh !== "string" ||
      !parsed.refresh ||
      typeof parsed.expires !== "number" ||
      !Number.isFinite(parsed.expires) ||
      typeof parsed.accountId !== "string" ||
      !parsed.accountId
    ) {
      return null;
    }
    return {
      access: parsed.access,
      refresh: parsed.refresh,
      expires: parsed.expires,
      accountId: parsed.accountId,
    };
  } catch {
    return null;
  }
}

async function readStoredDirectCodexTokens(): Promise<DirectCodexTokens | null> {
  await whenProtectedDataAvailable();
  try {
    const raw = await SecureStore.getItemAsync(AUTH_KEY, DEVICE_ONLY);
    return parseStoredTokens(raw);
  } catch {
    return null;
  }
}

async function readStoredDirectCodexDictation(): Promise<boolean> {
  await whenProtectedDataAvailable();
  try {
    const raw = await SecureStore.getItemAsync(DICTATION_KEY, DEVICE_ONLY);
    return raw === "1";
  } catch {
    return false;
  }
}

async function readStoredDirectOpenAiApiKey(): Promise<string | null> {
  await whenProtectedDataAvailable();
  try {
    const raw = await SecureStore.getItemAsync(OPENAI_API_KEY_STORE, DEVICE_ONLY);
    const trimmed = raw?.trim() ?? "";
    return trimmed && trimmed !== "null" ? trimmed : null;
  } catch {
    return null;
  }
}

const storedTokensAtom = Atom.make(Effect.promise(readStoredDirectCodexTokens)).pipe(
  Atom.keepAlive,
);
const overrideTokensAtom = Atom.make<DirectCodexTokens | null | undefined>(undefined).pipe(
  Atom.keepAlive,
);

export const directCodexTokensAtom = Atom.make((get) => {
  const override = get(overrideTokensAtom);
  if (override !== undefined) return override;
  return AsyncResult.getOrElse(get(storedTokensAtom), () => null);
});

export const directCodexSignedInAtom = Atom.make((get) => get(directCodexTokensAtom) !== null);

const storedDirectDictationAtom = Atom.make(Effect.promise(readStoredDirectCodexDictation)).pipe(
  Atom.keepAlive,
);
const overrideDirectDictationAtom = Atom.make<boolean | undefined>(undefined).pipe(Atom.keepAlive);

export const directCodexDictationAtom = Atom.make((get) => {
  const override = get(overrideDirectDictationAtom);
  if (override !== undefined) return override;
  return AsyncResult.getOrElse(get(storedDirectDictationAtom), () => false);
});

const storedOpenAiApiKeyAtom = Atom.make(Effect.promise(readStoredDirectOpenAiApiKey)).pipe(
  Atom.keepAlive,
);
const overrideOpenAiApiKeyAtom = Atom.make<string | null | undefined>(undefined).pipe(
  Atom.keepAlive,
);

export const directOpenAiApiKeyAtom = Atom.make((get) => {
  const override = get(overrideOpenAiApiKeyAtom);
  if (override !== undefined) return override;
  return AsyncResult.getOrElse(get(storedOpenAiApiKeyAtom), () => null);
});

export async function saveDirectOpenAiApiKey(apiKey: string | null): Promise<void> {
  const normalized = apiKey?.trim() || null;
  try {
    SecureStore.setItem(OPENAI_API_KEY_STORE, normalized ?? "null", DEVICE_ONLY);
  } catch (cause) {
    if (normalized) throw cause;
  }
  appAtomRegistry.set(overrideOpenAiApiKeyAtom, normalized);
}

export async function getDirectOpenAiApiKey(): Promise<string | null> {
  let key = appAtomRegistry.get(directOpenAiApiKeyAtom);
  if (!key) {
    key = await readStoredDirectOpenAiApiKey();
    appAtomRegistry.set(overrideOpenAiApiKeyAtom, key);
  }
  return key;
}

export async function saveDirectCodexTokens(tokens: DirectCodexTokens | null): Promise<void> {
  try {
    SecureStore.setItem(AUTH_KEY, tokens ? JSON.stringify(tokens) : "null", DEVICE_ONLY);
  } catch (cause) {
    if (tokens) throw cause;
  }
  appAtomRegistry.set(overrideTokensAtom, tokens);
}

export function setDirectCodexDictationEnabled(enabled: boolean): void {
  try {
    SecureStore.setItem(DICTATION_KEY, enabled ? "1" : "0", DEVICE_ONLY);
  } catch (cause) {
    if (enabled) throw cause;
  }
  appAtomRegistry.set(overrideDirectDictationAtom, enabled);
}

export async function getValidDirectCodexTokens(
  signal?: AbortSignal,
): Promise<DirectCodexTokens | null> {
  let tokens = appAtomRegistry.get(directCodexTokensAtom);
  if (!tokens) {
    tokens = await readStoredDirectCodexTokens();
    appAtomRegistry.set(overrideTokensAtom, tokens);
  }
  if (!tokens) return null;
  return ensureFreshDirectCodexTokens(directCodexFetch, tokens, saveDirectCodexTokens, signal);
}

export function startDirectCodexLogin(signal?: AbortSignal): Promise<DirectCodexDeviceAuth> {
  return startDirectCodexDeviceAuth(directCodexFetch, signal);
}

export async function completeDirectCodexLogin(
  device: DirectCodexDeviceAuth,
  signal?: AbortSignal,
): Promise<DirectCodexTokens> {
  const tokens = await pollDirectCodexDeviceAuth(directCodexFetch, device, signal);
  await saveDirectCodexTokens(tokens);
  return tokens;
}

export async function signOutDirectCodex(): Promise<void> {
  setDirectCodexDictationEnabled(false);
  await saveDirectCodexTokens(null);
}
