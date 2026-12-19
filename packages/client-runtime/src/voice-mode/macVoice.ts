// oxlint-disable effecttsgo/global-timers -- The WebRTC call owns these timers and the PTY subscription.
import type { Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request, subscribe } from "../rpc/client.ts";
import type { EnvironmentThreadState } from "../state/threadState.ts";
import type { VoiceBinding, VoiceBindingDriver, VoiceModePlatform } from "./controller.ts";
import { voiceBinding } from "./session.ts";
import { openVoiceChannel, type MacVoiceCrypto, type MacVoiceTerminal } from "./macVoiceChannel.ts";
import { connectPiPeer } from "./piPeer.ts";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadProjection,
  ProviderVoiceSessionEvent,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

type Registry = Context.Service.Shape<typeof EnvironmentRegistry>;

interface MacVoicePlatform {
  readonly creationSource: "mobile" | "web";
  readonly appAtomRegistry: AtomRegistry.AtomRegistry;
  readonly threadState: (ref: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
  }) => Atom.Atom<EnvironmentThreadState>;
  readonly getRegistry: (signal: AbortSignal) => Promise<Registry>;
  readonly failureMessage: (reason: string, driver: VoiceBinding["driver"]) => string;
  readonly native: MacVoiceCrypto | null;
  readonly uuid: () => string;
  readonly enabled: (id: EnvironmentId, binding: VoiceBinding) => boolean;
  readonly audioHost: (threadEnvironment: EnvironmentId) => EnvironmentId | null;
  readonly resolveDriver?: (id: EnvironmentId, instanceId: string) => VoiceBindingDriver | null;
}

// A paired thread server never supplies a shell address. The two pins are
// selected when the app is built, independently of server-provided labels.
export function voiceAudioHost(
  thread: EnvironmentId,
  mac: string | null | undefined,
  remote?: string | null,
): EnvironmentId | null {
  if (!mac || !thread || mac === remote) return null;
  if (thread === mac) return thread;
  return thread === remote ? EnvironmentId.make(mac) : null;
}

export function sameVoiceBinding(binding: VoiceBinding, actual: VoiceBinding | null) {
  return (
    actual !== null &&
    actual.instanceId === binding.instanceId &&
    actual.driver === binding.driver &&
    (binding.providerThreadId === null || actual.providerThreadId === binding.providerThreadId) &&
    actual.model === binding.model
  );
}

export function replyToVoiceRequest(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  binding: VoiceBinding,
  threadId: ThreadId,
  messageId: MessageId,
): string | null | undefined {
  const run = projection.runs.find(
    (item) => item.userMessageId === messageId && item.threadId === threadId,
  );
  if (!run) return undefined;
  if (run.status !== "completed")
    return ["interrupted", "failed", "cancelled", "rolled_back"].includes(run.status)
      ? null
      : undefined;
  if (
    (binding.providerThreadId !== null && run.providerThreadId !== binding.providerThreadId) ||
    run.providerInstanceId !== binding.instanceId ||
    run.modelSelection.model !== binding.model
  )
    return null;
  // Pi, Antigravity, and Claude emit unphased assistant messages. Never use commentary,
  // intermediate tool output or replies to other queued requests as speech.
  const allowsUnphased = binding.driver !== "codex";
  const answer = projection.turnItems.findLast(
    (item) =>
      item.runId === run.id &&
      item.threadId === threadId &&
      item.type === "assistant_message" &&
      (item.phase === "final_answer" || (allowsUnphased && item.phase == null)) &&
      item.status === "completed" &&
      !item.streaming &&
      item.delivery !== "async",
  );
  const text = answer?.type === "assistant_message" ? answer.text.trim() : "";
  if (!text) return null;
  if (text.length <= 3960) return text;
  if (!allowsUnphased) return null;
  // A large code block should not end a Pi or Antigravity call. Keep the start and conclusion
  // within the existing voice budget. Leave the complete answer in the thread.
  const first = text.slice(0, 2100).replace(/[\uD800-\uDBFF]$/, "");
  const last = text.slice(-1600).replace(/^[\uDC00-\uDFFF]/, "");
  const label =
    binding.driver === "pi"
      ? "[Excerpts from a long Pi reply. Briefly summarize them and mention the full reply in the T3 thread.]"
      : "[Excerpts from a long reply. Briefly summarize them and mention the full reply in the T3 thread.]";
  return [label, first.trimEnd(), "[Middle omitted]", last.trimStart()].join("\n");
}

