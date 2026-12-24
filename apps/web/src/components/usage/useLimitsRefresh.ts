import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { environmentIdsKey, refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useEffectEvent, useRef } from "react";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { type LimitsAutoRefreshState, nextLimitsAutoRefresh } from "./useLimitsRefresh.logic";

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
        presentation.connection.phase === "connected" &&
        presentation.serverConfig !== null &&
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)),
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
  const autoRefreshRef = useRef<LimitsAutoRefreshState>({ opened: false, refreshedKey: "" });
  const autoRefreshLimits = useEffectEvent(
    (input: { readonly active: boolean; readonly connectedKey: string }) => {
      const next = nextLimitsAutoRefresh({ state: autoRefreshRef.current, ...input });
      autoRefreshRef.current = next.state;
      if (next.read !== undefined) void refreshLimits({ read: next.read, automatic: true });
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes provider limits from the server when Limits opens or the connected environment set changes
  useEffect(() => {
    autoRefreshLimits({ active, connectedKey });
  }, [active, connectedKey]);
  return () => refreshLimits({ read: true, automatic: false });
}
