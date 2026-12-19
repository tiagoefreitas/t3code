import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession } from "../../state/session";
import { chooseVoiceDestination, voiceGrantAtom, voiceRouteAtom } from "./voiceDestination";
import { readVoiceGrant } from "./voiceGrantStorage";

const mocks = vi.hoisted(() => ({
  read: vi.fn<() => Promise<string | null>>(async () => null),
  write: vi.fn(),
  markerRead: vi.fn<() => string>(),
  markerWrite: vi.fn<(id: string) => void>(),
  probe: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
  onMac: vi.fn(),
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("../voice-mode/macVoice", () => ({ transcribeOnMac: mocks.onMac }));
vi.mock("expo", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "T3NativeControls"
      ? { macVoiceEnvironment: () => "stock-mac" }
      : { decodeRecording: async () => new Uint8Array([0, 0]) },
}));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));
vi.mock("expo-file-system", () => ({
  Paths: { document: "file:///app/" },
  File: class {
    textSync = mocks.markerRead;
    writeSync = mocks.markerWrite;
    write(id: string) {
      return Promise.resolve().then(() => mocks.markerWrite(id));
    }
  },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: mocks.read,
  setItem: mocks.write,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
}));
vi.mock("../../lib/uuid", () => {
  let nextGrant = 0;
  return { uuidv4: () => `test-grant-${++nextGrant}` };
});
vi.mock("../../lib/protectedData", () => ({ whenProtectedDataAvailable: async () => {} }));
vi.mock("../../connection/runtime", async () => ({
  connectionAtomRuntime: Atom.runtime((await import("effect/http")).FetchHttpClient.layer),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    providersByEnvironmentAtom: Atom.make(
      new Map(
        ["stock-mac", "old"].map((id) => [
          id,
          [
            {
              instanceId: "codex",
              driver: "codex",
              enabled: true,
              installed: true,
              supportsVoice: false,
            },
          ],
        ]),
      ),
    ),
    presentationAtom: Atom.family((id: string) => {
      mocks.probe(id);
      return Atom.make({
        connection: { phase: id === "offline" ? "offline" : "connected" },
        serverConfig: {
          environment: {
            capabilities: {
              voiceTranscription: true,
              cloudVoiceTranscription: true,
              codexSubscriptionDictation: id !== "old" && id !== "stock-mac",
            },
          },
        },
      });
    }),
  },
}));
vi.mock("../../state/session", async () => {
  const Option = await import("effect/Option");
  return {
    environmentSession: {
      preparedConnectionValueAtom: Atom.family((environmentId: string) =>
        Atom.make(
          Option.some({
            environmentId,
            httpBaseUrl: `https://${environmentId}.test`,
            httpAuthorization: { _tag: "Bearer", token: "fixture" },
          }),
        ),
      ),
      sessionStateAtom: Atom.family((_id: string) => Atom.make(true)),
    },
    sessionHasScope: (permitted: boolean, scope: string) =>
      !scope.startsWith("terminal:") || permitted,
  };
});

it.each(["secure store", "marker"])(
  "revokes across restarts when writing the %s fails",
  async (failedStore) => {
    let saved: string | null = null;
    let marker = "";
    mocks.read.mockImplementation(async () => saved);
    mocks.write.mockImplementation((_key: string, value: string) => {
      saved = value;
    });
    mocks.markerRead.mockImplementation(() => marker);
    mocks.markerWrite.mockImplementation((id) => {
      marker = id;
    });
    const host = EnvironmentId.make("my-server");
    try {
      chooseVoiceDestination(host);
      expect(marker).toBe(appAtomRegistry.get(voiceGrantAtom)?.id);
      expect((await readVoiceGrant())?.destination.environmentId).toBe(host);
      mocks.markerRead.mockReturnValueOnce("");
      expect(await readVoiceGrant()).toBeNull();
      const old = { saved, marker };
      const failedWrite = failedStore === "secure store" ? mocks.write : mocks.markerWrite;
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      chooseVoiceDestination(null);
      expect(failedStore === "secure store" ? saved : marker).toBe(
        failedStore === "secure store" ? old.saved : old.marker,
      );
      expect(await readVoiceGrant()).toBeNull();
      chooseVoiceDestination(host);
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      expect(() => chooseVoiceDestination(EnvironmentId.make("other-host"))).toThrow();
      expect(appAtomRegistry.get(voiceGrantAtom)).toBeNull();
      expect(await readVoiceGrant()).toBeNull();
    } finally {
      mocks.read.mockReset();
      mocks.write.mockReset();
      mocks.markerRead.mockReset();
      mocks.markerWrite.mockReset();
      appAtomRegistry.reset();
    }
  },
);

