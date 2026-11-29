import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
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
import * as Clock from "effect/Clock";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

import {
  applyUsageLimitsUpdate,
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

export const CLAUDE_LOGIN_RECHECK_MS = 30 * 60 * 1000;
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

// The SDK does not yet type the spend budget returned by `get_usage`.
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

export function claudeReadingAsOf({
  checkedAt,
  now,
  timeZone,
}: {
  readonly checkedAt: string;
  readonly now: number;
  readonly timeZone?: string;
}): string {
  const day = new Intl.DateTimeFormat("en-US", { dateStyle: "short", timeZone });
  const sameDay = day.format(Date.parse(checkedAt)) === day.format(now);
  return new Intl.DateTimeFormat("en-US", {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  })
    .format(Date.parse(checkedAt))
    .replace(/\u202f/g, " ");
}

const StoredLoginReading = Schema.Struct({
  ...ServerProviderUsageLimits.fields,
  windowsReadAt: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
type StoredLoginReading = typeof StoredLoginReading.Type;
const decodeStoredReading = Schema.decodeEffect(Schema.fromJsonString(StoredLoginReading));
const encodeStoredReading = Schema.encodeEffect(Schema.fromJsonString(StoredLoginReading));

const earliest = (times: ReadonlyArray<string>) =>
  times.reduce((first, time) => (Date.parse(time) < Date.parse(first) ? time : first));

const liveReading = ({
  stored,
  now,
  credentialFingerprint,
}: {
  readonly stored: StoredLoginReading | undefined;
  readonly now: number;
  readonly credentialFingerprint: string | undefined;
}): StoredLoginReading | undefined => {
  if (stored === undefined) return undefined;
  if (
    credentialFingerprint !== undefined &&
    stored.credentialFingerprint !== undefined &&
    stored.credentialFingerprint !== credentialFingerprint
  ) {
    return undefined;
  }
  const windows = stored.windows.filter(
    (window) => window.resetsAt === undefined || Date.parse(window.resetsAt) > now,
  );
  if (windows.length === 0) return undefined;
  const windowsReadAt = Object.fromEntries(
    windows.map((window) => [window.id, stored.windowsReadAt?.[window.id] ?? stored.checkedAt]),
  );
  return {
    ...stored,
    windows,
    windowsReadAt,
    checkedAt: earliest(Object.values(windowsReadAt)),
  };
};

const publicReading = ({ windowsReadAt: _windowsReadAt, ...limits }: StoredLoginReading) =>
  limits satisfies ServerProviderUsageLimits;

export interface ClaudeLoginReadingAttempt {
  readonly update: ProviderUsageLimitsUpdate | undefined;
  readonly retryAfterMs: number | undefined;
}

interface SharedLoginReading {
  readonly reading: SynchronizedRef.SynchronizedRef<StoredLoginReading | undefined>;
  readonly nextAttemptAt: SynchronizedRef.SynchronizedRef<number>;
}

const sharedReadingsLock = Semaphore.makeUnsafe(1);
const sharedReadings = new Map<string, SharedLoginReading>();

export const makeClaudeLoginUsageLimits = Effect.fn("makeClaudeLoginUsageLimits")(function* (
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { reading, nextAttemptAt } = yield* sharedReadingsLock.withPermits(1)(
    Effect.gen(function* () {
      const existing = sharedReadings.get(file);
      if (existing) return existing;
      const stored = yield* fs.readFileString(file).pipe(
        Effect.flatMap(decodeStoredReading),
        Effect.orElseSucceed(() => undefined),
      );
      const created = {
        reading: yield* SynchronizedRef.make<StoredLoginReading | undefined>(stored),
        nextAttemptAt: yield* SynchronizedRef.make(0),
      };
      sharedReadings.set(file, created);
      return created;
    }),
  );
  const save = (limits: StoredLoginReading) =>
    encodeStoredReading(limits).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.ignore({ log: true }),
    );
  const record = ({
    update,
    credentialFingerprint,
  }: {
    readonly update: ProviderUsageLimitsUpdate & { readonly checkedAt: string };
    readonly credentialFingerprint: string | undefined;
  }) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        SynchronizedRef.updateEffect(reading, (saved) => {
          const live = liveReading({ stored: saved, now, credentialFingerprint });
          const merged =
            applyUsageLimitsUpdate({
              previous: live
                ? publicReading(live)
                : makeUsageLimits({ checkedAt: update.checkedAt, windows: [] }),
              update,
              checkedAt: update.checkedAt,
            }) ?? makeUsageLimits({ checkedAt: update.checkedAt, windows: [] });
          const windowsReadAt = {
            ...live?.windowsReadAt,
            ...Object.fromEntries(update.windows.map((window) => [window.id, update.checkedAt])),
          };
          const fingerprint = credentialFingerprint ?? live?.credentialFingerprint;
          const next: StoredLoginReading = {
            ...merged,
            checkedAt: update.checkedAt,
            windowsReadAt,
            ...(fingerprint ? { credentialFingerprint: fingerprint } : {}),
          };
          return save(next).pipe(Effect.as(next));
        }),
      ),
    );
  const current = ({
    credentialFingerprint,
  }: {
    readonly credentialFingerprint: string | undefined;
  }) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      SynchronizedRef.get(reading).pipe(
        Effect.map((stored) => {
          const live = liveReading({ stored, now, credentialFingerprint });
          return live ? publicReading(live) : undefined;
        }),
      ),
    );
  const refreshIfStale = ({
    read,
    credentialFingerprint,
  }: {
    readonly read: Effect.Effect<ClaudeLoginReadingAttempt | undefined>;
    readonly credentialFingerprint: string | undefined;
  }) =>
    SynchronizedRef.modifyEffect(nextAttemptAt, (allowedAt) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const limits = yield* current({ credentialFingerprint });
        const fresh =
          limits !== undefined && now - Date.parse(limits.checkedAt) < CLAUDE_LOGIN_RECHECK_MS;
        if (fresh || now < allowedAt) return [undefined, allowedAt] as const;
        const attempt = yield* read;
        if (attempt === undefined) return [undefined, allowedAt] as const;
        const retryAt = now + Math.max(CLAUDE_LOGIN_RECHECK_MS, attempt.retryAfterMs ?? 0);
        if (attempt.update === undefined) return [undefined, retryAt] as const;
        const update = {
          ...attempt.update,
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        };
        yield* record({ update, credentialFingerprint });
        return [update, retryAt] as const;
      }),
    );
  return { record, current, refreshIfStale };
});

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

