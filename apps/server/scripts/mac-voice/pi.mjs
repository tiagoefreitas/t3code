import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  RealtimeConversation,
  getVoiceConfigPath,
  readVoiceConfig,
  resolveCodexVoiceAuth,
  toOpenAIProviderConfig,
  piRuntimeDirectory,
} from "./pi-engine.mjs";

// Only Pi's own SDK resolves the subscription. Never read a project model override,
// run a project extension, choose a text model, or forward login data to a client.
async function subscription() {
  const agent = NodePath.join(NodeOS.homedir(), ".local/share/t3-pi/agent");
  const sdk = NodePath.join(piRuntimeDirectory, "@earendil-works/pi-coding-agent/dist/core");
  const [{ ModelRuntime }, { ModelRegistry }] = await Promise.all(
    ["model-runtime.js", "model-registry.js"].map(
      (file) => import(NodeURL.pathToFileURL(NodePath.join(sdk, file)).href),
    ),
  );
  const runtime = await ModelRuntime.create({
    authPath: NodePath.join(agent, "auth.json"),
    modelsPath: null,
    modelsStorePath: NodePath.join(agent, "models-store.json"),
    allowModelNetwork: false,
  });
  const sessionId = NodeCrypto.randomUUID();
  const auth = await resolveCodexVoiceAuth({
    modelRegistry: new ModelRegistry(runtime),
    sessionManager: { getSessionId: () => sessionId },
  });
  if (!auth.officialCodex || new URL(auth.baseUrl).origin !== "https://chatgpt.com")
    throw Error("subscription");
  const config = toOpenAIProviderConfig(readVoiceConfig(getVoiceConfigPath(agent), true));
  // T3's subscription selection must never silently become a metered API call.
  config.voice.model = "codex-live-1.1";
  return { auth, config };
}

const prompt = [
  "You are the live voice interface to the Pi agent in the user's current T3 Code thread.",
  "Reply in the user's current language. Use European Portuguese from Portugal for Portuguese, and English for English.",
  "Delegate every question and work request to the client (Pi), including simple questions. Use the user's words and language. Never answer a question yourself before Pi returns its result.",
  "Pi has the thread's context, selected model and tools. You cannot see these directly. Never invent results or progress.",
  "Keep acknowledgements short. When Pi replies, speak the result concisely. Handle greetings and voice controls directly.",
].join(" ");

const accepted = new Set([
  "turn.created",
  "turn.done",
  "input_transcript.added",
  "output_transcript.added",
  "delegation.created",
  "delegation.context.appended",
  "session.context.appended",
  "error",
]);

// Pi Live Voice normally uses the Mac sound device or a LAN browser. Here its
// peer owns neither. The T3 client owns the WebRTC media and ordered data channel.
export function makePi(send, fail) {
  let access;
  let call;
  let handle;
  let open = false;
  let closed = false;
  const seen = new Set();
  const pending = new Set();
  const fault = (reason) => {
    if (!closed) fail(reason);
  };
  return {
    async initialize() {
      try {
        access = await subscription();
      } catch {
        throw Error("subscription");
      }
    },
    async start(sdp) {
      if (
        !access ||
        call ||
        closed ||
        typeof sdp !== "string" ||
        !sdp.startsWith("v=0") ||
        sdp.length > 40_000
      )
        throw Error("offer");
      const peer = {
        kind: "webrtc",
        onEvent(listener) {
          handle = listener;
          return () => {
            handle = undefined;
          };
        },
        onExit() {
          return () => {};
        },
        start: async () => sdp,
        applyAnswer: (answer) => send({ type: "answer", sdp: answer }),
        sendData(message) {
          if (
            !open ||
            closed ||
            !["delegation.context.append", "session.context.append"].includes(message?.type)
          )
            throw Error("channel");
          send({ type: "pi.data", message });
        },
        setSpeakerSuppressed: (suppressed) => send({ type: "pi.speaker", suppressed }),
        setInputMuted() {}, // The T3 client controls its local microphone track.
        async close() {
          handle = undefined;
        },
      };
      call = new RealtimeConversation(
        {
          onError: () => fault("realtime"),
          onDrop: () => fault("disconnected"),
          onDelegationError: () => fault("handoff"),
          onEndCall: () => send({ type: "closed" }),
          onUserTranscript: (text) => send({ type: "transcript.done", role: "user", text }),
          onTranscriptTail() {},
          onStatus() {},
          // Pi's optional second LLM preparation pass would change model and
          // privacy boundaries. Route the accepted delegation as a regular T3 turn.
          rewriteDelegation: async ({ input }) => ({ input, endCall: false }),
          onTurn({ delegationId: id, input }) {
            if (!id || seen.has(id) || closed) return;
            if (!input?.trim() || input.length > 12_000 || seen.size >= 300) return fault("limit");
            seen.add(id);
            pending.add(id);
            send({ type: "handoff", id, text: input });
          },
        },
        peer,
        "codex",
      );
      const { auth, config } = access;
      access = undefined;
      await call.start(auth, config, prompt);
      if (closed) return;
      call.markEstablished();
      send({ type: "started" });
    },
    receive(row) {
      if (!call || closed || !handle) throw Error("channel");
      if (row.type === "pi.ready" && !open) {
        open = true;
        handle({ type: "state", state: "ready" });
        return;
      }
      const message = row.message;
      if (!open || row.type !== "pi.data" || !accepted.has(message?.type)) throw Error("event");
      if (message.type === "turn.done" && message.turn?.role === "assistant") {
        const text = message.turn.transcript;
        if (typeof text === "string" && text.trim())
          send({ type: "transcript.done", role: "assistant", text });
      }
      handle({ type: "data", message });
    },
    async speak(id, text) {
      if (
        closed ||
        !open ||
        !pending.delete(id) ||
        typeof text !== "string" ||
        !text.trim() ||
        text.length > 3960
      )
        throw Error("reply");
      // T3 may queue turns. Bind the exact completed T3 run to its own
      // delegation here, without replacing an earlier turn awaiting a result.
      call.agentTurn.activateDelegation(id);
      call.agentTurn.agentStarted();
      call.agentTurn.agentResult(text, "stop");
      call.agentTurn.settleAgentTurn();
    },
    async stop() {
      if (closed) return;
      closed = true;
      access = undefined;
      pending.clear();
      await call?.close();
    },
  };
}
