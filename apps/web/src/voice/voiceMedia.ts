import type { VoiceMediaStream } from "@t3tools/client-runtime/voice-mode";
import { msg } from "gt-react";
import { m } from "../i18n/messages";

export const finishDictationNotice = () => m(msg`Finish dictation before starting live voice.`);

export async function getMicrophone(
  chooseRecordingMicrophone: () => Promise<string>,
  hasPresentedActiveVoiceInput: () => boolean,
): Promise<MediaStream> {
  const mediaDevices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  // Browsers only expose the microphone API on secure origins, so a remote
  // environment opened over plain HTTP has no `mediaDevices` at all.
  if (!mediaDevices?.getUserMedia) {
    throw new Error(
      m(msg`Voice needs microphone access, which requires HTTPS when connecting remotely.`),
    );
  }
  const selected = await chooseRecordingMicrophone();
  if (hasPresentedActiveVoiceInput()) throw new Error(finishDictationNotice());
  return mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      ...(selected ? { deviceId: { exact: selected } } : {}),
    },
    video: false,
  });
}

export function playRemoteAudio(stream: VoiceMediaStream, onFailure: () => void): () => void {
  let disposed = false;
  const audio = new Audio();
  audio.autoplay = true;
  audio.srcObject = stream as MediaStream;
  void audio.play().catch(() => {
    if (!disposed) onFailure();
  });
  return () => {
    disposed = true;
    audio.pause();
    audio.srcObject = null;
  };
}
