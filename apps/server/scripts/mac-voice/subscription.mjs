// The terminal component uses the same account checks, fixed transcription service
// and error policy as native T3 voice. Only the transcript leaves this process.
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { readDictationLogin, transcribeCodexAudio } from "../../src/provider/CodexDictation.ts";
export { codexAllowsSubscriptionVoice } from "../../src/provider/CodexProvider.ts";
export {
  readRealtimeDelegationFromItem,
  readRealtimeDelegationInput,
} from "../../src/provider/CodexVoice.ts";

export function transcribe(request, pcm, signal) {
  if (!pcm.length || pcm.length % 2 !== 0 || pcm.length > 24 * 1024 * 1024) throw Error("audio");
  const wave = Buffer.alloc(44 + pcm.length);
  wave.write("RIFF", 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(16_000, 24);
  wave.writeUInt32LE(32_000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(pcm.length, 40);
  pcm.copy(wave, 44);
  const login = readDictationLogin({
    request: (method, params) => Effect.tryPromise(() => request(method, params)),
  });
  const result = Effect.flatMap(HttpClient.HttpClient, (http) =>
    transcribeCodexAudio(http, login, wave.buffer),
  );
  return Effect.runPromise(Effect.provide(result, FetchHttpClient.layer), { signal }).finally(() =>
    wave.fill(0),
  );
}
