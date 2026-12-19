import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";

describe("Voice desktop ownership changes", () => {
  it.effect("keeps the Mac pairing for the next client-only launch", () =>
    Effect.gen(function* () {
      const mac = EnvironmentId.make("voice-mac");
      const remote = EnvironmentId.make("paired-remote");
      const targets = [mac, remote].map(
        (id) => new BearerConnectionTarget({ environmentId: id, connectionId: id, label: id }),
      );
      const catalog = JSON.stringify({
        schemaVersion: 1,
        targets,
        profiles: [],
        credentials: [],
        remoteDpopTokens: [],
        pinnedEnvironmentIds: [remote],
      });
      const save = vi.fn(async () => true);
      let primary = true;
      let host = mac;
      vi.stubEnv("VITE_T3_VOICE_MAC_ID", mac);
      vi.stubGlobal("desktopBridge", {
        getConnectionCatalog: async () => catalog,
        setConnectionCatalog: save,
        getHostEnvironmentId: async () => host,
        getLocalEnvironmentEnabled: () => primary,
      });
      const readTargets = Effect.gen(function* () {
        const store = yield* Persistence.ConnectionTargetStore;
        expect(yield* store.listPinned).toEqual([remote]);
        return (yield* store.list).map((target) => target.environmentId);
      }).pipe(Effect.provide(ConnectionStorage.layer));
      try {
        expect(yield* readTargets).toEqual([remote]);
        primary = false;
        expect(yield* readTargets).toEqual([mac, remote]);
        primary = true;
        host = EnvironmentId.make("other-home");
        expect(yield* readTargets).toEqual([mac, remote]);
        expect(save).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }),
  );
});

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
