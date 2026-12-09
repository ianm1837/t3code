import {
  CommandId,
  MessageId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type ProjectId,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import { latestExecutedRun, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export function profileSwitchPrompt({ from, to }: { from: string; to: string }) {
  return `The ${from} profile hit its usage limit, so this thread now runs on the ${to} profile. Continue all of your work where you left off, including any subagents or background tasks that were running; start again any that did not finish. Nothing else changed, so keep going without stopping to check in or ask for confirmation.`;
}

export function profileSwitchCommand({
  threadId,
  runId,
  modelSelection,
  continuation,
}: {
  threadId: ThreadId;
  runId: RunId;
  modelSelection: ModelSelection;
  continuation: { resend: true } | { text: string };
}) {
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-switch:${threadId}:${runId}`),
    messageId: MessageId.make(`limit-switch:${threadId}:${runId}`),
    threadId,
    modelSelection,
    ...("resend" in continuation
      ? { manualContinuationOfRunId: runId, text: "" }
      : { text: continuation.text }),
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  } satisfies OrchestrationV2Command;
}

const profileName = (provider: ServerProvider) => provider.displayName ?? provider.instanceId;

const highestUsage = (provider: ServerProvider, model: string) =>
  Math.max(
    -1,
    ...(provider.usageLimits?.windows ?? [])
      .filter((window) => window.modelIds === undefined || window.modelIds.includes(model))
      .map((window) => window.usedPercent ?? -1),
  );

export function instancesOfTrailingFailures(runs: ReadonlyArray<OrchestrationV2Run>) {
  const executed = runs
    .filter((run) => run.status !== "queued" && !(run.status === "cancelled" && !run.startedAt))
    .toSorted((a, b) => (runRanAfter(a, b) ? -1 : runRanAfter(b, a) ? 1 : 0));
  const firstNotFailed = executed.findIndex((run) => run.status !== "failed");
  return new Set(
    executed
      .slice(0, firstNotFailed === -1 ? executed.length : firstNotFailed)
      .map((run) => run.providerInstanceId),
  );
}

export function pickProfileSwitchTarget({
  limited,
  model,
  providers,
  excluded,
  settings,
  projectId,
  now,
}: {
  limited: ServerProvider;
  model: string;
  providers: ReadonlyArray<ServerProvider>;
  excluded: ReadonlySet<ProviderInstanceId>;
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  projectId: ProjectId | null;
  now: number;
}) {
  const sameAccount = (provider: ServerProvider) =>
    limited.auth.email !== undefined && provider.auth.email === limited.auth.email;
  const sharesSessions = (provider: ServerProvider) =>
    limited.continuation !== undefined &&
    provider.continuation?.groupKey === limited.continuation.groupKey;
  const eligible = providers.filter(
    (provider) =>
      provider.driver === limited.driver &&
      provider.instanceId !== limited.instanceId &&
      !excluded.has(provider.instanceId) &&
      provider.enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      provider.status !== "error" &&
      isProviderAvailable(provider) &&
      resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId) &&
      provider.models.some((entry) => entry.slug === model || entry.aliases?.includes(model)) &&
      !sameAccount(provider) &&
      !exhaustedUsageWindow(provider, now, model),
  );
  return (
    eligible.toSorted(
      (a, b) =>
        Number(sharesSessions(b)) - Number(sharesSessions(a)) ||
        highestUsage(a, model) - highestUsage(b, model),
    )[0] ?? null
  );
}

export function selectionWithUsageLeft({
  selection,
  providers,
  settings,
  projectId,
  now,
}: {
  selection: ModelSelection;
  providers: ReadonlyArray<ServerProvider>;
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  projectId: ProjectId | null;
  now: number;
}) {
  const pinned = providers.find((provider) => provider.instanceId === selection.instanceId);
  if (pinned === undefined || !exhaustedUsageWindow(pinned, now, selection.model)) return selection;
  const target = pickProfileSwitchTarget({
    limited: pinned,
    model: selection.model,
    providers,
    excluded: new Set(),
    settings,
    projectId,
    now,
  });
  return target === null ? selection : { ...selection, instanceId: target.instanceId };
}

export const switchProfileAfterUsageLimit = Effect.fn("UsageLimitProfileSwitch.switch")(function* ({
  threadId,
  runId,
  settings,
  now,
}: {
  threadId: ThreadId;
  runId: RunId;
  settings: ServerSettings;
  now: number;
}) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const records = yield* threads.getThreadRecords(threadId, ["runs", "attempts", "providerTurns"]);
  const { thread, runs } = records;
  const latest = latestExecutedRun(runs);
  if (latest?.id !== runId) return false;
  const providers = yield* registry.listInstances.pipe(
    Effect.flatMap((instances) =>
      Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
    ),
  );
  const limited = providers.find((provider) => provider.instanceId === latest.providerInstanceId);
  if (limited === undefined) return false;
  const target = pickProfileSwitchTarget({
    limited,
    model: thread.modelSelection.model,
    providers,
    excluded: instancesOfTrailingFailures(runs),
    settings,
    projectId: thread.projectId,
    now,
  });
  if (target === null) return false;
  const neverDelivered =
    unsentManualContinuationSource({ manualContinuationOfRunId: runId }, records) !== undefined;
  yield* threads.dispatch(
    profileSwitchCommand({
      threadId,
      runId,
      modelSelection: { ...thread.modelSelection, instanceId: target.instanceId },
      continuation: neverDelivered
        ? { resend: true }
        : { text: profileSwitchPrompt({ from: profileName(limited), to: profileName(target) }) },
    }),
  );
  if (runs.some((run) => run.status === "queued" && run.queueHeld === true)) {
    yield* threads.dispatch({
      type: "queue.resume",
      commandId: CommandId.make(`limit-switch-queue:${threadId}:${runId}`),
      threadId,
    });
  }
  return true;
});
