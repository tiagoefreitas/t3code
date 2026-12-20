// Preload installs desktopBridge before web code runs, so module-load detection is reliable.
export const isElectron = typeof window !== "undefined" && window.desktopBridge !== undefined;

// Only the dedicated fleet distribution must hide persisted views before
// the first authenticated reply, including while the host is unreachable.
export const isFleetClient = import.meta.env?.VITE_T3_FLEET_TEXT_ONLY === "1";