export function claudeModelScopedFromUsageLimits(limits: unknown): ModelScopedWindow[] {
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

const UNIFIED_HEADER_WINDOWS = { "5h": "five_hour", "7d": "seven_day" } as const;
const OVERAGE_INCLUDED_HEADER = "7d_oi";

const readHeaderWindow = ({
  headers,
  suffix,
}: {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly suffix: string;
}) => {
  const utilization = Number(headers[`anthropic-ratelimit-unified-${suffix}-utilization`] ?? NaN);
  if (!Number.isFinite(utilization)) return undefined;
  const reset = Number(headers[`anthropic-ratelimit-unified-${suffix}-reset`] ?? NaN);
  return { usedPercent: utilization * 100, resetsAt: isoFromEpochSeconds(reset) };
};

export function claudeRateLimitHeadersToUpdate({
  headers,
  overageIncluded,
}: {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly overageIncluded: string | undefined;
}): ProviderUsageLimitsUpdate | undefined {
  const windows = Object.entries(UNIFIED_HEADER_WINDOWS).flatMap(([suffix, id]) => {
    const window = readHeaderWindow({ headers, suffix });
    return window ? [makeWindow(id, window.usedPercent, window.resetsAt)] : [];
  });
  const overage = overageIncluded
    ? readHeaderWindow({ headers, suffix: OVERAGE_INCLUDED_HEADER })
    : undefined;
  if (overageIncluded && overage) {
    windows.push(scopedWindow(overageIncluded, overage.usedPercent, overage.resetsAt));
  }
  return windows.length > 0 ? { windows } : undefined;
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
      !windows.some((window) => window.id === scopedWindowId(overageIncluded))
    ) {
      windows.push(scopedWindow(overageIncluded, usedPercent, resetsAt));
    }
  }
  return windows.length > 0 ? { windows } : undefined;
}

/** get_usage percentages are already 0-100. */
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

export const recordClaudeUsageResponse = (
  namesRef: Ref.Ref<ClaudeScopedLimitNames>,
  input: Parameters<typeof claudeUsageResponseToLimits>[0],
): Effect.Effect<ServerProviderUsageLimits> => {
  const { limits, names } = claudeUsageResponseToLimits(input);
  return Ref.update(namesRef, (previous) => ({
    ...previous,
    overageIncluded: names.overageIncluded,
  })).pipe(Effect.as(limits));
};
