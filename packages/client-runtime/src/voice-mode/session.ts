import { mFallback, msg, type M } from "gt-i18n";
import {
  EnvironmentId,
  ThreadId,
  WS_METHODS,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { request, runStream } from "../rpc/client.ts";
import type {
  VoiceBinding,
  VoiceBindingDriver,
  VoiceModePlatform,
  VoiceSessionTarget,
} from "./controller.ts";

class VoiceSessionUnavailable extends Schema.TaggedError<VoiceSessionUnavailable>()(
  "VoiceSessionUnavailable",
  { message: Schema.String },
) {}

function failureMessage(cause: Cause.Cause<unknown>, resolveMessage: M): string {
  const error = Cause.squash(cause);
  if (error && typeof error === "object") {
    if ("detail" in error && typeof error.detail === "string") return error.detail;
    if ("message" in error && typeof error.message === "string" && error.message) {
      return error.message;
    }
  }
  return resolveMessage(msg`Voice conversation failed.`);
}

/**
 * Builds `VoiceModePlatform.openSession` on an app runtime that provides the
 * environment registry. Interrupting the returned fiber ends the conversation
 * server-side.
 */
export function makeVoiceSessionOpener(
  runFork: (effect: Effect.Effect<void, never, EnvironmentRegistry>) => Fiber.Fiber<void>,
  resolveMessage: M = mFallback,
): VoiceModePlatform["openSession"] {
  return ({ environmentId, threadId, offerSdp }, handlers) => {
    const fiber = runFork(
      EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          registry
            .runStream(
              EnvironmentId.make(environmentId),
              runStream(WS_METHODS.providerVoiceSession, {
                threadId: ThreadId.make(threadId),
                offerSdp,
              }),
            )
            .pipe(Stream.runForEach((event) => Effect.sync(() => handlers.onEvent(event)))),
        ),
        Effect.matchCause({
          onFailure: (cause) => {
            if (!Cause.hasInterruptsOnly(cause))
              handlers.onError(failureMessage(cause, resolveMessage));
          },
          onSuccess: () => handlers.onEnd(),
        }),
      ),
    );
    return () => fiber.interruptUnsafe();
  };
}

export type VoiceDriverResolver = (instanceId: string) => VoiceBindingDriver | null;

function isVoiceBindingDriver(driver: unknown): driver is VoiceBindingDriver {
  return (
    driver === "codex" || driver === "pi" || driver === "antigravity" || driver === "claudeAgent"
  );
}

export function voiceBinding(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "providerThreads">,
  threadId: string,
  resolveDriver?: VoiceDriverResolver,
): VoiceBinding | null {
  const { thread } = projection;
  if (thread.id !== threadId || thread.archivedAt !== null || thread.deletedAt !== null) {
    return null;
  }
  if (thread.activeProviderThreadId === null) {
    const driver = resolveDriver?.(thread.modelSelection.instanceId) ?? null;
    if (!isVoiceBindingDriver(driver)) return null;
    return {
      driver,
      instanceId: thread.modelSelection.instanceId,
      providerThreadId: null,
      model: thread.modelSelection.model,
    };
  }
  const bound = projection.providerThreads.find((p) => p.id === thread.activeProviderThreadId);
  const driver = bound?.nativeThreadRef?.driver;
  if (
    !bound?.providerSessionId ||
    !isVoiceBindingDriver(driver) ||
    bound.nativeThreadRef?.strength !== "strong" ||
    bound.appThreadId !== threadId ||
    bound.providerInstanceId !== thread.modelSelection.instanceId ||
    !["idle", "active", "not_loaded"].includes(bound.status)
  )
    return null;
  return {
    driver,
    instanceId: bound.providerInstanceId,
    providerThreadId: bound.id,
    model: thread.modelSelection.model,
  };
}

/** Refreshes the thread's voice binding before requesting microphone access. */
export function makeVoiceSessionValidator(
  runFork: (effect: Effect.Effect<void, never, EnvironmentRegistry>) => Fiber.Fiber<void>,
  resolveMessage: M = mFallback,
  allowHelper?: (target: VoiceSessionTarget, binding: VoiceBinding) => boolean,
  resolveDriver?: (target: VoiceSessionTarget, instanceId: string) => VoiceBindingDriver | null,
): NonNullable<VoiceModePlatform["validateTarget"]> {
  return ({ environmentId, threadId }) =>
    new Promise((resolve, reject) => {
      runFork(
        Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry;
          const projection = yield* registry.run(
            EnvironmentId.make(environmentId),
            request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
              threadId: ThreadId.make(threadId),
              fields: ["providerThreads"],
            }),
          );
          const target = { environmentId, threadId };
          const binding = voiceBinding(
            projection,
            threadId,
            resolveDriver ? (instanceId) => resolveDriver(target, instanceId) : undefined,
          );
          if (
            !binding ||
            ((binding.driver === "pi" ||
              binding.driver === "antigravity" ||
              binding.driver === "claudeAgent") &&
              !allowHelper?.(target, binding))
          ) {
            return yield* new VoiceSessionUnavailable({
              message: resolveMessage(
                msg`Voice conversations are not available for this thread right now.`,
              ),
            });
          }
          return binding;
        }).pipe(
          Effect.matchCause({
            onSuccess: (binding) => resolve(binding),
            onFailure: (cause) => reject(new Error(failureMessage(cause, resolveMessage))),
          }),
        ),
      );
    });
}
