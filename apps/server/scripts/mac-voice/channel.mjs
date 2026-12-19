import * as NodeCrypto from "node:crypto";

// Every terminal has a new ECDH key. Only the Mac's long-term signature key is persistent.
// Each AES-GCM tag covers both direction and sequence number, including heartbeat packets.
export function makeChannel(challenge, identity) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(challenge)) throw Error("challenge");
  const pair = NodeCrypto.generateKeyPairSync("x25519");
  const publicKey = Buffer.from(pair.publicKey.export({ format: "jwk" }).x, "base64url");
  const proof = NodeCrypto.sign(
    null,
    Buffer.concat([Buffer.from("T3Voice/1/" + challenge + "/"), publicKey]),
    identity,
  );
  let key;
  let received = 0;
  let sent = 0;
  return {
    greeting: "T3V1H." + publicKey.toString("base64") + "." + proof.toString("base64"),
    get established() {
      return key !== undefined;
    },
    accept(line) {
      if (key || !/^T3V1K\.[a-zA-Z0-9+/]{43}=$/.test(line)) throw Error("handshake");
      const x = Buffer.from(line.slice(6), "base64").toString("base64url");
      const peer = NodeCrypto.createPublicKey({
        format: "jwk",
        key: { kty: "OKP", crv: "X25519", x },
      });
      const shared = NodeCrypto.diffieHellman({ privateKey: pair.privateKey, publicKey: peer });
      key = Buffer.from(
        NodeCrypto.hkdfSync(
          "sha256",
          shared,
          Buffer.from(challenge),
          Buffer.from("T3 Code Voice v1"),
          32,
        ),
      );
      shared.fill(0);
    },
    seal(message) {
      const clear = Buffer.from(JSON.stringify(message));
      if (!key || clear.length > 96_000) throw Error("output");
      const iv = NodeCrypto.randomBytes(12);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from("mac/" + sent++));
      const data = Buffer.concat([iv, cipher.update(clear), cipher.final(), cipher.getAuthTag()]);
      return "T3V1D." + data.toString("base64");
    },
    open(line) {
      if (!key || !line.startsWith("T3V1D.") || line.length > 65_000) throw Error("frame");
      const data = Buffer.from(line.slice(6), "base64");
      if (data.length < 29 || data.length > 48_028) throw Error("length");
      const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(-16));
      decipher.setAAD(Buffer.from("phone/" + received));
      const clear = Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]);
      received++;
      return clear;
    },
    destroy() {
      key?.fill(0);
      key = undefined;
    },
  };
}