export function macVoiceTerminal(
  registry: Registry,
  id: EnvironmentId,
  challenge: string,
): MacVoiceTerminal {
  const key = { threadId: "voice-" + challenge, terminalId: "voice-" + challenge };
  return {
    attach(onEvent, onEnd) {
      const fiber = Effect.runFork(
        registry
          .runStream(
            id,
            subscribe(WS_METHODS.terminalAttach, {
              ...key,
              cwd: "/private/tmp",
              rows: 20,
              cols: 120,
              maxHistoryBytes: 0,
            }),
          )
          .pipe(
            Stream.runForEach((event) => Effect.sync(() => onEvent(event))),
            Effect.matchCause({ onSuccess: onEnd, onFailure: onEnd }),
          ),
      );
      return () => fiber.interruptUnsafe();
    },
    async write(expectedPid, data) {
      await Effect.runPromise(
        registry
          .run(id, request(WS_METHODS.terminalWrite, { ...key, expectedPid, data }))
          .pipe(Effect.timeout("12 seconds")),
      );
    },
    async close() {
      await Effect.runPromise(
        registry
          .run(id, request(WS_METHODS.terminalClose, { ...key, deleteHistory: true }))
          .pipe(Effect.timeout("10 seconds")),
      );
    },
  };
}

interface BindingRef {
  current: VoiceBinding;
}

// The server publishes the new provider slot before the first turn has a
// native reference. Only wait for the slot belonging to this spoken request.
// A change of thread, instance, model or an invalid reference still ends it.
export function awaitingFirstVoiceBinding(
  projection: OrchestrationV2ThreadProjection,
  binding: VoiceBinding,
  threadId: ThreadId,
  messageId: MessageId,
): boolean {
  const { thread } = projection;
  if (
    binding.providerThreadId !== null ||
    thread.id !== threadId ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.modelSelection.instanceId !== binding.instanceId ||
    thread.modelSelection.model !== binding.model
  )
    return false;
  const slot = projection.providerThreads.find((item) => item.id === thread.activeProviderThreadId);
  if (
    !slot ||
    slot.appThreadId !== threadId ||
    slot.providerInstanceId !== binding.instanceId ||
    slot.nativeThreadRef != null ||
    !["not_loaded", "active", "idle"].includes(slot.status)
  )
    return false;
  const run = projection.runs.find(
    (item) => item.threadId === threadId && item.userMessageId === messageId,
  );
  return (
    !run ||
    (run.providerThreadId === slot.id &&
      run.providerInstanceId === binding.instanceId &&
      run.modelSelection.model === binding.model &&
      ["preparing", "queued", "starting", "running", "waiting"].includes(run.status))
  );
}

// Observe the same subscription as the open thread. A queued handoff may finish
// after unrelated turns, so never use the thread's latest message as the answer.
function waitForReply(
  platform: Pick<MacVoicePlatform, "appAtomRegistry" | "threadState" | "resolveDriver">,
  bindingRef: BindingRef,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  signal: AbortSignal,
) {
  const { appAtomRegistry } = platform;
  const resolveDriver = platform.resolveDriver
    ? (instanceId: string) => platform.resolveDriver!(environmentId, instanceId)
    : undefined;
  return new Promise<string | null>((resolve) => {
    let unsubscribe: (() => void) | undefined;
    const cancel = () => finish(null);
    const timeout = setTimeout(cancel, 30 * 60_000);
    function finish(answer: string | null) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      unsubscribe?.();
      resolve(answer);
    }
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    const atom = platform.threadState({ environmentId, threadId });
    const update = (projection: OrchestrationV2ThreadProjection) => {
      const actual = voiceBinding(projection, threadId, resolveDriver);
      if (!actual && awaitingFirstVoiceBinding(projection, bindingRef.current, threadId, messageId))
        return;
      if (!sameVoiceBinding(bindingRef.current, actual)) return cancel();
      // Once the first spoken turn binds a provider thread, lock subsequent checks to it.
      if (bindingRef.current.providerThreadId === null && actual?.providerThreadId) {
        bindingRef.current = actual;
      }
      const reply = replyToVoiceRequest(projection, bindingRef.current, threadId, messageId);
      if (reply !== undefined) finish(reply);
    };
    unsubscribe = appAtomRegistry.subscribe(atom, (state) => {
      if (Option.isSome(state.data)) update(state.data.value);
    });
    const initial = appAtomRegistry.get(atom);
    if (Option.isSome(initial.data)) update(initial.data.value);
  });
}

