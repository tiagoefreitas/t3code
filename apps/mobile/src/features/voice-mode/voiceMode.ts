import { msg } from "gt-react-native";
import { m } from "../../i18n/messages";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  VoiceModeController,
  makeVoiceSessionOpener,
  makeVoiceThreadLauncher,
  makeVoiceSessionValidator,
  type VoiceModePhase,
  type VoicePeerConnection,
} from "@t3tools/client-runtime/voice-mode";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { getRecordingPermissionsAsync } from "expo-audio";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { Alert, AppState, NativeModules, Platform } from "react-native";
import type * as WebRTC from "react-native-webrtc";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { createVoiceRecordingPermission } from "../voice-input/voiceRecordingPermission";
import { EnvironmentId } from "@t3tools/contracts";
import {
  liveVoiceSourceAtom,
  macVoiceAllowed,
  resolveMobileVoiceDriver,
  threadLiveVoiceTransportAtom,
} from "./macVoiceAvailability";
import { openDirectCodexVoice, openMacVoice } from "./macVoice";
import { setVoiceAudioActive } from "./voiceAudio";

/**
 * False on binaries built before react-native-webrtc was added. Importing the
 * package there throws, so it only loads once a conversation starts.
 */
export const voiceModeSupported: boolean = NativeModules.WebRTCModule != null;

let webrtc: typeof WebRTC | null = null;
function loadWebRTC(): typeof WebRTC {
  webrtc ??= require("react-native-webrtc") as typeof WebRTC;
  return webrtc;
}

/** Runs the voice stream on the connection runtime, holding it for the conversation's lifetime. */
function runOnConnectionRuntime(
  effect: Effect.Effect<void, never, EnvironmentRegistry.EnvironmentRegistry>,
) {
  return Effect.runFork(
    Effect.gen(function* () {
      yield* AtomRegistry.mount(appAtomRegistry, connectionAtomRuntime);
      const context = yield* AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime);
      yield* Effect.provideContext(effect, context);
    }).pipe(Effect.scoped, Effect.orDie),
  );
}

/**
 * react-native-webrtc's published declarations drop its EventTarget base
 * (`lib/typescript` omits the vendored event-target-shim types), so the class
 * types without `addEventListener`. The runtime class extends the shim and
 * supports it, which is all the controller uses.
 */
function createPeerConnection(): VoicePeerConnection {
  return new (loadWebRTC().RTCPeerConnection)() as unknown as VoicePeerConnection;
}

// Android's permission dialog pauses the activity. Only that prompt may suspend
// a pending call. Once granted, leaving the app must still end the conversation.
const microphonePermission = createVoiceRecordingPermission(() => voiceMode.stop());

function requireConnectingCall() {
  if (AppState.currentState !== "active" || voiceMode.getState().phase !== "connecting") {
    throw new Error(m(msg`Voice conversation ended.`));
  }
}

async function getMicrophone() {
  if (Platform.OS === "android") {
    const current = await getRecordingPermissionsAsync();
    requireConnectingCall();
    if (!current.granted) {
      const permission = await microphonePermission.requestPermission();
      requireConnectingCall();
      if (!permission.granted) throw new Error(m(msg`Microphone access was denied.`));
    }
  }
  return loadWebRTC().mediaDevices.getUserMedia({ audio: true });
}

const openNativeSession = makeVoiceSessionOpener(runOnConnectionRuntime, m);

export const voiceMode = new VoiceModeController({
  resolveMessage: m,
  validateTarget: makeVoiceSessionValidator(
    runOnConnectionRuntime,
    m,
    (target, binding) => macVoiceAllowed(EnvironmentId.make(target.environmentId), binding),
    (target, instanceId) =>
      resolveMobileVoiceDriver(EnvironmentId.make(target.environmentId), instanceId),
  ),
  createPeerConnection,
  getMicrophone,
  // Native WebRTC plays remote audio tracks through its own audio device; there is nothing to attach.
  playRemoteAudio: () => () => undefined,
  openSession: (input, handlers) => {
    const envId = EnvironmentId.make(input.environmentId);
    const transport = appAtomRegistry.get(threadLiveVoiceTransportAtom(envId));
    const source = appAtomRegistry.get(liveVoiceSourceAtom);
    if (input.binding && transport === "direct") {
      if (source === "direct" || macVoiceAllowed(envId, input.binding)) {
        return openDirectCodexVoice(input, handlers);
      }
    }
    if (
      input.binding &&
      transport === "mac-helper" &&
      (input.binding.driver !== "codex" || macVoiceAllowed(envId, input.binding))
    ) {
      return openMacVoice(input, handlers);
    }
    return openNativeSession(input, handlers);
  },
});

export const launchEmptyVoiceThread = makeVoiceThreadLauncher(runOnConnectionRuntime, "mobile");

const KEEP_AWAKE_TAG = "voice-mode";
let previousPhase: VoiceModePhase = "idle";
let routedAudio = false;
let keepAwake: Promise<void> | null = null;

voiceMode.subscribe(({ phase }) => {
  if (phase === previousPhase) return;
  previousPhase = phase;
  if (phase === "active" && !routedAudio) {
    routedAudio = true;
    // WebRTC resets iOS routing when its audio unit starts, so route after activation.
    setVoiceAudioActive(true, (error) => {
      voiceMode.stop();
      if (error !== undefined)
        Alert.alert(
          m(msg`Voice audio failed`),
          error instanceof Error ? error.message : m(msg`Could not activate audio.`),
        );
    }).catch(() => undefined);
  }
  if (phase !== "idle" && !keepAwake) {
    // A hands-free conversation must not auto-lock: backgrounding ends it.
    keepAwake = activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
  }
  if (phase === "idle") {
    if (routedAudio) {
      routedAudio = false;
      setVoiceAudioActive(false).catch(() => undefined);
    }
    const activation = keepAwake;
    keepAwake = null;
    // Every conversation shares the tag, so a newer one must keep its lock.
    activation
      ?.then(() => (keepAwake === null ? deactivateKeepAwake(KEEP_AWAKE_TAG) : undefined))
      .catch(() => undefined);
  }
});
