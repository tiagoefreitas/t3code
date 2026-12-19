import { useAtomValue } from "@effect/atom-react";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  makeMacDictation,
  makeMacVoiceOpener,
  type VoiceBinding,
  type VoiceBindingDriver,
} from "@t3tools/client-runtime/voice-mode";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { environmentSession, sessionHasScope } from "../state/session";
import { environmentThreadDetails } from "../state/threads";
import { makeDesktopVoiceCrypto } from "./macVoiceCrypto";

const pin = import.meta.env.VITE_T3_VOICE_MAC_PUBLIC_KEY?.trim();
const macId = import.meta.env.VITE_T3_VOICE_MAC_ID;
const legacyId = import.meta.env.VITE_T3_VOICE_LOCAL_ID;
const remoteId = import.meta.env.VITE_T3_VOICE_REMOTE_ID;
/**
 * The Mac voice helper carries audio for ANY connected paired environment
 * (Mac, remote Linux servers, mobile devices, etc.) while keeping terminal execution confined to the Mac.
 */
export const desktopAudioHost = (id: EnvironmentId) =>
  id === legacyId && id !== remoteId ? id : macId ? EnvironmentId.make(macId) : null;

const desktopVoiceAccess = Atom.family((id: EnvironmentId | null) =>
  Atom.make((get) => {
    if (!pin || !id || typeof window === "undefined" || !window.desktopBridge) return false;
    const host = desktopAudioHost(id);
    if (!host) return false;
    if (host !== id) {
      const remote = get(environmentPresentations.presentationAtom(id));
      const thread = get(environmentSession.sessionStateAtom(id));
      if (
        remote?.connection.phase !== "connected" ||
        !remote.serverConfig ||
        !sessionHasScope(thread, AuthOrchestrationReadScope) ||
        !sessionHasScope(thread, AuthOrchestrationOperateScope)
      )
        return false;
    }
    const environment = get(environmentPresentations.presentationAtom(host));
    if (environment?.connection.phase !== "connected" || !environment.serverConfig) return false;
    const session = get(environmentSession.sessionStateAtom(host));
    return [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthTerminalReadScope,
      AuthTerminalOperateScope,
    ].every((scope) => sessionHasScope(session, scope));
  }),
);
export const useDesktopVoiceAccess = (id: EnvironmentId | null) =>
  useAtomValue(desktopVoiceAccess(id));
export const hasDesktopVoiceAccess = (id: EnvironmentId) =>
  appAtomRegistry.get(desktopVoiceAccess(id));

export function resolveDesktopVoiceDriver(
  id: EnvironmentId,
  instanceId: string,
): VoiceBindingDriver | null {
  const provider = appAtomRegistry
    .get(environmentPresentations.providersByEnvironmentAtom)
    .get(id)
    ?.find((p) => p.instanceId === instanceId && p.installed && p.enabled);
  if (provider?.driver === "codex") return "codex";
  if (provider?.driver === "pi") return "pi";
  if (provider?.driver === "antigravity") return "antigravity";
  if (provider?.driver === "claudeAgent") return "claudeAgent";
  return null;
}

export function desktopVoiceAllowed(id: EnvironmentId, binding: VoiceBinding) {
  return (
    hasDesktopVoiceAccess(id) &&
    appAtomRegistry
      .get(environmentPresentations.providersByEnvironmentAtom)
      .get(id)
      ?.some(
        (p) =>
          p.instanceId === binding.instanceId &&
          p.driver === binding.driver &&
          p.installed &&
          p.enabled &&
          (binding.driver !== "codex" || !p.supportsVoice),
      ) === true
  );
}

// The local helper is a transport for the existing Codex provider. Never
// redirect a grant to another cloud, environment or account.
const dictationHost = Atom.make((get) => {
  if (!macId || !pin) return null;
  const id = EnvironmentId.make(macId);
  if (!get(desktopVoiceAccess(id))) return null;
  const capabilities = get(environmentPresentations.presentationAtom(id))?.serverConfig?.environment
    .capabilities;
  if (!capabilities || capabilities.codexSubscriptionDictation === true) return null;
  return get(environmentPresentations.providersByEnvironmentAtom)
    .get(id)
    ?.some((p) => p.instanceId === "codex" && p.driver === "codex" && p.enabled && p.installed)
    ? id
    : null;
});
export const useDesktopDictationHost = () => useAtomValue(dictationHost);
const native = pin ? makeDesktopVoiceCrypto(pin) : null;

async function getRegistry(signal: AbortSignal) {
  const runtime = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime),
    { signal },
  );
  return Context.get(runtime, EnvironmentRegistry.EnvironmentRegistry);
}

function failureMessage(reason: string, driver: VoiceBinding["driver"]) {
  if (reason === "subscription")
    return driver === "pi"
      ? m(msg("Sign in to OpenAI Codex in Pi on your Mac to use Pi Live Voice."))
      : m(msg("Sign in with ChatGPT in Codex on your Mac to use voice."));
  if (reason === "identity") return m(msg("Could not verify the voice helper on your Mac."));
  if (reason === "cancelled") return m(msg("Your transcription choice changed."));
  if (reason === "dictation")
    return m(msg("Codex could not transcribe this recording. Try again."));
  if (reason === "handoff")
    return m(msg("Check the selected thread for the result of your voice request."));
  return m(msg("Could not reach Codex voice. Check your Mac connection and terminal permission."));
}

const transcribeOnMac = makeMacDictation({
  enabled: (id) => appAtomRegistry.get(dictationHost) === id,
  getRegistry,
  uuid: randomUUID,
  native,
  failureMessage: (reason) => failureMessage(reason, "codex"),
});

export const desktopDictationFor = (id: EnvironmentId) =>
  appAtomRegistry.get(dictationHost) === id ? transcribeOnMac : undefined;

export const openDesktopVoice = makeMacVoiceOpener({
  creationSource: "web",
  appAtomRegistry,
  threadState: environmentThreadDetails.stateAtom,
  uuid: randomUUID,
  native,
  enabled: desktopVoiceAllowed,
  audioHost: desktopAudioHost,
  resolveDriver: resolveDesktopVoiceDriver,
  getRegistry,
  failureMessage,
});
