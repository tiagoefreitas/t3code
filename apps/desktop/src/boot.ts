import { fleetRemoteOnly } from "./app/FleetRemoteOnly.ts";

// Pairings, instance identity and Electron storage belong to the selected client.
Object.assign(process.env, {
  T3CODE_DESKTOP_APP_USER_MODEL_ID: fleetRemoteOnly
    ? "com.t3tools.t3code.fleet"
    : "com.t3tools.t3code.voice.mac",
  T3CODE_DISABLE_AUTO_UPDATE: "true",
  T3CODE_TELEMETRY_ENABLED: "false",
});
delete process.env.VITE_DEV_SERVER_URL;
require("./compileCache.cjs");
require("./main.cjs");
