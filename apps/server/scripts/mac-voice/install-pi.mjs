import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Bundle the installed, MIT-licensed Pi Live Voice engine during installation.
// Do not load arbitrary project extensions in an authenticated helper.
export async function buildPiEngine(esbuild, stage) {
  const root = NodeFS.realpathSync(NodePath.join(NodeOS.homedir(), ".local/share/t3-pi"));
  const packages = JSON.parse(
    NodeFS.readFileSync(NodePath.join(root, "agent/settings.json"), "utf8"),
  ).packages;
  const suffix = "/node_modules/@howaboua/pi-live-voice";
  const path = packages?.find((p) => typeof p === "string" && p.endsWith(suffix));
  if (
    !path ||
    !NodeFS.realpathSync(path).startsWith(root + "/") ||
    !NodeFS.realpathSync(path).endsWith(suffix)
  )
    throw Error("Install Pi Live Voice in the T3 Pi profile first.");
  const extension = NodeFS.realpathSync(path);
  const modules = NodePath.join(extension, "../..");
  const pkg = JSON.parse(NodeFS.readFileSync(NodePath.join(extension, "package.json"), "utf8"));
  if (pkg.name !== "@howaboua/pi-live-voice" || pkg.version !== "0.1.2" || pkg.license !== "MIT")
    throw Error("This bridge requires Pi Live Voice 0.1.2. Verify new peer APIs before upgrading.");
  const out = NodePath.join(stage, "pi-engine.mjs");
  const banner = [
    'import {createRequire as t3CreateRequire} from "node:module";',
    "const require=t3CreateRequire(import.meta.url);",
    "export const piRuntimeDirectory=" + JSON.stringify(modules) + ";",
  ].join("");
  NodeChildProcess.execFileSync(
    esbuild,
    [
      "pi-runtime.mjs",
      "--alias:t3-pi-live-voice=" + NodePath.join(extension, "src"),
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node24",
      "--tree-shaking=true",
      "--minify",
      "--outfile=" + out,
      "--banner:js=" + banner,
    ],
    { cwd: import.meta.dirname },
  );
  const api = await import(NodeURL.pathToFileURL(out).href);
  for (const key of [
    "RealtimeConversation",
    "getVoiceConfigPath",
    "readVoiceConfig",
    "resolveCodexVoiceAuth",
    "toOpenAIProviderConfig",
  ])
    if (typeof api[key] !== "function") throw Error("Incomplete Pi Live Voice engine.");
  NodeFS.writeFileSync(
    NodePath.join(stage, "pi-live-voice-LICENSE"),
    NodeFS.readFileSync(NodePath.join(extension, "LICENSE")),
    {
      mode: 0o600,
    },
  );
}
