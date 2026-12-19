import { useEffect } from "react";
import type { VoiceModeController, VoiceSessionTarget } from "@t3tools/client-runtime/voice-mode";

function isThreadScreen(name: string) {
  return name === "Thread" || name === "ThreadInspectorFullscreen";
}

/** Sheets above the thread leave it visible for the purpose of call ownership. */
export function isVoiceThreadVisible(
  routes: ReadonlyArray<{ readonly name: string; readonly params?: object | undefined }>,
  target: VoiceSessionTarget,
): boolean {
  const params = routes.findLast((route) => isThreadScreen(route.name))?.params;
  return (
    params != null &&
    "threadId" in params &&
    "environmentId" in params &&
    String(params.threadId) === target.threadId &&
    String(params.environmentId) === target.environmentId
  );
}

export function useVoiceThreadOwnership(
  controller: Pick<VoiceModeController, "isActiveFor" | "stop">,
  { environmentId, threadId }: VoiceSessionTarget,
  routeName: string,
  isVisibleThread: boolean,
  ownsRoute = true,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize the WebRTC lifetime with the visible native thread.
  useEffect(() => {
    if (ownsRoute && !isVisibleThread && controller.isActiveFor({ environmentId, threadId })) {
      controller.stop();
    }
  }, [controller, environmentId, threadId, isVisibleThread, ownsRoute]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release the native call when its owning thread screen unmounts.
  useEffect(
    () => () => {
      if (
        ownsRoute &&
        isThreadScreen(routeName) &&
        controller.isActiveFor({ environmentId, threadId })
      )
        controller.stop();
    },
    [controller, environmentId, threadId, routeName, ownsRoute],
  );
}
