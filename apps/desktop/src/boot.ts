// Share the server home. Electron storage and device pairings belong to this app.
Object.assign(process.env, {
  T3CODE_DESKTOP_APP_USER_MODEL_ID: "com.t3tools.t3code.voice.mac",
  T3CODE_DISABLE_AUTO_UPDATE: "true",
  T3CODE_TELEMETRY_ENABLED: "false",
});
delete process.env.VITE_DEV_SERVER_URL;
require("./compileCache.cjs");
require("./main.cjs");