it("keeps local as the default and never reuses consent for an offline or reselected host", async () => {
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  try {
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    expect(mocks.probe).not.toHaveBeenCalled();
    chooseVoiceDestination(EnvironmentId.make("offline"));
    expect(appAtomRegistry.get(voiceRouteAtom)).toEqual({ transcriber: null });
    const host = EnvironmentId.make("my-server");
    chooseVoiceDestination(host);
    const first = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
    expect(first).toBeTruthy();
    chooseVoiceDestination(null);
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    chooseVoiceDestination(host);
    const current = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
    await expect(first!.prepare({ signal: new AbortController().signal })).rejects.toThrow(
      "Your transcription choice changed.",
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
    mocks.fetch
      .mockResolvedValueOnce(
        Response.json({
          supported: true,
          state: "ready",
          modelId: "fixture",
          model: "Fixture",
          size: 1,
          supportsStreaming: false,
          supportsTranslation: false,
          acceleration: "cpu",
          modelUnloadTimeout: "never",
          gpuDevices: [],
          benchmarkTier: "cpu",
        }),
      )
      .mockResolvedValueOnce(Response.json({ text: "hello" }));
    const options = { signal: new AbortController().signal };
    const recording = await current!.prepare(options);
    await expect(recording.transcribe("file:///voice.m4a", options)).resolves.toBe("hello");
    expect(mocks.fetch.mock.calls.map(([url, init]) => [String(url), init?.redirect])).toEqual([
      ["https://my-server.test/api/voice/status", "error"],
      ["https://my-server.test/api/voice/transcribe", "error"],
    ]);
    chooseVoiceDestination(host, "openai");
    const cloud = appAtomRegistry.get(voiceRouteAtom)!.transcriber!;
    mocks.fetch.mockResolvedValueOnce(Response.json({ openai: false, xai: true }));
    const missingKey = await cloud.prepare(options);
    await expect(missingKey.start?.("file:///voice.m4a", options)).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("Add your OpenAI API key"),
    });
    mocks.fetch.mockResolvedValueOnce(Response.json({ openai: true, xai: true }));
    const recorded = await cloud.prepare(options);
    chooseVoiceDestination(host, "xai");
    await expect(recorded.transcribe("file:///voice.m4a", options)).rejects.toThrow(
      "Your transcription choice changed.",
    );
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true }))
      .mockResolvedValueOnce(Response.json({ text: "cloud" }));
    const next = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
    await expect(next.transcribe("file:///voice.m4a", options)).resolves.toBe("cloud");
    mocks.fetch.mockResolvedValueOnce(
      Response.json(
        {
          _tag: "CloudSpeechError",
          provider: "xai",
          reason: "rejected-key",
        },
        { status: 422 },
      ),
    );
    await expect(next.transcribe("file:///voice.m4a", options)).rejects.toMatchObject({
      _tag: "VoiceTranscriptionError",
      code: "transcription-failed",
      message: expect.stringContaining("rejected this API key"),
    });
    expect(mocks.fetch.mock.calls.slice(2).map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/voice/cloud/keys",
      "/api/voice/cloud/keys",
      "/api/voice/cloud/keys",
      "/api/voice/cloud/xai/transcribe",
      "/api/voice/cloud/xai/transcribe",
    ]);
    // OpenRouter without a model is no destination; with one, the exact id travels with the audio.
    chooseVoiceDestination(host, "openrouter");
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    chooseVoiceDestination(host, "openrouter", "acme/transcribe-1");
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true, openrouter: true }))
      .mockResolvedValueOnce(Response.json({ text: "routed" }));
    const routed = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
    await expect(routed.transcribe("file:///voice.m4a", options)).resolves.toBe("routed");
    const upload = new URL(String(mocks.fetch.mock.lastCall![0]));
    expect(upload.pathname).toBe("/api/voice/cloud/openrouter/transcribe");
    expect(upload.searchParams.get("model")).toBe("acme/transcribe-1");
    const failWrite = () => {
      throw new Error("Device storage is unavailable");
    };
    mocks.markerWrite.mockImplementationOnce(failWrite);
    mocks.write.mockImplementationOnce(failWrite);
    expect(() => chooseVoiceDestination(null)).toThrow("Device storage is unavailable");
    expect(appAtomRegistry.get(voiceGrantAtom)).toBeNull();
    await expect(current!.prepare(options)).rejects.toThrow("Your transcription choice changed.");
  } finally {
    unmount();
    appAtomRegistry.reset();
  }
});

