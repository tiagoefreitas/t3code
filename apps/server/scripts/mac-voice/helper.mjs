#!/opt/homebrew/bin/node
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { makeChannel } from "./channel.mjs";
import { makeCodex } from "./codex.mjs";

// A fixed command is started by T3 in a new terminal on this Mac for just one
// recording or call. No listener, saved session, workspace, or T3 database.
const pi = process.argv.length === 4 && process.argv[3] === "pi";
if (!process.stdin.isTTY || !process.stdout.isTTY || (!pi && process.argv.length !== 3))
  process.exit(2);
process.umask(0o077);
const file = NodeURL.fileURLToPath(new URL("./identity.pem", import.meta.url));
const stat = NodeFS.statSync(file);
if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) process.exit(3);
const channel = makeChannel(
  process.argv[2],
  NodeCrypto.createPrivateKey(NodeFS.readFileSync(file)),
);
const max = 24 * 1024 * 1024;
let stopped = false;
let provider;
let lastInput = Date.now();
let transfer;
let offset = 0;
let state = "handshake";
function send(event) {
  if (stopped) return;
  process.stdout.write(channel.seal(event) + "\n");
}
async function stop() {
  if (stopped) return;
  stopped = true;
  process.stdin.pause();
  clearInterval(watchdog);
  transfer?.fill(0);
  channel.destroy();
  await provider?.stop().catch(() => {});
  process.exit(0);
}
function fail(reason = "provider") {
  if (stopped) return;
  if (channel.established && process.stdout.writable) {
    try {
      send({ type: "error", reason });
    } catch {}
  }
  void stop();
}
process.stdout.on("error", () => void stop());
process.stdin.on("error", () => void stop());
process.stdin.on("end", () => void stop());
for (const name of ["SIGHUP", "SIGTERM", "SIGINT"]) process.once(name, () => void stop());
process.on("uncaughtException", () => fail());
process.on("unhandledRejection", () => fail());
const watchdog = setInterval(() => {
  if (Date.now() - lastInput > (channel.established ? 25_000 : 15_000)) void stop();
}, 1000);
function run(promise, kind) {
  void promise.catch((err) => fail(err?.message === "subscription" ? "subscription" : kind));
}
async function initialize() {
  const create = pi ? (await import("./pi.mjs")).makePi : makeCodex;
  if (stopped) return;
  provider = create(send, fail);
  await provider.initialize();
  if (stopped) return;
  state = "ready";
  send({ type: "ready" });
}
function receive(line) {
  if (stopped) return;
  if (!channel.established) {
    channel.accept(line);
    lastInput = Date.now();
    state = "initializing";
    run(initialize(), "provider");
    return;
  }
  const bytes = channel.open(line);
  lastInput = Date.now();
  if (bytes[0] === 1) {
    if (
      state !== "recording" ||
      !transfer ||
      bytes.length === 1 ||
      offset + bytes.length - 1 > transfer.length
    )
      throw Error("recording");
    bytes.copy(transfer, offset, 1);
    offset += bytes.length - 1;
    bytes.fill(0);
    return;
  }
  const row = JSON.parse(bytes.toString("utf8"));
  switch (row.type) {
    case "stop":
      void stop();
      return;
    case "ping":
      send({ type: "pong" });
      return;
    case "live":
      if (state !== "ready") throw Error("live");
      state = "live";
      run(provider.start(row.sdp), "realtime");
      return;
    case "pi.ready":
    case "pi.data":
      if (!pi || state !== "live") throw Error("channel");
      provider.receive(row);
      return;
    case "speak":
      if (state !== "live") throw Error("live");
      run(provider.speak(row.id, row.text), "speech");
      return;
    case "dictate":
      if (
        pi ||
        state !== "ready" ||
        !Number.isSafeInteger(row.bytes) ||
        row.bytes < 2 ||
        row.bytes % 2 ||
        row.bytes > max
      )
        throw Error("size");
      transfer = Buffer.alloc(row.bytes);
      state = "recording";
      return;
    case "finish":
      if (state !== "recording" || !transfer || offset !== transfer.length) throw Error("length");
      state = "processing";
      run(
        provider.transcribe(transfer).then((text) => {
          transfer.fill(0);
          transfer = undefined;
          state = "done";
          send({ type: "dictated", text });
        }),
        "dictation",
      );
      return;
    default:
      throw Error("operation");
  }
}
let input = "";
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  try {
    input += chunk;
    for (let i; (i = input.indexOf("\n")) !== -1;) {
      const line = input.slice(0, i).trim();
      input = input.slice(i + 1);
      if (line) receive(line);
    }
    if (input.length > 65_000) throw Error("limit");
  } catch {
    fail("transport");
  }
});
process.stdin.resume();
process.stdout.write("\r\n" + channel.greeting + "\n");
