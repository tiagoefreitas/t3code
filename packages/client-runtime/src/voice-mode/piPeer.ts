import type { VoiceModePlatform } from "./controller.ts";
import type { MacVoiceSend } from "./macVoiceChannel.ts";

const inbound = new Set([
  "turn.created",
  "turn.done",
  "input_transcript.added",
  "output_transcript.added",
  "delegation.created",
  "delegation.context.appended",
  "session.context.appended",
  "error",
]);

// Pi Live Voice drives the existing ordered events channel. Audio never passes
// through the terminal. Only the extension's conversation events go to the Mac.
export function connectPiPeer(
  input: Parameters<VoiceModePlatform["openSession"]>[0],
  send: MacVoiceSend,
  fail: (reason: string) => void,
) {
  const events = input.events;
  if (!events?.send || !input.suppressSpeaker) throw new Error("Missing Pi voice peer");
  let active = true;
  let ready = false;
  const lost = () => {
    if (active) fail("disconnected");
  };
  const opened = () => {
    if (!active || ready) return;
    ready = true;
    void send({ type: "pi.ready" }).catch(lost);
  };
  events.onopen = opened;
  events.onmessage = ({ data }) => {
    if (!active || typeof data !== "string") return;
    try {
      if (data.length > 96_000) return lost();
      const message = JSON.parse(data) as { type?: string };
      if (!message?.type || !inbound.has(message.type)) return;
      if (!ready || new TextEncoder().encode(data).length > 46_000) return lost();
      void send({ type: "pi.data", message }).catch(lost);
    } catch {
      lost();
    }
  };
  if (events.readyState === "open") opened();
  return {
    receive(packet: Record<string, unknown>) {
      if (packet.type === "pi.speaker" && typeof packet.suppressed === "boolean") {
        input.suppressSpeaker?.(packet.suppressed);
        return true;
      }
      if (packet.type !== "pi.data") return false;
      const message = packet.message;
      if (
        !ready ||
        !active ||
        events.readyState !== "open" ||
        !message ||
        typeof message !== "object" ||
        !("type" in message) ||
        (message.type !== "delegation.context.append" && message.type !== "session.context.append")
      )
        throw new Error("Invalid Pi voice event");
      events.send!(JSON.stringify(message));
      return true;
    },
    close() {
      active = false;
      events.onopen = null;
      events.onmessage = null;
      input.suppressSpeaker?.(false);
    },
  };
}
