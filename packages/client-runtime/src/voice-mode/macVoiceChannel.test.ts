import type { TerminalAttachStreamEvent } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { openVoiceChannel, uploadDictation } from "./macVoiceChannel.ts";

const challenge = "85cae046-24c8-43b6-9dda-b71a14191234";
const terminalId = "voice-" + challenge;
const ids = { threadId: terminalId, terminalId };
const greeting = "T3V1H." + "a".repeat(43) + "=." + "b".repeat(86) + "==\r\n";
const snapshot = {
  type: "snapshot",
  snapshot: {
    ...ids,
    status: "running",
    pid: 52,
    cwd: "/private/tmp",
    worktreePath: null,
    history: "",
    exitCode: null,
    exitSignal: null,
    label: "",
    updatedAt: "",
  },
} as const satisfies TerminalAttachStreamEvent;

function fixture(verified = true) {
  vi.useFakeTimers();
  let deliver!: (event: TerminalAttachStreamEvent) => void;
  let allowed = true;
  const writes: string[] = [];
  const failures: string[] = [];
  const closed = vi.fn(async () => {});
  const received: string[] = [];
  const seal = vi.fn(() => "sealed");
  const end = vi.fn();
  const close = openVoiceChannel({
    challenge,
    native: {
      beginMacVoice: () => (verified ? "public" : null),
      sealMacVoice: seal,
      openMacVoice: (_challenge, packet) => {
        if (packet === "ready") return '{"type":"ready"}';
        if (packet === "answer") return '{"type":"answer"}';
        return null;
      },
      endMacVoice: end,
    },
    terminal: {
      attach(callback) {
        deliver = callback;
        return () => {};
      },
      async write(pid, text) {
        expect(pid).toBe(52);
        writes.push(text);
      },
      close: closed,
    },
    canSend: () => allowed,
    onFailure: (reason) => failures.push(reason),
    onReady: (send) => send({ type: "live", sdp: "sensitive offer" }),
    onEvent: (packet) => received.push(packet.type),
  });
  const output = (data: string) => deliver({ type: "output", ...ids, data });
  return {
    deliver,
    output,
    writes,
    failures,
    received,
    seal,
    closed,
    end,
    close,
    revoke: () => {
      allowed = false;
    },
  };
}

afterEach(() => vi.useRealTimers());

it("accepts fragmented PTY frames, sending only sealed data after authenticating the Mac", async () => {
  const ch = fixture();
  ch.deliver(snapshot);
  ch.output("shell prompt\r\n" + greeting.slice(0, 20));
  await vi.advanceTimersByTimeAsync(0);
  expect(ch.writes).toHaveLength(1);
  expect(ch.seal).not.toHaveBeenCalled();
  ch.output(greeting.slice(20) + "T3V1D.ready\nT3V1D.ans");
  ch.output("wer\r\n");
  await vi.advanceTimersByTimeAsync(0);
  expect(ch.writes.slice(1)).toEqual(["T3V1K.public\n", "T3V1D.sealed\n"]);
  expect(ch.received).toEqual(["answer"]);
  ch.close();
  ch.close();
  await vi.runAllTimersAsync();
  expect(ch.end).toHaveBeenCalledExactlyOnceWith(challenge);
  expect(ch.closed).toHaveBeenCalledOnce();
});

it("never shares a recording with an unverified terminal or a replacement process", async () => {
  const rejected = fixture(false);
  rejected.deliver(snapshot);
  await vi.advanceTimersByTimeAsync(0);
  rejected.output(greeting + "T3V1D.ready\n");
  const restarted = fixture();
  restarted.deliver(snapshot);
  await vi.advanceTimersByTimeAsync(0);
  restarted.deliver({ ...snapshot, snapshot: { ...snapshot.snapshot, pid: 91 } });
  restarted.output(greeting + "T3V1D.ready\n");
  await vi.runAllTimersAsync();
  expect(rejected.failures).toEqual(["identity"]);
  expect(restarted.failures).toEqual(["terminal"]);
  for (const ch of [rejected, restarted]) {
    expect(ch.writes).toHaveLength(1);
    expect(ch.seal).not.toHaveBeenCalled();
    expect(ch.closed).toHaveBeenCalledOnce();
  }
});

it("checks consent again before a queued write and stops after loss of its peer", async () => {
  const ch = fixture();
  ch.deliver(snapshot);
  ch.output(greeting);
  await vi.advanceTimersByTimeAsync(0);
  ch.output("T3V1D.ready\n");
  ch.revoke();
  await vi.runAllTimersAsync();
  expect(ch.seal).not.toHaveBeenCalled();
  expect(ch.failures).toEqual(["cancelled"]);
  const lost = fixture();
  lost.deliver(snapshot);
  lost.output(greeting + "T3V1D.ready\n");
  await vi.advanceTimersByTimeAsync(31_000);
  expect(lost.failures).toEqual(["disconnected"]);
  expect(lost.closed).toHaveBeenCalledOnce();
});

it("never marks an interrupted audio upload complete", async () => {
  const sent: (string | number)[] = [];
  await expect(
    uploadDictation(async (data) => {
      sent.push(data instanceof Uint8Array ? data.length : String(data.type));
      if (sent.length === 3) throw new Error("cancelled");
    }, new Uint8Array(64_004)),
  ).rejects.toThrow("cancelled");
  expect(sent).toEqual(["dictate", 32_001, 32_001]);
});
