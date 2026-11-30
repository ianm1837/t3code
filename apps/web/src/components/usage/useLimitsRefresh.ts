import { useAtomValue } from "@effect/atom-react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { environmentIdsKey, refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useEffectEvent, useRef } from "react";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function useLimitsRefresh({
  active,
  selectedEnvironmentIds,
  onSettled,
}: {
  readonly active: boolean;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly onSettled: () => void;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const connected = [...presentations]
    .filter(
      ([environmentId, presentation]) =>
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)) &&
        presentation.connection.phase === "connected" &&
        presentation.serverConfig !== null,
    )
    .map(([environmentId]) => environmentId);
  const refreshLimits = ({
    read,
    automatic,
  }: {
    readonly read: boolean;
    readonly automatic: boolean;
  }) =>
    // Settled so the timestamp still advances when a refresh throws.
    settlePromise(() =>
      Promise.all(
        connected.map((environmentId) =>
          refreshUsageLimits({
            environmentId,
            refresh: () =>
              refreshProviders({
                environmentId,
                input: {
                  limitsOnly: true,
                  fresh: !automatic,
                  ...(read ? { readUsage: true } : {}),
                },
              }),
            automatic,
            read,
          }),
        ),
      ),
    ).then((result) => {
      onSettled();
      if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
    });
  const connectedKey = environmentIdsKey(connected);
  const openedRef = useRef(false);
  const refreshedKeyRef = useRef("");
  const autoRefreshLimits = useEffectEvent(() => {
    const opening = !openedRef.current;
    openedRef.current = true;
    if (opening || refreshedKeyRef.current !== connectedKey) {
      void refreshLimits({ read: opening, automatic: true });
    }
    refreshedKeyRef.current = connectedKey;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes provider limits from the server when Limits opens or the connected environment set changes
  useEffect(() => {
    if (!active) openedRef.current = false;
    if (!connectedKey) refreshedKeyRef.current = "";
    if (active && connectedKey) autoRefreshLimits();
  }, [active, connectedKey]);
  return () => refreshLimits({ read: true, automatic: false });
}
