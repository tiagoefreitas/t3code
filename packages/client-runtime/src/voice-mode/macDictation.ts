// oxlint-disable effecttsgo/global-timers -- Each recording owns its upload deadline.
import type { EnvironmentId } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { VoiceTranscriptionError } from "../voice-input/transcription.ts";
import { macVoiceTerminal } from "./macVoice.ts";
import { openVoiceChannel, uploadDictation, type MacVoiceCrypto } from "./macVoiceChannel.ts";

/** Send a completed 16 kHz, mono signed PCM16 recording to the chosen Mac only. */
export function makeMacDictation(platform: {
  readonly enabled: (id: EnvironmentId) => boolean;
  readonly uuid: () => string;
  readonly native: MacVoiceCrypto | null;
  readonly getRegistry: (
    signal: AbortSignal,
  ) => Promise<Context.Service.Shape<typeof EnvironmentRegistry>>;
  readonly failureMessage: (reason: string) => string;
}) {
  const { enabled, native, uuid, getRegistry, failureMessage } = platform;
  return function transcribeOnMac(
    id: EnvironmentId,
    pcm: Uint8Array,
    signal: AbortSignal,
    canSend: () => boolean,
  ) {
    return new Promise<string>((resolve, reject) => {
      const controller = new AbortController();
      const permitted = () =>
        !controller.signal.aborted && !signal.aborted && enabled(id) && canSend();
      let close: (() => void) | undefined;
      const timeout = setTimeout(() => fail("dictation"), 150_000);
      const cancel = () => fail("cancelled");
      function cleanup() {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        controller.abort();
        close?.();
      }
      function fail(reason: string) {
        if (controller.signal.aborted) return;
        cleanup();
        reject(
          new VoiceTranscriptionError({
            code: reason === "cancelled" ? "cancelled" : "transcription-failed",
            message: failureMessage(reason),
          }),
        );
      }
      if (!permitted()) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      void getRegistry(controller.signal)
        .then((registry) => {
          if (!permitted()) return cancel();
          if (!native) return fail("terminal");
          const challenge = uuid();
          close = openVoiceChannel({
            challenge,
            native,
            terminal: macVoiceTerminal(registry, id, challenge),
            canSend: permitted,
            onReady: (send) => uploadDictation(send, pcm),
            onEvent(packet) {
              if (!permitted()) return cancel();
              if (packet.type !== "dictated" || typeof packet.text !== "string")
                return fail("dictation");
              cleanup();
              resolve(packet.text);
            },
            onFailure: fail,
          });
        })
        .catch(() => fail("terminal"));
    });
  };
}