export async function handoffVoiceRequest(
  platform: Pick<
    MacVoicePlatform,
    "creationSource" | "appAtomRegistry" | "threadState" | "uuid" | "resolveDriver" | "enabled"
  >,
  bindingRef: BindingRef,
  registry: Registry,
  id: EnvironmentId,
  threadId: ThreadId,
  text: string,
  signal: AbortSignal,
) {
  const projection = await Effect.runPromise(
    registry.run(
      id,
      request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
        threadId,
        fields: ["providerThreads", "runs"],
      }),
    ),
    { signal },
  );
  const resolveDriver = platform.resolveDriver
    ? (instanceId: string) => platform.resolveDriver!(id, instanceId)
    : undefined;
  const actual = voiceBinding(projection, threadId, resolveDriver);
  if (
    signal.aborted ||
    !platform.enabled(id, bindingRef.current) ||
    !sameVoiceBinding(bindingRef.current, actual)
  )
    return null;
  if (bindingRef.current.providerThreadId === null && actual?.providerThreadId) {
    bindingRef.current = actual;
  }
  const busy = projection.runs.some((run) =>
    ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
  );
  const messageId = MessageId.make(platform.uuid());
  await Effect.runPromise(
    registry.run(
      id,
      request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
        type: "message.dispatch",
        commandId: CommandId.make(platform.uuid()),
        createdBy: "user",
        creationSource: platform.creationSource,
        threadId,
        messageId,
        text,
        attachments: [],
        dispatchMode: busy ? { type: "queue_after_active" } : { type: "start_immediately" },
      }),
    ),
    { signal },
  );
  return waitForReply(platform, bindingRef, id, threadId, messageId, signal);
}

const decodeEvent = Schema.decodeUnknownSync(ProviderVoiceSessionEvent);

export function makeMacVoiceOpener(platform: MacVoicePlatform): VoiceModePlatform["openSession"] {
  return (input, handlers) => {
    const { binding } = input;
    if (!binding) throw new Error("Missing voice session binding");
    const bindingRef: BindingRef = { current: binding };
    let peer: ReturnType<typeof connectPiPeer> | undefined;
    const id = EnvironmentId.make(input.environmentId);
    const threadId = ThreadId.make(input.threadId);
    const controller = new AbortController();
    const { signal } = controller;
    const seen = new Set<string>();
    let close: (() => void) | undefined;
    const stop = () => {
      controller.abort();
      peer?.close();
      close?.();
    };
    const fail = (reason: string) => {
      if (signal.aborted) return;
      stop();
      handlers.onError(platform.failureMessage(reason, bindingRef.current.driver));
    };
    void platform
      .getRegistry(signal)
      .then((registry) => {
        if (signal.aborted) return;
        const host = platform.audioHost(id);
        if (!platform.native || !host || !platform.enabled(id, bindingRef.current))
          return fail("terminal");
        const challenge = platform.uuid();
        close = openVoiceChannel({
          challenge,
          native: platform.native,
          provider: bindingRef.current.driver === "pi" ? "pi" : "codex",
          terminal: macVoiceTerminal(registry, host, challenge),
          canSend: () =>
            !signal.aborted &&
            platform.audioHost(id) === host &&
            platform.enabled(id, bindingRef.current),
          async onReady(send) {
            if (bindingRef.current.driver === "pi") peer = connectPiPeer(input, send, fail);
            await send({ type: "live", sdp: input.offerSdp });
          },
          onEvent(packet, send) {
            if (peer?.receive(packet)) return;
            if (packet.type !== "handoff") {
              handlers.onEvent(decodeEvent(packet));
              return;
            }
            const { id: turnId, text } = packet;
            if (
              typeof turnId !== "string" ||
              !turnId ||
              typeof text !== "string" ||
              !text.trim() ||
              text.length > 12_000
            )
              return fail("handoff");
            if (seen.has(turnId)) return;
            if (seen.size >= 300) return fail("limit");
            seen.add(turnId);
            void handoffVoiceRequest(platform, bindingRef, registry, id, threadId, text, signal)
              .then(async (answer) => {
                if (signal.aborted) return;
                if (!answer) return fail("handoff");
                await send({ type: "speak", id: turnId, text: answer });
              })
              .catch(() => fail("handoff"));
          },
          onFailure: fail,
        });
      })
      .catch(() => fail("terminal"));
    return stop;
  };
}
