import { msg } from "gt-react";
import { m } from "../i18n/messages";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  VoiceModeController,
  describeVoiceEnd,
  makeDirectCodexVoiceOpener,
  makeVoiceSessionOpener,
  makeVoiceThreadLauncher,
  makeVoiceSessionValidator,
  type VoiceModePhase,
  type VoiceModePlatform,
  type VoiceModeState,
  type VoicePeerConnection,
  type VoiceSessionTarget,
} from "@t3tools/client-runtime/voice-mode";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { chooseRecordingMicrophone } from "../speech/browserMicrophones";
import { getMicrophone, playRemoteAudio, finishDictationNotice } from "./voiceMedia";
import { hasPresentedActiveVoiceInput } from "../speech/voiceInputSession";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { hasFleetVoiceEnabled, readPreparedConnection } from "../state/session";
import { environmentThreadDetails } from "../state/threads";
import type { VoiceAvailability } from "./voiceAvailability";
import { desktopVoiceAllowed, openDesktopVoice, resolveDesktopVoiceDriver } from "./macVoice";

// The voice stream runs on the connection runtime, which owns the environment
// registry. Mounting keeps that runtime alive for the conversation.
const runOnConnectionRuntime = (
  effect: Effect.Effect<void, never, EnvironmentRegistry.EnvironmentRegistry>,
) =>
  Effect.runFork(
    Effect.scoped(
      AtomRegistry.mount(appAtomRegistry, connectionAtomRuntime).pipe(
        Effect.andThen(AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime)),
        Effect.flatMap((context) => Effect.provideContext(effect, context)),
      ),
    ).pipe(Effect.orDie),
  );

const openSession = makeVoiceSessionOpener(runOnConnectionRuntime, m);

async function getVoiceRegistry(signal: AbortSignal) {
  const runtime = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime),
    { signal },
  );
  return Context.get(runtime, EnvironmentRegistry.EnvironmentRegistry);
}

function openFleetVoice(
  input: Parameters<VoiceModePlatform["openSession"]>[0],
  handlers: Parameters<VoiceModePlatform["openSession"]>[1],
) {
  const envId = EnvironmentId.make(input.environmentId);
  const opener = makeDirectCodexVoiceOpener({
    creationSource: "web",
    appAtomRegistry,
    threadState: environmentThreadDetails.stateAtom,
    getRegistry: getVoiceRegistry,
    getTokens: async () => ({
      access: "fleet-server-proxied",
      refresh: "",
      expires: Number.MAX_SAFE_INTEGER,
      accountId: "fleet-server-proxied",
    }),
    uuid: randomUUID,
    resolveDriver: resolveDesktopVoiceDriver,
    fetchFn: async (_url, init) => {
      const prepared = readPreparedConnection(envId);
      const auth = prepared?.httpAuthorization;
      if (!prepared || !auth || auth._tag !== "Bearer") {
        return new Response("Not connected", { status: 401 });
      }
      const parsed =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      const targetUrl = new URL("/api/fleet/voice/calls", prepared.httpBaseUrl).toString();
      return fetch(targetUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.token}`,
          "Content-Type": "application/json",
          "x-t3-orchestration-protocol": "2",
        },
        body: JSON.stringify({ ...parsed, thread: input.threadId }),
        ...(init?.signal ? { signal: init.signal } : {}),
      });
    },
  });
  return opener(input, handlers);
}

const platform: VoiceModePlatform = {
  resolveMessage: m,
  // The DOM's overloaded addEventListener does not fit the structural `never`
  // listener in VoicePeerConnection, though the runtime shape matches.
  createPeerConnection: () => new RTCPeerConnection() as unknown as VoicePeerConnection,
  validateTarget: makeVoiceSessionValidator(
    runOnConnectionRuntime,
    m,
    (target, binding) => {
      const envId = EnvironmentId.make(target.environmentId);
      return hasFleetVoiceEnabled(envId) || desktopVoiceAllowed(envId, binding);
    },
    (target, instanceId) =>
      resolveDesktopVoiceDriver(EnvironmentId.make(target.environmentId), instanceId),
  ),
  getMicrophone: () => getMicrophone(chooseRecordingMicrophone, hasPresentedActiveVoiceInput),
  streamForTrack: (track) => new MediaStream([track as MediaStreamTrack]),
  playRemoteAudio,
  openSession: (input, handlers) => {
    const envId = EnvironmentId.make(input.environmentId);
    if (hasFleetVoiceEnabled(envId)) {
      return openFleetVoice(input, handlers);
    }
    return input.binding &&
      (input.binding.driver !== "codex" || desktopVoiceAllowed(envId, input.binding))
      ? openDesktopVoice(input, handlers)
      : openSession(input, handlers);
  },
};

export const launchEmptyVoiceThread = makeVoiceThreadLauncher(runOnConnectionRuntime, "web");

/** The app's single voice conversation. The microphone is exclusive, so there is one per client. */
export const voiceMode = new VoiceModeController(platform);

export function isVoiceTargetFor(
  state: VoiceModeState,
  target: VoiceSessionTarget | null,
): boolean {
  return (
    target !== null &&
    state.target !== null &&
    state.target.environmentId === target.environmentId &&
    state.target.threadId === target.threadId
  );
}

export function useVoiceMicrophoneReserved(): boolean {
  return useSyncExternalStore(voiceMode.subscribe, voiceMode.isMicrophoneReserved, () => false);
}

export function useVoiceModeState(): VoiceModeState {
  return useSyncExternalStore(voiceMode.subscribe, voiceMode.getState, voiceMode.getState);
}

/** The conversation phase on `target`; "idle" while voice is off or on another thread. */
export function useVoicePhaseFor(target: VoiceSessionTarget | null): VoiceModePhase {
  const getPhase = () => {
    const state = voiceMode.getState();
    return isVoiceTargetFor(state, target) ? state.phase : "idle";
  };
  return useSyncExternalStore(voiceMode.subscribe, getPhase, getPhase);
}

/**
 * Starts or stops voice on `target`. An unavailable thread explains why
 * instead of failing on the server.
 */
export function toggleThreadVoice(target: VoiceSessionTarget, availability: VoiceAvailability) {
  if (voiceMode.isActiveFor(target)) {
    voiceMode.stop();
    return;
  }
  if (availability.kind === "unsupported") return;
  if (availability.kind === "unavailable") {
    toastManager.add({ type: "info", title: availability.reason });
    return;
  }
  // Check before disabling dictation, so starting a call can never discard a recording.
  if (hasPresentedActiveVoiceInput()) {
    toastManager.add({ type: "info", title: finishDictationNotice() });
    return;
  }
  void voiceMode.start(target);
}

// Errors and provider-side ends surface once as a toast on the conversation's
// thread. A user stop leaves neither set, so it stays silent.
let lastPhase: VoiceModePhase = "idle";
voiceMode.subscribe((state) => {
  const previousPhase = lastPhase;
  lastPhase = state.phase;
  if (state.phase !== "idle" || state.target === null) return;
  if (state.error === null && state.endedReason === null) return;
  const threadRef = scopeThreadRef(
    EnvironmentId.make(state.target.environmentId),
    ThreadId.make(state.target.threadId),
  );
  if (state.error !== null) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          previousPhase === "active"
            ? m(msg("Voice conversation ended"))
            : m(msg("Couldn't start voice")),
        description: state.error,
        data: { threadRef },
      }),
    );
  } else if (state.endedReason !== null) {
    toastManager.add({
      type: "info",
      title: describeVoiceEnd(state.endedReason, m),
      data: { threadRef },
    });
  }
  voiceMode.dismiss();
});
