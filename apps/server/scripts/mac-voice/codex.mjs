import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import {
  codexAllowsSubscriptionVoice,
  readRealtimeDelegationFromItem,
  readRealtimeDelegationInput,
  transcribe,
} from "./subscription.mjs";

// A call opens only an ephemeral, tool-free Codex audio session. The iPhone submits
// delegated work with its existing T3 connection, so agent permissions and history
// always belong to the selected T3 thread.
export function makeCodex(send, fail) {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "T3Voice-"));
  const child = NodeChildProcess.spawn(
    "/opt/homebrew/bin/codex",
    [
      "app-server",
      "--listen",
      "stdio://",
      "-c",
      "mcp_servers={}",
      "-c",
      "analytics.enabled=false",
      "-c",
      "features.shell_tool=false",
      "-c",
      "features.apps=false",
      "-c",
      'web_search="disabled"',
    ],
    {
      cwd,
      env: {
        HOME: process.env.HOME,
        USER: process.env.USER,
        LOGNAME: process.env.USER,
        LANG: "en_US.UTF-8",
        PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        SHELL: "/bin/zsh",
        TMPDIR: NodeOS.tmpdir(),
      },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const pending = new Map();
  const delegated = new Set();
  const completed = new Set();
  const answered = new Set();
  const controller = new AbortController();
  let nextId = 0;
  let threadId;
  let closing = false;
  let ready = false;
  const write = (value) => {
    if (!child.stdin.writable) throw Error("closed");
    child.stdin.write(JSON.stringify(value) + "\n");
  };
  const request = (method, params, timeout = 20_000) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error("timeout"));
      }, timeout);
      pending.set(id, (reply) => {
        clearTimeout(timer);
        if (reply.error) reject(Error("provider"));
        else resolve(reply.result);
      });
      write({ id, method, params });
    });
  const answer = (text) => request("thread/realtime/appendSpeech", { threadId, text }, 12_000);
  function handoff(id, text) {
    if (!text || typeof id !== "string" || !id || delegated.has(id) || closing) return;
    if (text.length > 12_000 || delegated.size >= 300) return fail("limit");
    delegated.add(id);
    // Native realtime can start a backing model turn even with clientManagedHandoffs.
    // That session has no environments or tools and never owns the working thread.
    if (!completed.has(id))
      void request("turn/interrupt", { threadId, turnId: id }, 5000).catch(() => {});
    send({ type: "handoff", id, text });
  }
  function notification(method, p) {
    if (closing || !threadId || p?.threadId !== threadId) return;
    switch (method) {
      case "thread/realtime/started":
        return send({ type: "started" });
      case "thread/realtime/sdp":
        return send({ type: "answer", sdp: p.sdp });
      case "thread/realtime/transcript/delta":
        return send({
          type: "transcript.delta",
          role: p.role === "user" ? "user" : "assistant",
          delta: p.delta,
        });
      case "thread/realtime/transcript/done":
        return send({
          type: "transcript.done",
          role: p.role === "user" ? "user" : "assistant",
          text: p.text,
        });
      case "thread/realtime/error":
        return fail("realtime");
      case "thread/realtime/closed":
        return send({ type: "closed" });
      case "item/started":
      case "item/completed":
        return handoff(p.turnId, readRealtimeDelegationFromItem(p.item));
      case "thread/realtime/item/completed":
      case "thread/realtime/item/added":
        if (p.item?.type === "turnInputAccepted" && typeof p.item.input === "string")
          handoff(p.item.turnId, readRealtimeDelegationInput(p.item.input));
        return;
      case "turn/completed":
        if (p.turn?.id) completed.add(p.turn.id);
        return;
    }
  }
  const lines = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    try {
      const row = JSON.parse(line);
      if ("id" in row && !row.method) {
        const waiter = pending.get(row.id);
        pending.delete(row.id);
        waiter?.(row);
      } else if ("id" in row) {
        // The helper has no authority to handle approval requests or execute tools.
        write({ id: row.id, error: { code: -32601, message: "No tools in an audio session" } });
      } else notification(row.method, row.params);
    } catch {
      if (!closing) fail("provider");
    }
  });
  const lost = () => {
    if (!closing) fail("provider");
  };
  child.once("error", lost);
  child.stdin.on("error", lost);
  child.once("exit", () => {
    for (const waiter of pending.values()) waiter({ error: true });
    pending.clear();
    lost();
  });
  async function initialize() {
    await request("initialize", {
      clientInfo: { name: "t3_code_voice", title: "T3 Code Voice", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    write({ method: "initialized" });
    const info = await request("account/read", { refreshToken: false });
    const { config } = await request("config/read", { includeLayers: false });
    if (!codexAllowsSubscriptionVoice(info, config)) throw Error("subscription");
    ready = true;
  }
  return {
    initialize,
    async start(offerSdp) {
      if (
        !ready ||
        threadId ||
        typeof offerSdp !== "string" ||
        !offerSdp.startsWith("v=0") ||
        offerSdp.length > 40_000
      )
        throw Error("offer");
      const session = await request("thread/start", {
        ephemeral: true,
        cwd,
        approvalPolicy: "untrusted",
        sandbox: "read-only",
        environments: [],
        config: {
          mcp_servers: {},
          web_search: "disabled",
          features: { shell_tool: false, apps: false },
        },
        baseInstructions:
          "You are the audio interface for T3 Code. A separate T3 session handles delegated requests. Do not execute tasks, run commands, access files, or use tools yourself.",
      });
      if (session.modelProvider !== "openai" || !session.thread?.id) throw Error("subscription");
      threadId = session.thread.id;
      if (closing) return;
      await request("thread/realtime/start", {
        threadId,
        version: "v3",
        outputModality: "audio",
        transport: { type: "webrtc", sdp: offerSdp },
        clientManagedHandoffs: true,
        includeStartupContext: false,
        prompt:
          "You are the voice interface for an existing T3 Code conversation. Answer in the language the user speaks. Use European Portuguese from Portugal for Portuguese, and English for English. For any request about the user's conversation, project, files, tools, or carrying out work, delegate the user's request to Codex. The linked T3 thread handles it. Do not invent progress or claim you performed work. Give concise spoken answers.",
      });
    },
    speak(id, text) {
      if (
        !threadId ||
        !delegated.has(id) ||
        answered.has(id) ||
        typeof text !== "string" ||
        !text.trim() ||
        text.length > 3960
      )
        throw Error("reply");
      answered.add(id);
      return answer(text);
    },
    async transcribe(pcm) {
      if (!ready || threadId) throw Error("order");
      return transcribe(request, pcm, controller.signal);
    },
    async stop() {
      if (closing) return;
      closing = true;
      controller.abort();
      if (threadId && child.stdin.writable)
        await request("thread/realtime/stop", { threadId }, 2000).catch(() => {});
      child.stdin.end();
      const wait = (ms) =>
        new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode) return resolve();
          const timer = setTimeout(resolve, ms);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      await wait(1250);
      if (child.exitCode === null && !child.signalCode) {
        child.kill("SIGTERM");
        await wait(1500);
      }
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
      lines.close();
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    },
  };
}
