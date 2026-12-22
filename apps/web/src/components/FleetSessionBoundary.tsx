import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { WifiOffIcon } from "lucide-react";
import { type ReactNode } from "react";

import { environmentCatalog } from "../connection/catalog";
import { environmentIdsKey } from "../state/environmentAtomList";
import { useEnvironments } from "../state/environments";
import { environmentSessionStatesAtom } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "./ui/empty";

// The sidebar and search span environments. In the fleet-only build the
// connection manager can stay reachable, but never render a cached thread
// or project behind it while access is being reacquired.
export function FleetSessionBoundary({
  children,
  recovery,
}: {
  readonly children: ReactNode;
  readonly recovery: ReactNode;
}) {
  const gt = useGT();
  const { environments, isReady } = useEnvironments();
  const sessions = useAtomValue(
    environmentSessionStatesAtom(environmentIdsKey(environments.map((e) => e.environmentId))),
  );
  const retry = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const enable = useAtomCommand(environmentCatalog.setEnabled, { reportFailure: false });
  if (!isReady) return null;
  const unavailable = environments.find((environment, index) => {
    const session = sessions[index];
    return (
      environment.connection.phase !== "connected" ||
      session?._tag !== "Success" ||
      session.waiting ||
      (session.value.fleetTextOnly !== true && session.value.fleetVoiceEnabled !== true)
    );
  });
  if (!unavailable) return children;
  if (recovery) return recovery;
  const { connection, environmentId, entry, label } = unavailable;
  const reconnecting = connection.phase === "reconnecting" || connection.phase === "connecting";
  return (
    <main
      data-fleet-disconnected
      className="flex h-dvh flex-1 items-center justify-center bg-background text-foreground"
    >
      <Empty>
        <EmptyHeader>
          <WifiOffIcon className="size-6 text-muted-foreground" />
          <EmptyTitle>
            {reconnecting
              ? gt`${{ environment: label }} is reconnecting`
              : gt`${{ environment: label }} is offline`}
          </EmptyTitle>
        </EmptyHeader>
        <EmptyContent className="flex-row justify-center">
          <Button size="sm" variant="outline" render={<Link to="/settings/connections" />}>
            <T>Open Environments</T>
          </Button>
          <Button
            size="sm"
            disabled={connection.phase === "connecting"}
            onClick={() =>
              void (entry.enabled === false
                ? enable({ environmentId, enabled: true })
                : retry(environmentId))
            }
          >
            {reconnecting ? gt`Retry now` : gt`Reconnect`}
          </Button>
        </EmptyContent>
      </Empty>
    </main>
  );
}
