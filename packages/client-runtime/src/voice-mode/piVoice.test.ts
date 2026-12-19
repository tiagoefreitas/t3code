import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { voiceBinding } from "./session.ts";
import {
  awaitingFirstVoiceBinding,
  replyToVoiceRequest,
  sameVoiceBinding,
  voiceAudioHost,
} from "./macVoice.ts";
import { connectPiPeer } from "./piPeer.ts";
import { makeMacDictation } from "./macDictation.ts";

const threadId = ThreadId.make("voice-test");
const messageId = MessageId.make("spoken-request");
const modelSelection = { instanceId: "pi-work", model: "offline/model-a" };
const binding = {
  driver: "pi",
  providerThreadId: "pi-thread",
  instanceId: modelSelection.instanceId,
  model: modelSelection.model,
} as const;
const provider = {
  id: binding.providerThreadId,
  providerInstanceId: binding.instanceId,
  appThreadId: threadId,
  providerSessionId: "session",
  status: "idle",
  nativeThreadRef: { driver: "pi", strength: "strong" },
};
const run = {
  id: "spoken-run",
  threadId,
  userMessageId: messageId,
  providerThreadId: provider.id,
  providerInstanceId: provider.providerInstanceId,
  status: "completed",
  modelSelection,
};
const answer = {
  type: "assistant_message",
  threadId,
  runId: run.id,
  text: "Orange telescope",
  status: "completed",
  streaming: false,
};
const project = (overrides: Record<string, unknown> = {}) =>
  ({
    thread: {
      id: threadId,
      activeProviderThreadId: provider.id,
      modelSelection,
      deletedAt: null,
      archivedAt: null,
    },
    providerThreads: [provider],
    runs: [run],
    turnItems: [answer],
    ...overrides,
  }) as unknown as OrchestrationV2ThreadProjection;

