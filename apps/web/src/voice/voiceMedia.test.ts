import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getMicrophone, playRemoteAudio } from "./voiceMedia";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("Mac voice media", () => {
  it.each(["headset", ""])(
    "uses the chosen microphone %s with echo control and no camera",
    async (deviceId) => {
      const getUserMedia = vi.fn().mockResolvedValue({});
      vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
      await getMicrophone(
        async () => deviceId,
        () => false,
      );
      expect(getUserMedia).toHaveBeenCalledWith({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        },
        video: false,
      });
    },
  );
  it("does not interrupt a dictation started during device selection", async () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    let dictating = false;
    const selection = Promise.withResolvers<string>();
    const pending = getMicrophone(
      () => selection.promise,
      () => dictating,
    );
    dictating = true;
    selection.resolve("");
    await expect(pending).rejects.toThrow("Finish dictation");
    expect(getUserMedia).not.toHaveBeenCalled();
  });
  it("explains when a remote connection cannot use microphone access", async () => {
    vi.stubGlobal("navigator", {});
    await expect(
      getMicrophone(
        async () => "",
        () => false,
      ),
    ).rejects.toThrow("HTTPS");
  });
  it.each([false, true])(
    "reports blocked playback only for the current player, disposed %s",
    async (disposed) => {
      const player = {
        play: vi.fn().mockRejectedValue(new Error("blocked")),
        pause: vi.fn(),
        srcObject: null,
      };
      vi.stubGlobal("Audio", function Audio() {
        return player;
      });
      const fail = vi.fn();
      const release = playRemoteAudio({ getAudioTracks: () => [], getTracks: () => [] }, fail);
      if (disposed) release();
      await Promise.resolve();
      expect(fail).toHaveBeenCalledTimes(disposed ? 0 : 1);
      if (!disposed) release();
      expect(player.pause).toHaveBeenCalledOnce();
      expect(player.srcObject).toBeNull();
    },
  );
});
