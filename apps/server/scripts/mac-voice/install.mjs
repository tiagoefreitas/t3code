#!/opt/homebrew/bin/node
// Installs the local companion used by privately signed builds. No daemon or network listener.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { buildPiEngine } from "./install-pi.mjs";

if (NodeOS.type() !== "Darwin" || process.getuid() === 0)
  throw new Error("Run this installer as the Mac user who runs T3 Code.");
process.umask(0o077);
const node = "/opt/homebrew/bin/node";
const esbuild = NodePath.resolve(
  import.meta.dirname,
  "../../../../node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/bin/esbuild",
);
for (const tool of [node, "/opt/homebrew/bin/codex", esbuild])
  NodeFS.accessSync(tool, NodeFS.constants.X_OK);

const home = NodePath.join(NodeOS.homedir(), ".local/libexec/t3-code-voice");
NodeFS.mkdirSync(home, { recursive: true, mode: 0o700 });
const dir = NodeFS.lstatSync(home);
if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0)
  throw new Error("The voice helper directory must be private and owned by this user.");

const stage = NodeFS.mkdtempSync(NodePath.join(home, ".build-"));
try {
  const bundle = NodePath.join(stage, "subscription.mjs");
  NodeChildProcess.execFileSync(
    esbuild,
    [
      "scripts/mac-voice/subscription.mjs",
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node24",
      "--tree-shaking=true",
      "--minify",
      "--outfile=" + bundle,
      '--banner:js=import {createRequire as t3CreateRequire} from "node:module";const require=t3CreateRequire(import.meta.url);',
    ],
    { cwd: NodePath.resolve(import.meta.dirname, "../..") },
  );
  const provider = await import(NodeURL.pathToFileURL(bundle).href);
  for (const fn of [
    "codexAllowsSubscriptionVoice",
    "readRealtimeDelegationFromItem",
    "readRealtimeDelegationInput",
    "transcribe",
  ])
    if (typeof provider[fn] !== "function") throw new Error("Incomplete Codex voice bundle.");
  const files = ["subscription.mjs", "channel.mjs", "codex.mjs"];
  if (process.argv.includes("--with-pi")) {
    await buildPiEngine(esbuild, stage);
    files.push("pi-engine.mjs", "pi.mjs");
  }
  files.push("helper.mjs");
  for (const file of files) {
    const path = NodePath.join(stage, file);
    if (path !== bundle && file !== "pi-engine.mjs")
      NodeFS.copyFileSync(NodePath.join(import.meta.dirname, file), path);
    NodeFS.chmodSync(path, 0o600);
    NodeChildProcess.execFileSync(node, ["--check", path]);
  }

  // An upgrade must never replace a key already pinned by an installed phone.
  const keyFile = NodePath.join(home, "identity.pem");
  const pinFile = NodePath.join(home, "identity.pub");
  if (!NodeFS.existsSync(keyFile)) {
    if (NodeFS.existsSync(pinFile)) throw new Error("Restore the existing Mac signing key first.");
    const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
    NodeFS.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), {
      flag: "wx",
      mode: 0o600,
    });
  }
  const stat = NodeFS.lstatSync(keyFile);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
    throw new Error("The Mac signing key must be private and owned by this user.");
  const identity = NodeCrypto.createPrivateKey(NodeFS.readFileSync(keyFile));
  if (identity.asymmetricKeyType !== "ed25519") throw new Error("Unexpected Mac identity.");
  const pin = Buffer.from(
    NodeCrypto.createPublicKey(identity).export({ format: "jwk" }).x,
    "base64url",
  ).toString("base64");
  if (!NodeFS.existsSync(pinFile))
    NodeFS.writeFileSync(pinFile, pin + "\n", { flag: "wx", mode: 0o600 });
  if (NodeFS.readFileSync(pinFile, "utf8").trim() !== pin)
    throw new Error("The public pin does not match the existing Mac signing key.");
  if (files.includes("pi-engine.mjs")) files.unshift("pi-live-voice-LICENSE");
  for (const file of files)
    NodeFS.renameSync(NodePath.join(stage, file), NodePath.join(home, file));
  process.stdout.write("Installed the on-demand T3 Code Voice helper.\n");
} finally {
  NodeFS.rmSync(stage, { recursive: true, force: true });
}
