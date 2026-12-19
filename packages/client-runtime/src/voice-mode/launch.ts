import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ThreadLaunchInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";

type VoiceDraft = Pick<
  OrchestrationV2ThreadLaunchInput,
  "projectId" | "title" | "modelSelection" | "runtimeMode" | "group"
> & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly interactionMode?: OrchestrationV2ThreadLaunchInput["interactionMode"] | undefined;
  readonly envMode?: "local" | "worktree" | undefined;
  readonly branch?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly startFromOrigin?: boolean | undefined;
  readonly worktreeRepositories?: ReadonlyArray<string> | undefined;
};

/** Create the actual thread, without dispatching a turn. A lost reply can
 * safely be retried with the same command id. reuseExistingThread is only
 * valid for a thread that is already on the server. */
export function voiceThreadLaunchInput(
  input: VoiceDraft,
  creationSource: "web" | "mobile",
): OrchestrationV2ThreadLaunchInput {
  const worktreePath = input.worktreePath?.trim();
  const branch = input.branch?.trim();
  return {
    commandId: CommandId.make(`voice-launch-${input.threadId}`),
    creationSource,
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
    ...(input.group ? { group: input.group } : {}),
    workspaceStrategy: worktreePath
      ? { type: "existing_worktree", worktreePath, ...(branch ? { branch } : {}) }
      : input.envMode === "worktree"
        ? {
            type: "worktree",
            ...(branch ? { baseRef: branch } : {}),
            ...(input.startFromOrigin ? { startFromOrigin: true } : {}),
            ...(input.worktreeRepositories?.length
              ? { repositories: input.worktreeRepositories.map((path) => ({ path })) }
              : {}),
          }
        : { type: "root", ...(branch ? { branch } : {}) },
  };
}

export function makeVoiceThreadLauncher(
  runFork: (effect: Effect.Effect<void, never, EnvironmentRegistry>) => Fiber.Fiber<void>,
  source: "web" | "mobile",
) {
  return (input: VoiceDraft) =>
    new Promise<void>((resolve, reject) => {
      runFork(
        Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry;
          return yield* registry.run(
            input.environmentId,
            request(
              ORCHESTRATION_V2_WS_METHODS.launchThread,
              voiceThreadLaunchInput(input, source),
            ),
          );
        }).pipe(
          Effect.matchCause({
            onSuccess: (result) => {
              if (result.threadId === input.threadId) resolve();
              else reject(new Error("Unexpected voice thread"));
            },
            onFailure: (cause) => reject(Cause.squash(cause)),
          }),
        ),
      );
    });
}
