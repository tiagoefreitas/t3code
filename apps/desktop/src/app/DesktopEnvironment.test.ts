import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as FileSystem from "effect/FileSystem";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("shares the server home and seeds only the Voice client's missing preferences", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDirectory = yield* fs.makeTempDirectoryScoped();
      const host = yield* makeEnvironment({ homeDirectory, isPackaged: true });
      const voice = yield* makeEnvironment(
        { homeDirectory, isPackaged: true },
        {
          T3CODE_DESKTOP_APP_USER_MODEL_ID: "com.t3tools.t3code.voice.mac",
        },
      );
      assert.equal(host.stateDir, voice.stateDir);
      assert.equal(host.serverSettingsPath, voice.serverSettingsPath);
      assert.notEqual(host.clientSettingsPath, voice.clientSettingsPath);
      assert.notEqual(host.desktopSettingsPath, voice.desktopSettingsPath);
      // Chromium already has a file called Preferences on case-insensitive APFS.
      const chromiumProfile = voice.path.join(voice.appDataDirectory, "code-voice-v2");
      yield* fs.makeDirectory(chromiumProfile, { recursive: true });
      const chromiumPreferences = voice.path.join(chromiumProfile, "Preferences");
      yield* fs.writeFileString(chromiumPreferences, "{}");
      assert.notEqual(
        voice.path.dirname(voice.clientSettingsPath).toLowerCase(),
        chromiumPreferences.toLowerCase(),
      );
      yield* fs.makeDirectory(host.stateDir, { recursive: true });
      yield* fs.writeFileString(host.clientSettingsPath, '{"fontSizePrompt":16}');
      yield* fs.writeFileString(
        host.desktopSettingsPath,
        '{"serverExposureMode":"network-accessible"}',
      );
      yield* fs.writeFileString(host.savedEnvironmentRegistryPath, "private to the original app");
      const seed = DesktopAppSettings.seedVoicePreferences().pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, voice),
      );
      yield* seed;
      assert.equal(yield* fs.readFileString(chromiumPreferences), "{}");
      assert.equal(
        yield* fs.readFileString(voice.clientSettingsPath),
        yield* fs.readFileString(host.clientSettingsPath),
      );
      assert.equal(
        yield* fs.readFileString(voice.desktopSettingsPath),
        yield* fs.readFileString(host.desktopSettingsPath),
      );
      assert.isFalse(yield* fs.exists(voice.savedEnvironmentRegistryPath));
      yield* fs.writeFileString(voice.clientSettingsPath, '{"fontSizePrompt":18}');
      yield* seed;
      assert.equal(yield* fs.readFileString(voice.clientSettingsPath), '{"fontSizePrompt":18}');
      assert.equal(yield* fs.readFileString(host.clientSettingsPath), '{"fontSizePrompt":16}');
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
    }),
  );
});
