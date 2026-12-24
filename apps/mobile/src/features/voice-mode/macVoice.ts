import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  makeDirectCodexVoiceOpener,
  makeMacDictation,
  makeMacVoiceOpener,
  type VoiceBinding,
} from "@t3tools/client-runtime/voice-mode";
import { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadDetails } from "../../state/threads";
import {
  directCodexFetch,
  getDirectOpenAiApiKey,
  getValidDirectCodexTokens,
} from "./directCodexAuth";
import {
  macVoiceEnabledAtom,
  macVoiceNative,
  macVoiceAllowed,
  resolveMobileVoiceDriver,
  threadAudioHost,
} from "./macVoiceAvailability";

const enabled = (id: EnvironmentId) => appAtomRegistry.get(macVoiceEnabledAtom(id));

async function getRegistry(signal: AbortSignal) {
  const runtime = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime),
    { signal },
  );
  return Context.get(runtime, EnvironmentRegistry.EnvironmentRegistry);
}

function failureMessage(reason: string) {
  switch (reason) {
    case "subscription":
      return m(msg("Sign in with ChatGPT in Codex on your Mac to use voice."));
    case "identity":
      return m(msg("Could not verify the voice helper on your Mac."));
    case "cancelled":
      return m(msg("Your transcription choice changed."));
    case "dictation":
      return m(msg("Codex could not transcribe this recording. Try again."));
    case "handoff":
      return m(msg("Check the selected thread for the result of your voice request."));
    default:
      return m(
        msg("Could not reach Codex voice. Check your Mac connection and terminal permission."),
      );
  }
}

export const transcribeOnMac = makeMacDictation({
  enabled,
  getRegistry,
  uuid: uuidv4,
  native: macVoiceNative,
  failureMessage,
});

export const openMacVoice = makeMacVoiceOpener({
  creationSource: "mobile",
  appAtomRegistry,
  threadState: environmentThreadDetails.stateAtom,
  getRegistry,
  uuid: uuidv4,
  native: macVoiceNative,
  enabled: macVoiceAllowed,
  audioHost: threadAudioHost,
  resolveDriver: resolveMobileVoiceDriver,
  failureMessage: (reason, driver: VoiceBinding["driver"]) =>
    driver === "pi" && reason === "subscription"
      ? m(msg("Sign in to OpenAI Codex in Pi on your Mac to use Pi Live Voice."))
      : failureMessage(reason),
});

export const openDirectCodexVoice = makeDirectCodexVoiceOpener({
  creationSource: "mobile",
  appAtomRegistry,
  threadState: environmentThreadDetails.stateAtom,
  getRegistry,
  getTokens: getValidDirectCodexTokens,
  getOpenAiApiKey: getDirectOpenAiApiKey,
  fetchFn: directCodexFetch,
  uuid: uuidv4,
  resolveDriver: resolveMobileVoiceDriver,
});
