import { describe, expect, it, vi } from "vite-plus/test";

import {
  appendVoiceCaption,
  finishVoiceCaption,
  VoiceModeController,
  type VoiceMediaStream,
  type VoiceModePlatform,
  type VoicePeerConnection,
  type VoiceSessionHandlers,
} from "./controller.ts";

const target = { environmentId: "env-1", threadId: "thread-1" };

function makeFakePlatform(options: { readonly denyMicrophone?: boolean } = {}) {
  const events = new Map<string, () => void>();
  const channel = {
    addEventListener: (key: string, cb: () => void) => events.set(key, cb),
    removeEventListener: (key: string) => events.delete(key),
    close: vi.fn(),
  };
  const track = {
    enabled: true,
    stopped: false,
    stop: () => void (track.stopped = true),
    addEventListener: (key: string, cb: () => void) => events.set(key, cb),
    removeEventListener: (key: string) => events.delete(key),
  };
  const microphone: VoiceMediaStream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const listeners = new Map<string, (event: never) => void>();
  const peer = {
    connectionState: "new",
    iceGatheringState: "complete",
    localDescription: { sdp: "v=offer\r\n" },
    closed: false,
    remoteSdp: null as string | null,
    dataChannels: [] as string[],
    addTrack: () => undefined,
    createDataChannel: (label: string) => {
      peer.dataChannels.push(label);
      return channel;
    },
    emit: (name: string, event: unknown = {}) => listeners.get(name)?.(event as never),
    change: (state: string) => {
      peer.connectionState = state;
      peer.emit("connectionstatechange");
    },
    createOffer: async () => ({ sdp: "v=offer\r\n" }),
    setLocalDescription: async () => undefined,
    setRemoteDescription: async (description: { sdp: string }) => {
      peer.remoteSdp = description.sdp;
    },
    getStats: async () => ({ forEach: () => undefined }),
    addEventListener: (type: string, listener: (event: never) => void) =>
      void listeners.set(type, listener),
    close: () => void (peer.closed = true),
    connect: () => {
      peer.connectionState = "connected";
      listeners.get("connectionstatechange")?.({} as never);
    },
  };
  const sessions: Array<{
    readonly offerSdp: string;
    readonly handlers: VoiceSessionHandlers;
    cancelled: boolean;
  }> = [];
  const platform: VoiceModePlatform = {
    createPeerConnection: () => peer as unknown as VoicePeerConnection,
    getMicrophone: async () => {
      if (options.denyMicrophone) {
        throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
      }
      return microphone;
    },
    playRemoteAudio: () => () => undefined,
    openSession: (input, handlers) => {
      const session = { offerSdp: input.offerSdp, handlers, cancelled: false };
      sessions.push(session);
      return () => void (session.cancelled = true);
    },
  };
  return { platform, peer, track, sessions, events, channel, microphone };
}

async function startConversation() {
  const fake = makeFakePlatform();
  const controller = new VoiceModeController(fake.platform);
  await controller.start(target);
  const session = fake.sessions[0]!;
  return { ...fake, controller, session };
}

