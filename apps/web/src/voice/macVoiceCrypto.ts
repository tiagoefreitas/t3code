import type { MacVoiceCrypto } from "@t3tools/client-runtime/voice-mode";

const utf8 = new TextEncoder();
const from64 = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
function to64(bytes: Uint8Array) {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

// Each call has a new non-exportable WebCrypto key. The only persisted key
// in the desktop app is the public verification key of the selected Mac.
export function makeDesktopVoiceCrypto(pin: string): MacVoiceCrypto {
  const active = new Map<string, { key: CryptoKey; sent: number; received: number }>();
  return {
    async beginMacVoice(challenge, key, proof) {
      if (active.has(challenge)) return null;
      const identity = await crypto.subtle.importKey("raw", from64(pin), "Ed25519", false, [
        "verify",
      ]);
      const peerBytes = from64(key);
      const prefix = utf8.encode("T3Voice/1/" + challenge + "/");
      const signed = new Uint8Array(prefix.length + peerBytes.length);
      signed.set(prefix);
      signed.set(peerBytes, prefix.length);
      if (!(await crypto.subtle.verify("Ed25519", identity, from64(proof), signed))) return null;
      const peer = await crypto.subtle.importKey("raw", peerBytes, "X25519", false, []);
      const pair = (await crypto.subtle.generateKey({ name: "X25519" }, false, [
        "deriveBits",
      ])) as CryptoKeyPair;
      const bits = await crypto.subtle.deriveBits(
        { name: "X25519", public: peer },
        pair.privateKey,
        256,
      );
      const secret = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
      new Uint8Array(bits).fill(0);
      const aes = await crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: utf8.encode(challenge),
          info: utf8.encode("T3 Code Voice v1"),
        },
        secret,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      const publicKey = to64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
      active.set(challenge, { key: aes, sent: 0, received: 0 });
      return publicKey;
    },
    async sealMacVoice(challenge, data) {
      const session = active.get(challenge);
      if (!session || data.length === 0 || data.length > 48_000) return null;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const body = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: utf8.encode("phone/" + session.sent) },
        session.key,
        Uint8Array.from(data),
      );
      const packet = new Uint8Array(iv.length + body.byteLength);
      packet.set(iv);
      packet.set(new Uint8Array(body), iv.length);
      session.sent++;
      return to64(packet);
    },
    async openMacVoice(challenge, packet) {
      const session = active.get(challenge);
      if (!session || packet.length > 131_100) return null;
      const message = from64(packet);
      if (message.length < 29 || message.length > 96_028) return null;
      const data = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: message.subarray(0, 12),
          additionalData: utf8.encode("mac/" + session.received),
        },
        session.key,
        message.subarray(12),
      );
      session.received++;
      return new TextDecoder("utf-8", { fatal: true }).decode(data);
    },
    endMacVoice(challenge) {
      active.delete(challenge);
    },
  };
}
