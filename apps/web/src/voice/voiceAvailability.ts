import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

/**
 * Whether a thread can hold a voice conversation. `unsupported` hides every
 * voice entry point; `unavailable` shows them disabled with `reason`.
 */
export type VoiceAvailability =
  | { readonly kind: "unsupported" }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "ready" };

const VOICE_UNSUPPORTED: VoiceAvailability = { kind: "unsupported" };

export function resolveVoiceAvailability(input: {
  /** The provider instance that runs (or will run) the thread's turns. */
  readonly provider:
    | Pick<ServerProvider, "supportsVoice" | "driver" | "enabled" | "installed">
    | null
    | undefined;
  readonly macVoiceAccess?: boolean;
  readonly fleetVoiceAccess?: boolean;
  readonly canOperateThread?: boolean;
  /** Optional prerequisite preventing a draft or offline thread from starting voice yet. */
  readonly blockedReason?: string | null;
}): VoiceAvailability {
  const { provider } = input;
  const helper =
    (input.macVoiceAccess || input.fleetVoiceAccess) &&
    provider?.enabled &&
    provider.installed &&
    (provider.driver === "pi" ||
      provider.driver === "codex" ||
      provider.driver === "antigravity" ||
      provider.driver === "claudeAgent");
  if (provider?.supportsVoice !== true && !helper) return VOICE_UNSUPPORTED;
  if (input.canOperateThread === false) {
    return { kind: "unavailable", reason: "This connection cannot operate threads" };
  }
  if (input.blockedReason) {
    return { kind: "unavailable", reason: input.blockedReason };
  }
  return { kind: "ready" };
}

/** The thread fields voice availability reads (orchestrator V2 thread shells). */
export interface VoiceThread {
  readonly providerInstanceId: ProviderInstanceId;
}

/** Voice follows the provider instance that owns the thread. */
export function resolveThreadVoiceAvailability(
  thread: VoiceThread,
  providers: ReadonlyArray<ServerProvider>,
  canOperateThread = true,
  macVoiceAccess = false,
): VoiceAvailability {
  return resolveVoiceAvailability({
    provider: providers.find((provider) => provider.instanceId === thread.providerInstanceId),
    canOperateThread,
    macVoiceAccess,
  });
}