it("requires a subscription grant and never reuses a recording after the user switches back", async () => {
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  const options = { signal: new AbortController().signal };
  const host = EnvironmentId.make("my-server");
  mocks.fetch.mockReset();
  try {
    chooseVoiceDestination(EnvironmentId.make("old"), "codex");
    expect(appAtomRegistry.get(voiceRouteAtom)).toEqual({ transcriber: null });
    chooseVoiceDestination(host, "codex");
    const transcriber = appAtomRegistry.get(voiceRouteAtom)!.transcriber!;
    mocks.fetch.mockResolvedValueOnce(Response.json({ openai: true, xai: false }));
    const missing = await transcriber.prepare(options);
    await expect(missing.start?.("file:///example.m4a", options)).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("Sign in with ChatGPT"),
    });
    const ready = () => Response.json({ openai: false, xai: false, codexSubscription: true });
    mocks.fetch
      .mockResolvedValueOnce(ready())
      .mockResolvedValueOnce(Response.json({ text: "Olá, good morning." }));
    const recording = await transcriber.prepare(options);
    expect(recording.locale).toBe("auto");
    await expect(recording.transcribe("file:///example.m4a", options)).resolves.toBe(
      "Olá, good morning.",
    );
    mocks.fetch.mockResolvedValueOnce(ready());
    const stale = await transcriber.prepare(options);
    await stale.start?.("file:///example.m4a", options);
    chooseVoiceDestination(null);
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    await expect(stale.transcribe("file:///example.m4a", options)).rejects.toThrow(
      "Your transcription choice changed.",
    );
    expect(mocks.fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/voice/cloud/keys",
      "/api/voice/cloud/keys",
      "/api/voice/cloud/codex/transcribe",
      "/api/voice/cloud/keys",
    ]);
  } finally {
    unmount();
    appAtomRegistry.reset();
    mocks.fetch.mockReset();
  }
});

it("uses the Mac helper only for the pinned server and stops when terminal access changes", async () => {
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  const mac = EnvironmentId.make("stock-mac");
  const permissions = environmentSession.sessionStateAtom(mac) as unknown as Atom.Writable<boolean>;
  const options = { signal: new AbortController().signal };
  mocks.fetch.mockReset();
  mocks.onMac.mockResolvedValueOnce("Olá, welcome back.");
  try {
    chooseVoiceDestination(EnvironmentId.make("old"), "codex");
    expect(appAtomRegistry.get(voiceRouteAtom)).toEqual({ transcriber: null });
    chooseVoiceDestination(mac, "codex");
    const transcriber = appAtomRegistry.get(voiceRouteAtom)!.transcriber!;
    const recording = await transcriber.prepare(options);
    expect(recording.locale).toBe("auto");
    await expect(recording.transcribe("file:///example.m4a", options)).resolves.toBe(
      "Olá, welcome back.",
    );
    expect(mocks.onMac).toHaveBeenCalledOnce();
    expect(mocks.onMac.mock.calls[0]?.[0]).toBe(mac);
    const stale = await transcriber.prepare(options);
    appAtomRegistry.set(permissions, false);
    expect(appAtomRegistry.get(voiceRouteAtom)).toEqual({ transcriber: null });
    await expect(stale.transcribe("file:///example.m4a", options)).rejects.toThrow(
      "Your transcription choice changed.",
    );
    expect(mocks.onMac).toHaveBeenCalledOnce();
    expect(mocks.fetch).not.toHaveBeenCalled();
  } finally {
    unmount();
    appAtomRegistry.reset();
    mocks.fetch.mockReset();
    mocks.onMac.mockReset();
  }
});
