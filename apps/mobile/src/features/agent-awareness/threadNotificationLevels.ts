import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PushThreadNotificationLevel } from "@t3tools/contracts/pushDevices";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { supportsDirectPush } from "./capabilities";

const threadNotificationLevelsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "mobile:push:thread-notification-levels",
  tag: WS_METHODS.pushListThreadNotificationLevels,
  staleTimeMs: 5_000,
});

const unsupportedLevelsAtom = Atom.make(AsyncResult.initial()).pipe(
  Atom.withLabel("mobile:push:thread-notification-levels:unsupported"),
);

export const setThreadNotificationLevel = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:push:set-thread-notification-level",
  tag: WS_METHODS.pushSetThreadNotificationLevel,
  onSuccess: ({ environmentId }, registry) =>
    Effect.sync(() =>
      registry.refresh(threadNotificationLevelsQuery({ environmentId, input: {} })),
    ),
});

export function useThreadNotificationLevel({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): PushThreadNotificationLevel | null {
  const result = useAtomValue(
    supportsDirectPush()
      ? threadNotificationLevelsQuery({ environmentId, input: {} })
      : unsupportedLevelsAtom,
  );
  if (!AsyncResult.isSuccess(result)) return null;
  return result.value.threads.find((entry) => entry.threadId === threadId)?.level ?? "all";
}
