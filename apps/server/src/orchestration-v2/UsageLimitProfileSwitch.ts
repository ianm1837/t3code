import {
  CommandId,
  MessageId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type OrchestrationV2Command,
  type ProjectId,
  type ProviderInstanceId,
  type RunId,
  type ScheduledTaskId,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { isScheduledFreshRun, scheduledRunTaskId } from "./contextBoundary.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export function profileSwitchPrompt({ from, to }: { from: string; to: string }) {
  return `The ${from} profile hit its usage limit, so this thread now runs on the ${to} profile. Continue all of your work where you left off, including any subagents or background tasks that were running; start again any that did not finish. Nothing else changed, so keep going without stopping to check in or ask for confirmation.`;
}

export const profileSwitchMessageId = ({ threadId, runId }: { threadId: ThreadId; runId: RunId }) =>
  MessageId.make(`limit-switch:${threadId}:${runId}`);

export function profileSwitchCommand({
  threadId,
  runId,
  modelSelection,
  text,
  scheduledTaskId,
}: {
  threadId: ThreadId;
  runId: RunId;
  modelSelection: ModelSelection;
  text: string;
  scheduledTaskId?: ScheduledTaskId;
}) {
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-switch:${threadId}:${runId}`),
    messageId: profileSwitchMessageId({ threadId, runId }),
    threadId,
    modelSelection,
    manualContinuationOfRunId: runId,
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId, freshContext: true }),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  } satisfies OrchestrationV2Command;
}

const MIN_RESET_WAIT_MS = 5 * 60 * 1000;
const RECENT_FAILURE_MS = 8 * 24 * 60 * 60 * 1000;

const profileName = (provider: ServerProvider) => provider.displayName ?? provider.instanceId;

const withModelWindows = ({ provider, model }: { provider: ServerProvider; model: string }) =>
  provider.usageLimits === undefined
    ? provider
    : {
        ...provider,
        usageLimits: {
          ...provider.usageLimits,
          windows: provider.usageLimits.windows.filter((window) =>
            windowLimitsModel(window, model),
          ),
        },
      };

const exhaustedForModel = ({
  provider,
  model,
  now,
}: {
  provider: ServerProvider;
  model: string;
  now: number;
}) => exhaustedUsageWindow(withModelWindows({ provider, model }), now, model);

const highestUsage = ({ provider, model }: { provider: ServerProvider; model: string }) => {
  const readings = (provider.usageLimits?.windows ?? [])
    .filter(
      (window) =>
        (window.modelIds === undefined || window.modelIds.includes(model)) &&
        windowLimitsModel(window, model),
    )
    .map((window) => window.usedPercent);
  return readings.length === 0 ? Number.POSITIVE_INFINITY : Math.max(...readings);
};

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
  const limitedEmails = new Set(
    [limited, ...providers.filter((provider) => excluded.has(provider.instanceId))].flatMap(
      (provider) => (provider.auth.email === undefined ? [] : [provider.auth.email]),
    ),
  );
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
      provider.auth.status === "authenticated" &&
      provider.status !== "error" &&
      isProviderAvailable(provider) &&
      resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId) &&
      provider.models.some((entry) => entry.slug === model || entry.aliases?.includes(model)) &&
      (provider.auth.email === undefined || !limitedEmails.has(provider.auth.email)) &&
      !exhaustedForModel({ provider, model, now }),
  );
  const ranked = eligible.map((provider) => ({
    provider,
    sharesSessions: Number(sharesSessions(provider)),
    usage: highestUsage({ provider, model }),
  }));
  return (
    ranked.toSorted(
      (a, b) =>
        b.sharesSessions - a.sharesSessions ||
        (a.usage === b.usage ? 0 : a.usage < b.usage ? -1 : 1),
    )[0]?.provider ?? null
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
  settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "autoResumeLimitedThreads"
  >;
  projectId: ProjectId | null;
  now: number;
}) {
  if (!settings.autoResumeLimitedThreads) return selection;
  const pinned = providers.find((provider) => provider.instanceId === selection.instanceId);
  if (pinned === undefined || !exhaustedForModel({ provider: pinned, model: selection.model, now }))
    return selection;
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

export const scheduledFreshRestart = Effect.fn("UsageLimitProfileSwitch.scheduledFreshRestart")(
  function* ({
    threadId,
    runId,
    instanceId,
  }: {
    threadId: ThreadId;
    runId: RunId;
    instanceId?: ProviderInstanceId;
  }) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const {
      thread,
      runs: [run],
      turnItems: prompts,
    } = yield* threads.getThreadRecords(threadId, ["runs", "turnItems"], {
      runIds: [runId],
      turnItemRunIds: [runId],
      turnItemTypes: ["user_message"],
    });
    if (run?.id !== runId || !isScheduledFreshRun(run, prompts)) return null;
    const scheduledTaskId = scheduledRunTaskId(run, prompts);
    const prompt = prompts
      .filter((item) => item.type === "user_message" && item.runId === runId)
      .toSorted((left, right) => left.ordinal - right.ordinal)[0];
    if (scheduledTaskId === undefined || prompt?.type !== "user_message") return null;
    const message = (yield* threads.getMessagesById(threadId, [prompt.messageId])).get(
      prompt.messageId,
    );
    if (message === undefined) return null;
    return profileSwitchCommand({
      threadId,
      runId,
      modelSelection: {
        ...thread.modelSelection,
        instanceId: instanceId ?? thread.modelSelection.instanceId,
      },
      text: message.text,
      scheduledTaskId,
    });
  },
);

export const switchProfileAfterUsageLimit = Effect.fn("UsageLimitProfileSwitch.switch")(function* ({
  threadId,
  runId,
  resetAt,
  settings,
  now,
}: {
  threadId: ThreadId;
  runId: RunId;
  resetAt: string;
  settings: ServerSettings;
  now: number;
}) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const switched = yield* threads.getMessagesById(threadId, [
    profileSwitchMessageId({ threadId, runId }),
  ]);
  if (switched.size > 0) return true;
  if (!(Date.parse(resetAt) - now >= MIN_RESET_WAIT_MS)) return false;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const records = yield* threads.getThreadRecords(threadId, ["runs", "attempts", "providerTurns"]);
  const { thread, runs } = records;
  const latest = latestExecutedRun(runs);
  if (
    latest?.id !== runId ||
    (thread.limitRecovery?.runId === runId && thread.limitRecovery.resetAt === resetAt)
  )
    return false;
  const providers = yield* registry.listInstances.pipe(
    Effect.flatMap((instances) =>
      Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
    ),
  );
  const limited = providers.find((provider) => provider.instanceId === latest.providerInstanceId);
  if (limited === undefined) return false;
  const recentFailures = runs.filter(
    (run) =>
      run.status === "failed" &&
      run.completedAt !== null &&
      DateTime.toEpochMillis(run.completedAt) >= now - RECENT_FAILURE_MS,
  );
  const { turnItems } =
    recentFailures.length === 0
      ? { turnItems: [] }
      : yield* threads.getThreadRecords(threadId, ["turnItems"], {
          turnItemRunIds: recentFailures.map((run) => run.id),
          turnItemTypes: ["error"],
        });
  const excluded = new Set([
    limited.instanceId,
    ...recentFailures.flatMap((run) => {
      const failure = latestRootProviderFailure(run, turnItems);
      return failure?.class === "usage_limit" &&
        failure.resetAt != null &&
        Date.parse(failure.resetAt) > now
        ? [run.providerInstanceId]
        : [];
    }),
  ]);
  const target = pickProfileSwitchTarget({
    limited,
    model: thread.modelSelection.model,
    providers,
    excluded,
    settings,
    projectId: thread.projectId,
    now,
  });
  if (target === null) return false;
  const delivered =
    unsentManualContinuationSource({ manualContinuationOfRunId: runId }, records) === undefined;
  yield* threads.dispatch(
    (yield* scheduledFreshRestart({ threadId, runId, instanceId: target.instanceId })) ??
      profileSwitchCommand({
        threadId,
        runId,
        modelSelection: { ...thread.modelSelection, instanceId: target.instanceId },
        text: delivered
          ? profileSwitchPrompt({ from: profileName(limited), to: profileName(target) })
          : "",
      }),
  );
  const pinnedQueued = runs.filter(
    (run) => run.status === "queued" && run.modelSelection.instanceId === limited.instanceId,
  );
  if (pinnedQueued.length === 0) return true;
  const messages = yield* threads.getMessagesById(
    threadId,
    pinnedQueued.map((run) => run.userMessageId),
  );
  yield* Effect.forEach(
    pinnedQueued,
    (run) => {
      const message = messages.get(run.userMessageId);
      if (
        message === undefined ||
        message.delegatedCompletion !== undefined ||
        message.notification !== undefined ||
        message.followsThreadSelection === true
      )
        return Effect.void;
      return threads
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`limit-switch-queue:${threadId}:${runId}:${run.id}`),
          threadId,
          runId: run.id,
          text: message.text,
          modelSelection: { ...run.modelSelection, instanceId: target.instanceId },
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.queued-run-retarget-failed", {
              threadId,
              runId: run.id,
              cause,
            }),
          ),
        );
    },
    { discard: true },
  );
  return true;
});
