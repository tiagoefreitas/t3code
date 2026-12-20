// Set only when packaging the separate fleet client. The normal Desktop stays configurable.
declare const __T3CODE_BUILD_FLEET_REMOTE_ONLY__: boolean | undefined;

export const fleetRemoteOnly =
  typeof __T3CODE_BUILD_FLEET_REMOTE_ONLY__ !== "undefined" &&
  __T3CODE_BUILD_FLEET_REMOTE_ONLY__ === true;
