import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";

vi.mock("./FleetRemoteOnly.ts", () => ({ fleetRemoteOnly: true }));

describe("Fleet remote-only build", () => {
  for (const platform of ["win32", "linux"] as const) {
    it.effect(`isolates storage and refuses local backends on ${platform}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        const app = home + "/resources/app.asar";
        const env = DesktopEnvironment.layer({
          dirname: app + "/apps/desktop/dist-electron",
          homeDirectory: home,
          platform,
          processArch: "x64",
          appVersion: "0.1.17-preview.20261214.6183.10-fleet",
          appPath: app,
          isPackaged: true,
          resourcesPath: home + "/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            DesktopConfig.layerTest({
              T3CODE_HOME: home + "/personal",
              APPDATA: home + "/personal",
              XDG_CONFIG_HOME: home + "/personal",
              VITE_DEV_SERVER_URL: "http://localhost:9000",
            }),
          ),
        );
        const layers = DesktopAppSettings.layer.pipe(
          Layer.provideMerge(env),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        yield* Effect.gen(function* () {
          const e = yield* DesktopEnvironment.DesktopEnvironment;
          const root = e.path.join(
            home,
            ...(platform === "win32"
              ? ["AppData", "Local", "T3CodeFleet", "desktop"]
              : [".local", "state", "t3-fleet-desktop"]),
          );
          assert.equal(e.clientAssetsDir, e.path.join(app, "apps/server/dist/client"));
          assert.equal(e.appDataDirectory, e.path.join(root, "config"));
          assert.equal(e.appUserModelId, "com.t3tools.t3code.fleet");
          assert.isFalse(e.isDevelopment);
          assert.equal(
            yield* DesktopUserData.resolveUserDataPath(e),
            e.path.join(root, "config", "t3code-v2"),
          );
          assert.isTrue(e.stateDir.startsWith(root));
          yield* fs.makeDirectory(e.path.dirname(e.desktopSettingsPath), { recursive: true });
          yield* fs.writeFileString(
            e.desktopSettingsPath,
            JSON.stringify({
              localEnvironmentEnabled: true,
              wslBackendEnabled: true,
              wslDistro: "Ubuntu",
              wslOnly: true,
              serverExposureMode: "network-accessible",
            }),
          );
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const saved = yield* settings.load;
          assert.isFalse(saved.localEnvironmentEnabled);
          assert.isFalse(saved.wslBackendEnabled);
          assert.isNull(saved.wslDistro);
          assert.isFalse(saved.wslOnly);
          assert.equal(saved.serverExposureMode, "local-only");
          yield* settings.setWslBackendEnabled(true);
          yield* settings.setWslDistro("Ubuntu");
          yield* settings.setWslOnly(true);
          yield* settings.setLocalEnvironmentEnabled(true);
          yield* settings.setServerExposureMode("network-accessible");
          assert.deepEqual(yield* settings.get, saved);
          assert.isFalse(yield* fs.exists(e.path.join(home, "personal")));
        }).pipe(Effect.provide(layers));
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  }
});