describe("Pi Live Voice with a T3 provider binding", () => {
  it("never opens a Mac terminal for unapproved audio, a different environment or an aborted recording", async () => {
    const mac = EnvironmentId.make("voice-mac");
    const getRegistry = vi.fn(async () => {
      throw new Error("Unexpected terminal access");
    });
    const dictate = makeMacDictation({
      enabled: (id) => id === mac,
      native: null,
      uuid: () => "test",
      failureMessage: (reason) => reason,
      getRegistry,
    });
    const pcm = new Uint8Array([0, 0]);
    const controller = new AbortController();
    await expect(dictate(mac, pcm, controller.signal, () => false)).rejects.toMatchObject({
      code: "cancelled",
    });
    await expect(
      dictate(EnvironmentId.make("other"), pcm, controller.signal, () => true),
    ).rejects.toMatchObject({ code: "cancelled" });
    controller.abort();
    await expect(dictate(mac, pcm, controller.signal, () => true)).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(getRegistry).not.toHaveBeenCalled();
  });

  it("only opens a terminal on the pinned Mac, including for a paired remote thread", () => {
    const mac = EnvironmentId.make("voice-mac");
    const remote = EnvironmentId.make("voice-remote");
    expect(voiceAudioHost(mac, mac, remote)).toBe(mac);
    expect(voiceAudioHost(remote, mac, remote)).toBe(mac);
    expect(voiceAudioHost(remote, mac)).toBeNull();
    expect(voiceAudioHost(remote, null, remote)).toBeNull();
    expect(voiceAudioHost(remote, remote, remote)).toBeNull();
    expect(voiceAudioHost(EnvironmentId.make("unknown"), mac, remote)).toBeNull();
  });

  it("supports any Pi model but refuses a changed binding, weak reference, or different thread", () => {
    for (const model of [
      "local/one",
      "openai-codex/gpt-6.2-sol",
      "other/cloud-v1",
      "acme/model/b",
    ]) {
      const row = project({
        thread: { ...project().thread, modelSelection: { ...modelSelection, model } },
      });
      expect(voiceBinding(row, threadId)).toEqual({ ...binding, model });
    }
    expect(voiceBinding(project(), threadId)).toEqual(binding);
    expect(voiceBinding(project(), "other")).toBeNull();
    for (const patch of [
      { providerInstanceId: "other" },
      { providerSessionId: null },
      { appThreadId: "another" },
      { nativeThreadRef: { driver: "pi", strength: "weak" } },
      { nativeThreadRef: { driver: "cursor", strength: "strong" } },
    ])
      expect(
        voiceBinding(project({ providerThreads: [{ ...provider, ...patch }] }), threadId),
      ).toBeNull();
    for (const change of [
      { model: "changed" },
      { providerThreadId: "replaced" },
      { instanceId: "elsewhere" },
      { driver: "codex" as const },
    ])
      expect(sameVoiceBinding(binding, { ...binding, ...change })).toBe(false);
  });

  it("supports empty threads before their first turn and binds once the first turn runs", () => {
    const emptyProjection = project({
      thread: { ...project().thread, activeProviderThreadId: null },
      providerThreads: [],
    });
    expect(voiceBinding(emptyProjection, threadId)).toBeNull();
    const resolveDriver = (id: string) =>
      id === modelSelection.instanceId
        ? ("pi" as const)
        : id === "codex"
          ? ("codex" as const)
          : null;
    const unbound = voiceBinding(emptyProjection, threadId, resolveDriver);
    expect(unbound).toEqual({
      driver: "pi",
      instanceId: modelSelection.instanceId,
      providerThreadId: null,
      model: modelSelection.model,
    });
    expect(sameVoiceBinding(unbound!, unbound)).toBe(true);
    expect(sameVoiceBinding(unbound!, binding)).toBe(true);
    expect(sameVoiceBinding(unbound!, { ...binding, model: "other" })).toBe(false);
    expect(sameVoiceBinding(unbound!, { ...binding, instanceId: "other" })).toBe(false);
    expect(sameVoiceBinding(unbound!, { ...binding, driver: "codex" })).toBe(false);
    expect(replyToVoiceRequest(project(), unbound!, threadId, messageId)).toBe("Orange telescope");
    expect(
      voiceBinding(
        project({
          thread: {
            ...project().thread,
            activeProviderThreadId: null,
            archivedAt: "2026-12-14T00:00:00.000Z",
          },
          providerThreads: [],
        }),
        threadId,
        resolveDriver,
      ),
    ).toBeNull();
  });

  it("waits for the first native reference only while the matching turn is starting", () => {
    const empty = { ...binding, providerThreadId: null };
    const loading = { ...provider, status: "not_loaded", nativeThreadRef: null };
    const first = { ...run, status: "starting" };
    const waiting = (patch: Record<string, unknown> = {}) =>
      awaitingFirstVoiceBinding(
        project({ providerThreads: [loading], runs: [first], ...patch }),
        empty,
        threadId,
        messageId,
      );
    expect(waiting()).toBe(true);
    expect(waiting({ runs: [] })).toBe(true);
    expect(waiting({ runs: [{ ...first, providerThreadId: "another" }] })).toBe(false);
    expect(waiting({ runs: [{ ...first, status: "failed" }] })).toBe(false);
    expect(waiting({ thread: { ...project().thread, archivedAt: "now" } })).toBe(false);
    expect(waiting({ providerThreads: [{ ...loading, providerInstanceId: "another" }] })).toBe(
      false,
    );
    expect(
      waiting({
        providerThreads: [{ ...loading, nativeThreadRef: { driver: "pi", strength: "weak" } }],
      }),
    ).toBe(false);
    expect(
      awaitingFirstVoiceBinding(
        project({ providerThreads: [loading], runs: [first] }),
        binding,
        threadId,
        messageId,
      ),
    ).toBe(false);
  });

  it("speaks only the matched completed run, including Pi's unphased format", () => {
    const resolve = (state: OrchestrationV2ThreadProjection) =>
      replyToVoiceRequest(state, binding, threadId, messageId);
    expect(resolve(project({ runs: [] }))).toBeUndefined();
    expect(resolve(project({ runs: [{ ...run, status: "queued" }] }))).toBeUndefined();
    expect(
      resolve(
        project({
          turnItems: [
            answer,
            { ...answer, runId: "unrelated", text: "wrong" },
            { ...answer, phase: "commentary", text: "progress" },
          ],
        }),
      ),
    ).toBe("Orange telescope");
    expect(resolve(project({ turnItems: [{ ...answer, phase: "final_answer" }] }))).toBe(
      "Orange telescope",
    );
    expect(
      replyToVoiceRequest(project(), { ...binding, driver: "codex" }, threadId, messageId),
    ).toBeNull();
    expect(
      replyToVoiceRequest(
        project({ turnItems: [{ ...answer, phase: "final_answer" }] }),
        { ...binding, driver: "codex" },
        threadId,
        messageId,
      ),
    ).toBe("Orange telescope");
    for (const patch of [
      { status: "failed" },
      { providerThreadId: "elsewhere" },
      { providerInstanceId: "elsewhere" },
      { modelSelection: { ...modelSelection, model: "changed" } },
    ])
      expect(resolve(project({ runs: [{ ...run, ...patch }] }))).toBeNull();
    for (const patch of [
      { threadId: "elsewhere" },
      { status: "failed" },
      { streaming: true },
      { delivery: "async" },
      { phase: "commentary" },
      { text: "" },
    ])
      expect(resolve(project({ turnItems: [{ ...answer, ...patch }] }))).toBeNull();
  });

  it("keeps a call open on long Pi answers without splitting emoji or sending the full text", () => {
    const resolve = (text: string) =>
      replyToVoiceRequest(
        project({ turnItems: [{ ...answer, text }] }),
        binding,
        threadId,
        messageId,
      );
    const atLimit = "a".repeat(3960);
    expect(resolve(atLimit)).toBe(atLimit);
    const text =
      "a".repeat(2099) + "🔊" + "omitted code block".repeat(200) + "🎙" + "z".repeat(1599);
    const short = resolve(text);
    expect(short).toContain("full reply in the T3 thread");
    expect(short).toContain("a".repeat(2099));
    expect(short).toContain("z".repeat(1599));
    expect(short).not.toContain("omitted code block");
    expect(short?.length).toBeLessThanOrEqual(3960);
    expect(decodeURIComponent(encodeURIComponent(short!))).toBe(short);
  });

  it("owns one ordered WebRTC data channel and never relays unrelated events", () => {
    const events = {
      close: vi.fn(),
      send: vi.fn(),
      readyState: "open",
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onopen: null as (() => void) | null,
    };
    const send = vi.fn(async () => {}),
      fail = vi.fn(),
      suppressSpeaker = vi.fn();
    const peer = connectPiPeer(
      { environmentId: "mac", threadId, offerSdp: "", events, suppressSpeaker },
      send,
      fail,
    );
    events.onopen?.();
    events.onmessage?.({ data: JSON.stringify({ type: "unexpected", value: "private" }) });
    const message = { type: "turn.done", turn: { role: "user", transcript: "Question" } };
    events.onmessage?.({ data: JSON.stringify(message) });
    expect(send.mock.calls).toEqual([[{ type: "pi.ready" }], [{ type: "pi.data", message }]]);
    expect(peer.receive({ type: "pi.speaker", suppressed: true })).toBe(true);
    expect(suppressSpeaker).toHaveBeenCalledWith(true);
    const response = {
      type: "delegation.context.append",
      content: [{ type: "input_text", text: "Reply" }],
    };
    expect(peer.receive({ type: "pi.data", message: response })).toBe(true);
    expect(events.send).toHaveBeenCalledWith(JSON.stringify(response));
    expect(() => peer.receive({ type: "pi.data", message: { type: "other" } })).toThrow();
    expect(fail).not.toHaveBeenCalled();
    peer.close();
    expect(events.onmessage).toBeNull();
    expect(events.onopen).toBeNull();
    expect(suppressSpeaker).toHaveBeenLastCalledWith(false);
  });

  it("binds Antigravity threads (empty and active) and speaks unphased and long replies", () => {
    const agyModel = { instanceId: "antigravity", model: "gemini-4-neon" };
    const agyBinding = {
      driver: "antigravity",
      providerThreadId: "agy-thread",
      instanceId: agyModel.instanceId,
      model: agyModel.model,
    } as const;
    const emptyProjection = project({
      thread: {
        id: threadId,
        activeProviderThreadId: null,
        modelSelection: agyModel,
        deletedAt: null,
        archivedAt: null,
      },
      providerThreads: [],
    });
    expect(
      voiceBinding(emptyProjection, threadId, (id) =>
        id === "antigravity" ? "antigravity" : null,
      ),
    ).toEqual({
      driver: "antigravity",
      instanceId: "antigravity",
      providerThreadId: null,
      model: "gemini-4-neon",
    });

    const agyProvider = {
      id: agyBinding.providerThreadId,
      providerInstanceId: agyBinding.instanceId,
      appThreadId: threadId,
      providerSessionId: "agy-session",
      status: "idle",
      nativeThreadRef: { driver: "antigravity", strength: "strong" },
    };
    const agyRun = {
      id: "agy-run",
      threadId,
      userMessageId: messageId,
      providerThreadId: agyProvider.id,
      providerInstanceId: agyProvider.providerInstanceId,
      status: "completed",
      modelSelection: agyModel,
    };
    const agyAnswer = {
      type: "assistant_message",
      threadId,
      runId: agyRun.id,
      text: "Antigravity answer",
      status: "completed",
      streaming: false,
    };
    const activeProjection = project({
      thread: {
        id: threadId,
        activeProviderThreadId: agyProvider.id,
        modelSelection: agyModel,
        deletedAt: null,
        archivedAt: null,
      },
      providerThreads: [agyProvider],
      runs: [agyRun],
      turnItems: [agyAnswer],
    });
    expect(voiceBinding(activeProjection, threadId)).toEqual(agyBinding);
    expect(replyToVoiceRequest(activeProjection, agyBinding, threadId, messageId)).toBe(
      "Antigravity answer",
    );

    const longText = "a".repeat(2200) + "middle".repeat(400) + "z".repeat(1700);
    const short = replyToVoiceRequest(
      project({
        ...activeProjection,
        turnItems: [{ ...agyAnswer, text: longText }],
      }),
      agyBinding,
      threadId,
      messageId,
    );
    expect(short).toContain("full reply in the T3 thread");
    expect(short).not.toContain("Pi reply");
    expect(short?.length).toBeLessThanOrEqual(3960);
  });
});
