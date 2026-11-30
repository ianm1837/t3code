import { useAtomMount } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { environmentIdsKey, refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { useId, useState } from "react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { serverEnvironment } from "../../state/server";

/**
 * Whether the last finished limits refresh for an environment failed. Not kept
 * alive: the limits view mounts it, and leaving the view forgets old failures.
 */
const limitsRefreshFailedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.withLabel(`mobile:limits-refresh-failed:${environmentId}`)),
);

export async function refreshEnvironmentLimits(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  options: { readonly automatic?: boolean; readonly read?: boolean } = {},
): Promise<void> {
  // One refresh runs per environment at a time, so results land in the order
  // they were started and the newest outcome always wins.
  const read = options.read === true;
  const result = await refreshUsageLimits({
    environmentId,
    refresh: () =>
      runAtomCommand(
        registry,
        serverEnvironment.refreshProviders,
        {
          environmentId,
          input: {
            limitsOnly: true,
            fresh: options.automatic !== true,
            ...(read ? { readUsage: true } : {}),
          },
        },
        { reportFailure: false },
      ),
    automatic: options.automatic === true,
    read,
  });
  if (result === undefined) return;
  registry.set(limitsRefreshFailedAtom(environmentId), result._tag === "Failure");
}

// Mounting starts an automatic refresh, which refreshUsageLimits throttles to
// one every few minutes per environment.
const limitsAutoRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    void refreshEnvironmentLimits(get.registry, environmentId, { automatic: true });
  }).pipe(Atom.withLabel(`mobile:limits-auto-refresh:${environmentId}`)),
);

export const limitsReadOnOpenAtom = Atom.family((activation: string) =>
  Atom.make((get) => {
    const [, , environmentIds] = JSON.parse(activation) as [number, string, string[]];
    for (const environmentId of environmentIds) {
      void refreshEnvironmentLimits(get.registry, EnvironmentId.make(environmentId), {
        automatic: true,
        read: true,
      });
    }
  }).pipe(Atom.withLabel(`mobile:limits-read-on-open:${activation}`)),
);

function splitEnvironmentIds(key: string): EnvironmentId[] {
  return key === "" ? [] : (JSON.parse(key) as string[]).map((id) => EnvironmentId.make(id));
}

/** Keyed by a sorted, JSON-encoded id list so equal selections share one atom. */
export const limitsAutoRefreshSetAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) => {
    for (const environmentId of splitEnvironmentIds(environmentIds)) {
      get(limitsAutoRefreshAtom(environmentId));
    }
  }),
);

export const limitsRefreshFailuresAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    splitEnvironmentIds(environmentIds).filter((environmentId) =>
      get(limitsRefreshFailedAtom(environmentId)),
    ),
  ),
);

const IDLE_ATOM = Atom.make(undefined);

export function useLimitsRefreshOnOpen({
  active,
  connectedIds,
}: {
  readonly active: boolean;
  readonly connectedIds: readonly EnvironmentId[];
}) {
  const connectedKey = environmentIdsKey(connectedIds);
  const hookId = useId();
  const [activation, setActivation] = useState({ active: false, count: 0, key: "" });
  if (activation.active !== active || (active && activation.key === "" && connectedKey !== "")) {
    const count = activation.count + (active && !activation.active ? 1 : 0);
    setActivation({
      active,
      count,
      key: active && connectedKey !== "" ? JSON.stringify([count, hookId, connectedIds]) : "",
    });
  }
  useAtomMount(activation.key !== "" ? limitsReadOnOpenAtom(activation.key) : IDLE_ATOM);
  useAtomMount(active && connectedKey !== "" ? limitsAutoRefreshSetAtom(connectedKey) : IDLE_ATOM);
}
