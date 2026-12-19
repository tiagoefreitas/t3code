// oxlint-disable effecttsgo/global-timers -- The WebRTC peer and PTY share a lifecycle outside the Effect runtime.
import type { TerminalAttachStreamEvent } from "@t3tools/contracts";

type CryptoPacket = string | null | Promise<string | null>;

export interface MacVoiceCrypto {
  beginMacVoice(challenge: string, key: string, proof: string): CryptoPacket;
  sealMacVoice(challenge: string, data: Uint8Array): CryptoPacket;
  openMacVoice(challenge: string, packet: string): CryptoPacket;
  endMacVoice(challenge: string): void;
}

export interface MacVoiceTerminal {
  attach(onEvent: (event: TerminalAttachStreamEvent) => void, onEnd: () => void): () => void;
  write(pid: number, data: string): Promise<void>;
  close(): Promise<void>;
}

export type MacVoiceSend = (data: Uint8Array | Record<string, unknown>) => Promise<void>;
type VoicePacket = Record<string, unknown> & { type: string };

export function openVoiceChannel(options: {
  challenge: string;
  provider?: "codex" | "pi";
  native: MacVoiceCrypto;
  terminal: MacVoiceTerminal;
  canSend: () => boolean;
  onReady: (send: MacVoiceSend) => Promise<void>;
  onEvent: (packet: VoicePacket, send: MacVoiceSend) => void;
  onFailure: (reason: string) => void;
}) {
  const { challenge, terminal, native } = options;
  // Only a locally generated UUID ever becomes part of the fixed command.
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(challenge))
    throw new Error("Invalid voice challenge");
  const id = "voice-" + challenge;
  const encoder = new TextEncoder();
  let pid: number | null = null;
  let authenticated = false;
  let ready = false;
  let stopped = false;
  let partial = "";
  let writes = Promise.resolve();
  let reads = Promise.resolve();
  let detach: (() => void) | undefined;
  let lastResponse = performance.now();
  const startup = setTimeout(() => fail("startup"), 40_000);
  const heartbeat = setInterval(() => {
    if (!options.canSend()) return fail("cancelled");
    if (!authenticated) return;
    if (performance.now() - lastResponse > 24_000) return fail("disconnected");
    void send({ type: "ping" }).catch(() => fail("disconnected"));
  }, 6_000);

  async function seal(data: Uint8Array | Record<string, unknown>) {
    const bytes = data instanceof Uint8Array ? data : encoder.encode(JSON.stringify(data));
    const packet = await native.sealMacVoice(challenge, bytes);
    if (!packet) throw new Error("Invalid voice packet");
    return "T3V1D." + packet + "\n";
  }

  // Serializing also protects the authenticated sequence numbers when a
  // heartbeat, a handoff result and an audio upload race.
  function enqueue(makeData: () => string | Promise<string>) {
    writes = writes.then(async () => {
      if (stopped || !pid || !options.canSend()) throw new Error("Voice ended");
      const data = await makeData();
      if (stopped || !options.canSend()) throw new Error("Voice ended");
      return terminal.write(pid, data);
    });
    return writes;
  }
  const send: MacVoiceSend = (data) => enqueue(() => seal(data));

  function close() {
    if (stopped) return;
    stopped = true;
    clearTimeout(startup);
    clearInterval(heartbeat);
    detach?.();
    const processId = pid;
    const shutdown = async () => {
      try {
        await reads;
        await writes;
        if (ready && processId) {
          await terminal.write(processId, await seal({ type: "stop" }));
          // Let Codex stop WebRTC before the PTY disappears.
          await new Promise<void>((resolve) => setTimeout(resolve, 750));
        }
      } finally {
        native.endMacVoice(challenge);
        await terminal.close();
      }
    };
    void shutdown().catch(() => {});
  }

  function fail(reason: string) {
    if (stopped) return;
    close();
    options.onFailure(reason);
  }

  async function read(line: string) {
    if (stopped || !line) return;
    if (!authenticated) {
      // Ignore the shell's prompt and command echo. Never send audio or an
      // offer until the pinned Mac has authenticated this session.
      if (!line.startsWith("T3V1H.")) return;
      const hello = /^T3V1H\.([A-Za-z0-9+/]{43}=)\.([A-Za-z0-9+/]{86}==)$/.exec(line);
      const key = hello && pid && (await native.beginMacVoice(challenge, hello[1]!, hello[2]!));
      if (stopped) return;
      if (!key) return fail("identity");
      authenticated = true;
      lastResponse = performance.now();
      void enqueue(() => "T3V1K." + key + "\n").catch(() => fail("transport"));
      return;
    }
    const raw = line.startsWith("T3V1D.") && (await native.openMacVoice(challenge, line.slice(6)));
    if (stopped) return;
    if (!raw) return fail("identity");
    const packet = JSON.parse(raw) as VoicePacket;
    if (!packet || typeof packet.type !== "string") return fail("transport");
    lastResponse = performance.now();
    if (packet.type === "pong") return;
    if (packet.type === "error")
      return fail(typeof packet.reason === "string" ? packet.reason : "provider");
    if (!options.canSend()) return fail("cancelled");
    if (!ready && packet.type === "ready") {
      ready = true;
      clearTimeout(startup);
      void options.onReady(send).catch(() => fail(options.canSend() ? "transport" : "cancelled"));
      return;
    }
    if (!ready || packet.type === "ready") return fail("transport");
    options.onEvent(packet, send);
  }

  function consume(event: TerminalAttachStreamEvent) {
    if (stopped) return;
    if (!options.canSend()) return fail("cancelled");
    if (event.type === "snapshot") {
      const snap = event.snapshot;
      if (
        pid ||
        snap.status !== "running" ||
        !snap.pid ||
        snap.threadId !== id ||
        snap.terminalId !== id
      )
        return fail("terminal");
      pid = snap.pid;
      void enqueue(
        () =>
          'exec /opt/homebrew/bin/node "$HOME/.local/libexec/t3-code-voice/helper.mjs" ' +
          challenge +
          (options.provider === "pi" ? " pi" : "") +
          "\r",
      ).catch(() => fail("terminal"));
      return;
    }
    if (event.type === "activity") return;
    if (event.type !== "output" || event.threadId !== id || event.terminalId !== id)
      return fail("terminal");
    partial += event.data;
    let index: number;
    while ((index = partial.indexOf("\n")) !== -1 && !stopped) {
      if (index > 131_100) return fail("transport");
      const line = partial.slice(0, index).trim();
      partial = partial.slice(index + 1);
      reads = reads.then(() => read(line)).catch(() => fail("transport"));
    }
    if (partial.length > 131_100) fail("transport");
  }

  try {
    detach = terminal.attach(
      (event) => {
        try {
          consume(event);
        } catch {
          fail("transport");
        }
      },
      () => fail("disconnected"),
    );
    if (stopped) detach();
  } catch {
    fail("terminal");
  }
  return close;
}

export async function uploadDictation(send: MacVoiceSend, pcm: Uint8Array) {
  if (!pcm.length || pcm.length % 2 !== 0 || pcm.length > 24 * 1024 * 1024)
    throw new Error("Invalid recording size");
  await send({ type: "dictate", bytes: pcm.length });
  for (let offset = 0; offset < pcm.length; offset += 32_000) {
    const chunk = pcm.subarray(offset, offset + 32_000);
    const frame = new Uint8Array(1 + chunk.length);
    frame[0] = 1;
    frame.set(chunk, 1);
    await send(frame);
  }
  await send({ type: "finish" });
}