describe("VoiceModeController", () => {
  it("sends the locally gathered ICE candidates with the offer", async () => {
    const fake = makeFakePlatform();
    const ready = Promise.withResolvers<void>();
    fake.peer.iceGatheringState = "gathering";
    fake.peer.setLocalDescription = async () => {
      ready.resolve();
    };
    const controller = new VoiceModeController(fake.platform);
    const starting = controller.start(target);
    await ready.promise;
    expect(fake.sessions).toHaveLength(0);
    fake.peer.localDescription = { sdp: "v=offer\r\na=candidate:gathered\r\n" };
    fake.peer.iceGatheringState = "complete";
    await starting;
    expect(fake.sessions[0]?.offerSdp).toContain("a=candidate:gathered");
    controller.stop();
  });

  it("checks the provider session before requesting microphone access", async () => {
    const fake = makeFakePlatform();
    let microphoneRequested = false;
    const controller = new VoiceModeController({
      ...fake.platform,
      validateTarget: () => Promise.reject(new Error("Provider unavailable.")),
      getMicrophone: async () => {
        microphoneRequested = true;
        return fake.platform.getMicrophone();
      },
    });
    await controller.start(target);
    expect(microphoneRequested).toBe(false);
    expect(fake.sessions).toHaveLength(0);
    expect(controller.getState().error).toContain("Provider unavailable.");
  });

  it("negotiates WebRTC through the voice session and activates once both sides are up", async () => {
    const { controller, peer, session } = await startConversation();
    expect(peer.dataChannels).toEqual(["oai-events"]);
    expect(session.offerSdp).toBe("v=offer\r\n");
    expect(controller.getState().phase).toBe("connecting");

    session.handlers.onEvent({ type: "answer", sdp: "v=answer\r\n" });
    await Promise.resolve();
    expect(peer.remoteSdp).toBe("v=answer\r\n");

    session.handlers.onEvent({ type: "started" });
    expect(controller.getState().phase).toBe("connecting");
    peer.connect();
    expect(controller.getState().phase).toBe("active");
    controller.stop();
  });

  it("keeps ephemeral captions and reports why Codex ended the conversation", async () => {
    const { controller, peer, session, track } = await startConversation();
    session.handlers.onEvent({ type: "transcript.delta", role: "user", delta: "run the" });
    session.handlers.onEvent({ type: "transcript.delta", role: "user", delta: " tests" });
    expect(controller.getState().captions).toEqual([
      { role: "user", text: "run the tests", final: false },
    ]);

    session.handlers.onEvent({ type: "closed", reason: "transport_closed" });
    const state = controller.getState();
    expect(state.phase).toBe("idle");
    expect(state.captions).toEqual([]);
    expect(state.endedReason).toBe("transport_closed");
    expect(state.target).toEqual(target);
    expect(peer.closed).toBe(true);
    expect(track.stopped).toBe(true);
  });

  it("ends the server session and releases the microphone when the user stops", async () => {
    const { controller, peer, session, track } = await startConversation();
    controller.toggle(target);
    expect(session.cancelled).toBe(true);
    expect(peer.closed).toBe(true);
    expect(track.stopped).toBe(true);
    expect(controller.getState()).toMatchObject({ phase: "idle", endedReason: null, error: null });
  });

  it("mutes by disabling the microphone track", async () => {
    const { controller, track } = await startConversation();
    controller.toggleMuted();
    expect(track.enabled).toBe(false);
    expect(controller.getState().muted).toBe(true);
    controller.toggleMuted();
    expect(track.enabled).toBe(true);
    controller.stop();
  });

  it.each(["ended", "close", "error"])(
    "cleans up on unexpected track or channel %s",
    async (event) => {
      const { controller, peer, track, session, events, channel } = await startConversation();
      session.handlers.onEvent({ type: "started" });
      peer.connect();
      expect(events.has(event)).toBe(true);
      events.get(event)!();
      expect(controller.getState().phase).toBe("idle");
      expect(controller.getState().error).toBeTruthy();
      expect(track.stopped).toBe(true);
      expect(peer.closed).toBe(true);
      expect(session.cancelled).toBe(true);
      expect(channel.close).toHaveBeenCalledOnce();
      expect(events.size).toBe(0);
    },
  );

  it("allows a brief interruption and releases a permanently disconnected peer", async () => {
    vi.useFakeTimers();
    try {
      const { controller, peer, track, session } = await startConversation();
      session.handlers.onEvent({ type: "started" });
      peer.connect();
      peer.change("disconnected");
      await vi.advanceTimersByTimeAsync(8000);
      peer.connect();
      await vi.advanceTimersByTimeAsync(5000);
      expect(controller.getState().phase).toBe("active");
      expect(track.stopped).toBe(false);
      peer.change("disconnected");
      await vi.advanceTimersByTimeAsync(10000);
      expect(controller.getState().phase).toBe("idle");
      expect(track.stopped).toBe(true);
      expect(session.cancelled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reserves the microphone while an abandoned permission prompt is resolving", async () => {
    const fake = makeFakePlatform();
    const mic = Promise.withResolvers<VoiceMediaStream>();
    const getMicrophone = vi.fn(() => mic.promise);
    const release = vi.fn();
    const controller = new VoiceModeController({ ...fake.platform, getMicrophone });
    const starting = controller.start(target);
    await Promise.resolve();
    expect(getMicrophone).toHaveBeenCalledOnce();
    controller.stop();
    expect(controller.getState().phase).toBe("idle");
    expect(controller.isMicrophoneReserved()).toBe(true);
    await controller.start({ ...target, threadId: "another" });
    expect(getMicrophone).toHaveBeenCalledOnce();
    mic.resolve({ ...fake.microphone, release });
    await starting;
    expect(fake.track.stopped).toBe(true);
    expect(release).toHaveBeenCalledOnce();
    expect(controller.isMicrophoneReserved()).toBe(false);
    expect(fake.sessions).toHaveLength(0);
  });

  it("releases the native stream even if an earlier cleanup step throws", async () => {
    const fake = makeFakePlatform();
    const release = vi.fn();
    const controller = new VoiceModeController({
      ...fake.platform,
      getMicrophone: async () => ({ ...fake.microphone, release }),
      openSession: () => () => {
        throw new Error("transport already closed");
      },
    });
    fake.peer.close = () => {
      throw new Error("native peer already gone");
    };
    await controller.start(target);
    controller.stop();
    controller.stop();
    expect(fake.track.stopped).toBe(true);
    expect(release).toHaveBeenCalledOnce();
    expect(controller.getState().phase).toBe("idle");
  });

  it("accepts a streamless remote audio track and reports blocked playback", async () => {
    const fake = makeFakePlatform();
    const fallback = vi.fn(() => fake.microphone);
    let fail: (() => void) | undefined;
    const stop = vi.fn();
    const controller = new VoiceModeController({
      ...fake.platform,
      streamForTrack: fallback,
      playRemoteAudio: (_, onFailure) => {
        fail = onFailure;
        return stop;
      },
    });
    await controller.start(target);
    fake.peer.emit("track", { streams: [], track: fake.track });
    expect(fallback).toHaveBeenCalledWith(fake.track);
    fail?.();
    expect(controller.getState().error).toContain("audio output");
    expect(stop).toHaveBeenCalledOnce();
    expect(fake.track.stopped).toBe(true);
  });

  it("does not revive a stopped peer when offer creation completes late", async () => {
    const fake = makeFakePlatform();
    const offer = Promise.withResolvers<{ sdp: string }>();
    const created = Promise.withResolvers<void>();
    fake.peer.createOffer = () => {
      created.resolve();
      return offer.promise;
    };
    const setLocalDescription = vi.fn(async () => undefined);
    fake.peer.setLocalDescription = setLocalDescription;
    const controller = new VoiceModeController(fake.platform);
    const starting = controller.start(target);
    await created.promise;
    controller.stop();
    offer.resolve({ sdp: "late" });
    await starting;
    expect(setLocalDescription).not.toHaveBeenCalled();
    expect(fake.sessions).toHaveLength(0);
    expect(controller.getState().phase).toBe("idle");
  });

  it("cancels a transport that reports failure during setup", async () => {
    const fake = makeFakePlatform();
    const cancel = vi.fn();
    const controller = new VoiceModeController({
      ...fake.platform,
      openSession: (_, handlers) => {
        handlers.onError("signaling closed");
        return cancel;
      },
    });
    await controller.start(target);
    expect(controller.getState().error).toBe("signaling closed");
    expect(cancel).toHaveBeenCalledOnce();
    expect(fake.track.stopped).toBe(true);
  });

  it("explains a denied microphone without opening a session", async () => {
    const fake = makeFakePlatform({ denyMicrophone: true });
    const controller = new VoiceModeController(fake.platform);
    await controller.start(target);
    expect(fake.sessions).toHaveLength(0);
    expect(controller.getState()).toMatchObject({
      phase: "idle",
      error: "Microphone access was denied.",
    });
  });
});

describe("voice captions", () => {
  it("bounds the first streaming caption as well as later deltas", () => {
    const text = "a".repeat(1500) + "end";
    expect(appendVoiceCaption([], "user", text)).toEqual([
      { role: "user", text: text.slice(-1024), final: false },
    ]);
  });
  it("interleaves speakers and settles each with its final text", () => {
    let captions = appendVoiceCaption([], "user", "hello");
    captions = appendVoiceCaption(captions, "assistant", "Hi");
    captions = appendVoiceCaption(captions, "user", " there");
    captions = finishVoiceCaption(captions, "user", "Hello there.");
    expect(captions).toEqual([
      { role: "user", text: "Hello there.", final: true },
      { role: "assistant", text: "Hi", final: false },
    ]);
  });

  it("keeps only the most recent captions", () => {
    let captions = finishVoiceCaption([], "user", "one");
    for (const text of ["two", "three", "four", "five"]) {
      captions = finishVoiceCaption(captions, "assistant", text);
    }
    expect(captions.map((caption) => caption.text)).toEqual(["two", "three", "four", "five"]);
  });
});
