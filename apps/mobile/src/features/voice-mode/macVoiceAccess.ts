import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  EnvironmentId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import type { MacVoiceCrypto } from "@t3tools/client-runtime/voice-mode";

export const macVoiceNative =
  Platform.OS === "ios" || (Platform.OS === "android" && Platform.Version >= 33)
    ? requireOptionalNativeModule<MacVoiceCrypto & { macVoiceEnvironment?: () => string | null }>(
        "T3NativeControls",
      )
    : null;
export const pinnedVoiceEnvironment = macVoiceNative?.macVoiceEnvironment?.();

/**
 * The Mac voice helper binary only runs on the pinned Mac environment, but it can
 * carry audio for threads on ANY connected paired environment (Mac, remote Linux servers, mobile devices, etc.).
 */
export const threadAudioHost = (_id: EnvironmentId): EnvironmentId | null =>
  pinnedVoiceEnvironment ? EnvironmentId.make(pinnedVoiceEnvironment) : null;

// Never launch the local helper binary on an unpinned server.
export const macVoiceAccessAtom = Atom.family((id: EnvironmentId) =>
  Atom.make((get) => {
    if (!pinnedVoiceEnvironment || pinnedVoiceEnvironment !== id) return false;
    const environment = get(environmentPresentations.presentationAtom(id));
    if (environment?.connection.phase !== "connected" || !environment.serverConfig) return false;
    const session = get(environmentSession.sessionStateAtom(id));
    return [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthTerminalReadScope,
      AuthTerminalOperateScope,
    ].every((scope) => sessionHasScope(session, scope));
  }),
);

// Native subscription servers keep the usual HTTP path for Codex dictation.
export const macVoiceEnabledAtom = Atom.family((id: EnvironmentId) =>
  Atom.make((get) => {
    if (
      !get(macVoiceAccessAtom(id)) ||
      get(environmentPresentations.presentationAtom(id))?.serverConfig?.environment.capabilities
        .codexSubscriptionDictation === true
    )
      return false;
    return (
      get(environmentPresentations.providersByEnvironmentAtom)
        .get(id)
        ?.some(
          (p) => p.instanceId === "codex" && p.driver === "codex" && p.enabled && p.installed,
        ) === true
    );
  }),
);
