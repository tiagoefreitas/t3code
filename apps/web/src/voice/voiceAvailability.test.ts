import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadVoiceAvailability } from "./voiceAvailability";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const providers = [
  { instanceId: codex, supportsVoice: true },
  { instanceId: claude },
] as unknown as ReadonlyArray<ServerProvider>;

function thread(input: { readonly provider: ProviderInstanceId; readonly messages?: boolean }) {
  return {
    providerInstanceId: input.provider,
    latestUserMessageAt: input.messages ? "2026-09-22T00:00:00.000Z" : null,
    activeProviderThreadId: input.messages ? "provider-thread-1" : null,
  };
}

describe("resolveThreadVoiceAvailability", () => {
  it("offers a Pi call only with the trusted Mac helper and an installed Pi instance", () => {
    const id = ProviderInstanceId.make("pi-secondary");
    const provider = {
      instanceId: id,
      driver: "pi",
      installed: true,
      enabled: true,
    } as unknown as ServerProvider;
    const target = thread({ provider: id, messages: true });
    expect(resolveThreadVoiceAvailability(target, [provider])).toEqual({ kind: "unsupported" });
    expect(resolveThreadVoiceAvailability(target, [provider], true, true)).toEqual({
      kind: "ready",
    });
    expect(
      resolveThreadVoiceAvailability(target, [{ ...provider, enabled: false }], true, true).kind,
    ).toBe("unsupported");
    expect(
      resolveThreadVoiceAvailability(target, [{ ...provider, installed: false }], true, true).kind,
    ).toBe("unsupported");
    expect(resolveThreadVoiceAvailability(target, [provider], false, true).kind).toBe(
      "unavailable",
    );
    expect(
      resolveThreadVoiceAvailability(thread({ provider: id }), [provider], true, true),
    ).toEqual({ kind: "ready" });
  });
  it("offers Live Voice on Antigravity threads when the trusted Mac helper is available", () => {
    const id = ProviderInstanceId.make("antigravity");
    const provider = {
      instanceId: id,
      driver: "antigravity",
      installed: true,
      enabled: true,
    } as unknown as ServerProvider;
    const target = thread({ provider: id, messages: true });
    expect(resolveThreadVoiceAvailability(target, [provider])).toEqual({ kind: "unsupported" });
    expect(resolveThreadVoiceAvailability(target, [provider], true, true)).toEqual({
      kind: "ready",
    });
    expect(
      resolveThreadVoiceAvailability(thread({ provider: id }), [provider], true, true),
    ).toEqual({ kind: "ready" });
    expect(
      resolveThreadVoiceAvailability(target, [{ ...provider, enabled: false }], true, true).kind,
    ).toBe("unsupported");
  });

  it("hides voice for providers that do not support it", () => {
    expect(
      resolveThreadVoiceAvailability(thread({ provider: claude, messages: true }), providers),
    ).toEqual({ kind: "unsupported" });
  });

  it("is ready on new empty Codex threads as well as active ones", () => {
    expect(resolveThreadVoiceAvailability(thread({ provider: codex }), providers)).toEqual({
      kind: "ready",
    });
    expect(
      resolveThreadVoiceAvailability(thread({ provider: codex, messages: true }), providers),
    ).toEqual({ kind: "ready" });
    expect(
      resolveThreadVoiceAvailability(thread({ provider: codex, messages: true }), providers, false),
    ).toEqual({ kind: "unavailable", reason: "This connection cannot operate threads" });
  });
});
