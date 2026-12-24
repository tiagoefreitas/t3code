import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";

import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { type VoiceBinding, type VoiceBindingDriver } from "@t3tools/client-runtime/voice-mode";
import { directCodexSignedInAtom, directOpenAiApiKeyAtom } from "./directCodexAuth";
import {
  macVoiceAccessAtom,
  macVoiceEnabledAtom,
  macVoiceNative,
  pinnedVoiceEnvironment,
  threadAudioHost,
} from "./macVoiceAccess";

export {
  macVoiceAccessAtom,
  macVoiceEnabledAtom,
  macVoiceNative,
  pinnedVoiceEnvironment,
  threadAudioHost,
};

export const liveVoiceEnabledAtom = Atom.make((get) => {
  const prefs = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(prefs)) return true;
  return prefs.value.liveVoiceEnabled !== false;
});

export const liveVoiceSourceAtom = Atom.make<"auto" | "direct" | EnvironmentId>((get) => {
  const prefs = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(prefs)) return "auto";
  return prefs.value.liveVoiceSource ?? "auto";
});

export type MobileLiveVoiceTransport = "mac-helper" | "direct" | "native" | null;

/**
 * Resolves how Live Voice should connect for a thread on ANY paired environment `id`:
 * - `"direct"`: direct ChatGPT/Codex Realtime WebRTC from this device (when selected or when the environment helper is offline)
 * - `"mac-helper"`: pinned Mac voice helper carrying audio for `id`
 * - `"native"`: the thread's own online environment native voice endpoint
 */
export const threadLiveVoiceTransportAtom = Atom.family((id: EnvironmentId) =>
  Atom.make<MobileLiveVoiceTransport>((get) => {
    if (!get(liveVoiceEnabledAtom)) return null;
    const environment = get(environmentPresentations.presentationAtom(id));
    if (environment?.connection.phase !== "connected" || !environment.serverConfig) return null;
    const session = get(environmentSession.sessionStateAtom(id));
    if (
      !sessionHasScope(session, AuthOrchestrationReadScope) ||
      !sessionHasScope(session, AuthOrchestrationOperateScope)
    ) {
      return null;
    }
    const source = get(liveVoiceSourceAtom);
    const directReady = get(directCodexSignedInAtom) || get(directOpenAiApiKeyAtom) !== null;
    const host = threadAudioHost(id);
    const macReady = host !== null && get(macVoiceAccessAtom(host));

    if (source === "direct") {
      return directReady ? "direct" : null;
    }
    if (source === "auto") {
      if (macReady) return "mac-helper";
      if (directReady) return "direct";
      return "native";
    }
    // User chose a specific paired environment for Live Voice.
    if (source === pinnedVoiceEnvironment && macReady) return "mac-helper";
    if (source === id) return "native";
    // Chosen environment is offline or cannot bridge another environment: fall back to Direct Codex if signed in.
    if (directReady) return "direct";
    return null;
  }),
);

// True when this thread can open Live Voice through the Mac helper or Direct Codex on this device.
export const threadVoiceAccessAtom = Atom.family((id: EnvironmentId) =>
  Atom.make((get) => {
    const transport = get(threadLiveVoiceTransportAtom(id));
    return transport === "mac-helper" || transport === "direct";
  }),
);

export function resolveMobileVoiceDriver(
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

export function macVoiceAllowed(id: EnvironmentId, binding: VoiceBinding) {
  const transport = appAtomRegistry.get(threadLiveVoiceTransportAtom(id));
  if (transport !== "mac-helper" && transport !== "direct") return false;
  const source = appAtomRegistry.get(liveVoiceSourceAtom);
  return (
    appAtomRegistry
      .get(environmentPresentations.providersByEnvironmentAtom)
      .get(id)
      ?.some(
        (p) =>
          p.instanceId === binding.instanceId &&
          p.driver === binding.driver &&
          p.installed &&
          p.enabled &&
          (transport === "direct" && source === "direct"
            ? true
            : binding.driver !== "codex" || !p.supportsVoice),
      ) === true
  );
}
