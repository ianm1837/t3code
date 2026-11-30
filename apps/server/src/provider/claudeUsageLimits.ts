import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { claudeScopedWindowId } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const WINDOWS: Readonly<
  Record<string, Pick<ServerProviderUsageWindow, "kind" | "label" | "windowDurationMins">>
> = {
  five_hour: { kind: "session", label: "Session", windowDurationMins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
};

/** Reuse probed display names for streamed bucket types so mid-turn updates target the same row. */
const OVERAGE_INCLUDED_EVENT_TYPE = "seven_day_overage_included";

const SpendMoney = Schema.Struct({
  amount_minor: Schema.Natural,
  currency: Schema.NonEmptyString,
  exponent: Schema.Natural,
});
const decodeSpendBudget = Schema.decodeUnknownOption(
  Schema.Struct({ enabled: Schema.Boolean, used: SpendMoney, limit: SpendMoney }),
);
const decodeWeeklyScopedLimit = Schema.decodeUnknownOption(
  Schema.Struct({
    kind: Schema.Literal("weekly_scoped"),
    percent: Schema.Number,
    resets_at: Schema.optional(Schema.NullOr(Schema.String)),
    scope: Schema.Struct({ model: Schema.Struct({ display_name: Schema.String }) }),
  }),
);
const decodeUnifiedWindow = Schema.decodeUnknownOption(
  Schema.Struct({ utilization: Schema.Finite, resetsAt: Schema.optional(Schema.Finite) }),
);

export interface ClaudeScopedLimitNames {
  readonly overageIncluded: string | undefined;
  readonly overageIncludedAllowlisted?: string | undefined;
}

export const makeClaudeScopedLimitNames = Ref.make<ClaudeScopedLimitNames>({
  overageIncluded: undefined,
});

export const claudeOverageIncludedName = (names: ClaudeScopedLimitNames) =>
  names.overageIncluded ?? names.overageIncludedAllowlisted;

const OverageAllowlistConfig = Schema.Struct({
  cachedGrowthBookFeatures: Schema.optional(
    Schema.Struct({
      tengu_usage_overage_included_models: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
});
const decodeOverageAllowlistConfig = Schema.decodeEffect(
  Schema.fromJsonString(OverageAllowlistConfig),
);

export const readClaudeOverageIncludedModel = Effect.fn("readClaudeOverageIncludedModel")(
  function* (accountConfigPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* fs.readFileString(accountConfigPath).pipe(
      Effect.flatMap(decodeOverageAllowlistConfig),
      Effect.orElseSucceed(() => undefined),
    );
    const first = config?.cachedGrowthBookFeatures?.tengu_usage_overage_included_models?.[0];
    return typeof first === "string" && first.trim() ? first.trim() : undefined;
  },
);

export const claudeScopedLimitName = (windows: ReadonlyArray<ServerProviderUsageWindow>) =>
  windows.find((window) => window.id === claudeScopedWindowId(window.label))?.label;

function scopedWindow(
  displayName: string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  return {
    id: claudeScopedWindowId(displayName),
    kind: "weekly",
    label: displayName,
    windowDurationMins: WEEK_MINS,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function percentFromAmounts(used: number | null | undefined, limit: number | null | undefined) {
  if (
    typeof used !== "number" ||
    typeof limit !== "number" ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    used < 0 ||
    limit <= 0
  ) {
    return undefined;
  }
  const percent = (used / limit) * 100;
  return Number.isFinite(percent) ? clampPercent(percent) : undefined;
}

function readSpendPercent(rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>) {
  const spend = Option.getOrUndefined(
    decodeSpendBudget((rateLimits as { readonly spend?: unknown }).spend),
  );
  // Minor-unit ratios require matching currency and scale; spend.percent is rounded.
  if (
    spend?.enabled &&
    spend.used.currency.trim().length > 0 &&
    spend.used.currency.trim() === spend.limit.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
  ) {
    const percent = percentFromAmounts(spend.used.amount_minor, spend.limit.amount_minor);
    if (percent !== undefined) return percent;
  }

  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true) return undefined;
  const percent = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? extra.utilization;
  return typeof percent === "number" && Number.isFinite(percent) && percent >= 0
    ? clampPercent(percent)
    : undefined;
}

/**
 * `model_scoped` shipped in the CLI after the SDK typings we pin, so it is
 * read structurally until the `.d.ts` catches up.
 */
interface ModelScopedWindow {
  readonly display_name: string;
  readonly utilization: number | null;
  readonly resets_at: string | null;
}

function claudeModelScopedFromUsageLimits(limits: unknown): ModelScopedWindow[] {
  return (Array.isArray(limits) ? limits : []).flatMap((raw) =>
    Option.toArray(decodeWeeklyScopedLimit(raw)).map((limit) => ({
      display_name: limit.scope.model.display_name,
      utilization: limit.percent,
      resets_at: limit.resets_at ?? null,
    })),
  );
}

function readModelScoped(rateLimits: object): ReadonlyArray<ModelScopedWindow> {
  const raw = (rateLimits as { readonly model_scoped?: unknown }).model_scoped;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is ModelScopedWindow =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as ModelScopedWindow).display_name === "string",
  );
}

function isoFromEpochSeconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const dt = DateTime.make(value);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function makeWindow(
  id: keyof typeof WINDOWS & string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  const window = WINDOWS[id]!;
  return {
    id,
    ...window,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function makeEventWindow({
  id,
  usedPercent,
  resetsAt,
}: {
  readonly id: keyof typeof WINDOWS & string;
  readonly usedPercent: number;
  readonly resetsAt: string | undefined;
}): ServerProviderUsageWindow {
  const window = makeWindow(id, usedPercent, resetsAt);
  if (resetsAt) return window;
  // Omit duration without a reset so borrowed weekly timestamps do not gain session pace.
  const { windowDurationMins: _, ...withoutDuration } = window;
  return withoutDuration;
}

function readUnifiedWindows({
  info,
  overageIncluded,
}: {
  readonly info: SDKRateLimitInfo;
  readonly overageIncluded: string | undefined;
}): ServerProviderUsageWindow[] {
  const unified = (info as { readonly unifiedWindows?: unknown }).unifiedWindows;
  if (typeof unified !== "object" || unified === null) return [];
  const raw = unified as Record<string, unknown>;
  const windows = Object.keys(WINDOWS).flatMap((id) =>
    Option.toArray(decodeUnifiedWindow(raw[id])).map((window) =>
      makeEventWindow({
        id,
        usedPercent: window.utilization * 100,
        resetsAt: isoFromEpochSeconds(window.resetsAt),
      }),
    ),
  );
  const overage = overageIncluded
    ? Option.getOrUndefined(decodeUnifiedWindow(raw[OVERAGE_INCLUDED_EVENT_TYPE]))
    : undefined;
  return overageIncluded && overage
    ? [
        ...windows,
        scopedWindow(
          overageIncluded,
          overage.utilization * 100,
          isoFromEpochSeconds(overage.resetsAt),
        ),
      ]
    : windows;
}

/** Stream utilization is 0-1. Drop unnamed overage buckets until probed to avoid unreconcilable rows. */
export function claudeRateLimitEventToUpdate(
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
): ProviderUsageLimitsUpdate | undefined {
  const overageIncluded = claudeOverageIncludedName(names);
  const windows = readUnifiedWindows({ info, overageIncluded });
  const type: string | undefined = info.rateLimitType;
  if (type && typeof info.utilization === "number") {
    const usedPercent = info.utilization * 100;
    const resetsAt = isoFromEpochSeconds(info.resetsAt);
    if (type in WINDOWS && !windows.some((window) => window.id === type)) {
      windows.push(makeEventWindow({ id: type, usedPercent, resetsAt }));
    } else if (
      type === OVERAGE_INCLUDED_EVENT_TYPE &&
      overageIncluded &&
      !windows.some((window) => window.id === claudeScopedWindowId(overageIncluded))
    ) {
      windows.push(scopedWindow(overageIncluded, usedPercent, resetsAt));
    }
  }
  return windows.length > 0 ? { windows } : undefined;
}

export function claudeUsageResponseToLimits(input: {
  readonly response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
  readonly checkedAt: string;
}): { readonly limits: ServerProviderUsageLimits; readonly names: ClaudeScopedLimitNames } {
  const { response, checkedAt } = input;
  if (!response.rate_limits_available || !response.rate_limits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason: response.rate_limits_available ? "probeFailed" : "unsupported",
      }),
      names: { overageIncluded: undefined },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const id of Object.keys(WINDOWS)) {
    const window = response.rate_limits[id as "five_hour" | "seven_day"];
    if (!window || typeof window.utilization !== "number") continue;
    windows.push(makeWindow(id, window.utilization, isoFromString(window.resets_at)));
  }
  // An unstarted session has no clock; while the weekly limit is spent, it opens at the weekly reset.
  const session = windows.find((window) => window.id === "five_hour");
  const weekly = windows.find((window) => window.id === "seven_day");
  if (
    session &&
    session.usedPercent === 0 &&
    !session.resetsAt &&
    weekly?.resetsAt &&
    weekly.usedPercent >= 100
  ) {
    const { windowDurationMins: _, ...unstartedSession } = session;
    windows[windows.indexOf(session)] = { ...unstartedSession, resetsAt: weekly.resetsAt };
  }
  // The CLI's overage allowlist currently has one model; events refer to its first entry.
  let overageIncluded: string | undefined;
  for (const entry of readModelScoped(response.rate_limits)) {
    if (typeof entry.utilization !== "number") continue;
    windows.push(
      scopedWindow(entry.display_name, entry.utilization, isoFromString(entry.resets_at)),
    );
    overageIncluded ??= entry.display_name;
  }
  const spendPercent = readSpendPercent(response.rate_limits);
  const extra = response.rate_limits.extra_usage;
  if (spendPercent !== undefined) {
    windows.push({
      id: "monthly_spend",
      kind: "monthly",
      label: "Monthly spend",
      usedPercent: spendPercent,
    });
  }
  return {
    limits: {
      ...makeUsageLimits({ checkedAt, windows }),
      ...(extra?.is_enabled && extra.monthly_limit === 0 ? { zeroSpendCap: true } : {}),
    },
    names: { overageIncluded },
  };
}

const OauthUsageWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.NullOr(Schema.String),
});

export const ClaudeOauthUsage = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(OauthUsageWindow)),
  seven_day: Schema.optional(Schema.NullOr(OauthUsageWindow)),
  spend: Schema.optional(Schema.Unknown),
  extra_usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        is_enabled: Schema.Boolean,
        monthly_limit: Schema.NullOr(Schema.Number),
        used_credits: Schema.NullOr(Schema.Number),
        utilization: Schema.NullOr(Schema.Number),
      }),
    ),
  ),
  limits: Schema.optional(Schema.Unknown),
  cedar_ember: Schema.optional(Schema.Unknown),
});

export function claudeOauthUsageToLimits({
  usage,
  checkedAt,
}: {
  readonly usage: typeof ClaudeOauthUsage.Type;
  readonly checkedAt: string;
}) {
  const rateLimits = {
    five_hour: usage.five_hour ?? null,
    seven_day: usage.seven_day ?? null,
    model_scoped: claudeModelScopedFromUsageLimits(usage.limits),
    spend: usage.spend,
    extra_usage: usage.extra_usage ?? null,
  };
  return claudeUsageResponseToLimits({
    checkedAt,
    response: { rate_limits_available: true, rate_limits: rateLimits },
  });
}
