import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import {
  claudeRateLimitHeadersToUpdate,
  claudeRateLimitEventToUpdate,
  claudeReadingAsOf,
  claudeUsageResponseToLimits,
  makeClaudeLoginUsageLimits,
} from "./claudeUsageLimits.ts";

const checkedAt = "2026-07-18T10:00:00.000Z";
const noNames = { overageIncluded: undefined } as const;

describe("claudeUsageResponseToLimits", () => {
  it("maps the session, weekly, and model-scoped weekly windows", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 54, resets_at: "2026-07-18T14:39:00Z" },
            seven_day: { utilization: 18.4, resets_at: "2026-07-24T08:59:00+00:00" },
            seven_day_opus: { utilization: 3, resets_at: null },
            ...({
              model_scoped: [
                { display_name: "Fable", utilization: 73, resets_at: "2026-07-24T08:59:00Z" },
                { display_name: "Ghost", utilization: null, resets_at: null },
              ],
            } as object),
            extra_usage: {
              is_enabled: false,
              monthly_limit: null,
              used_credits: null,
              utilization: null,
            },
          },
        },
      }),
    ).toEqual({
      names: { overageIncluded: "Fable" },
      limits: {
        checkedAt,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 54,
            windowDurationMins: 300,
            resetsAt: "2026-07-18T14:39:00.000Z",
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 18.4,
            windowDurationMins: 10080,
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Weekly · Fable",
            usedPercent: 73,
            windowDurationMins: 10080,
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
        ],
      },
    });
  });

  it("names the overage-included bucket only from a scoped entry that drew a row", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            ...({
              model_scoped: [
                { display_name: "Ghost", utilization: null, resets_at: null },
                { display_name: "Fable", utilization: 5, resets_at: null },
              ],
            } as object),
          },
        },
      }).names,
    ).toEqual({ overageIncluded: "Fable" });
  });

  it("skips a window the endpoint reports without a utilization", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: null, resets_at: null },
            seven_day: { utilization: 250, resets_at: null },
          },
        },
      }).limits.windows,
    ).toEqual([
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 100,
        windowDurationMins: 10080,
      },
    ]);
  });

  const enterpriseResponse = {
    rate_limits_available: true,
    rate_limits: {
      five_hour: null,
      seven_day: null,
      spend: {
        enabled: true,
        used: { amount_minor: 4_631, currency: "USD", exponent: 2 },
        limit: { amount_minor: 50_000, currency: "USD", exponent: 2 },
        percent: 9,
      },
      extra_usage: {
        is_enabled: true,
        used_credits: 4_631,
        monthly_limit: 50_000,
        utilization: 9.261999999999999,
        currency: "USD",
        decimal_places: 2,
      },
    },
  };
  const monthlyWindow = {
    id: "monthly_spend",
    kind: "monthly",
    label: "Monthly spend",
    usedPercent: expect.closeTo(9.262, 10),
  };

  it("maps the captured Enterprise budget precisely, preferring spend beside rolling windows", () => {
    expect(claudeUsageResponseToLimits({ checkedAt, response: enterpriseResponse }).limits).toEqual(
      {
        checkedAt,
        windows: [monthlyWindow],
      },
    );
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...enterpriseResponse.rate_limits,
        five_hour: { utilization: 12, resets_at: null },
        extra_usage: {
          ...enterpriseResponse.rate_limits.extra_usage,
          used_credits: 30_000,
          utilization: 60,
        },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 12,
        windowDurationMins: 300,
      },
      monthlyWindow,
    ]);
  });

  it("falls back to enabled extra usage amounts or utilization when spend is unusable", () => {
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...enterpriseResponse.rate_limits,
        spend: {
          ...enterpriseResponse.rate_limits.spend,
          enabled: false,
          used: { amount_minor: 30_000, currency: "USD", exponent: 2 },
        },
        extra_usage: { ...enterpriseResponse.rate_limits.extra_usage, utilization: 9 },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([
      monthlyWindow,
    ]);
    const utilizationOnly = {
      ...response,
      rate_limits: {
        ...response.rate_limits,
        spend: { enabled: true, used: null, limit: null, percent: 9 },
        extra_usage: {
          ...enterpriseResponse.rate_limits.extra_usage,
          used_credits: null,
          monthly_limit: null,
        },
      },
    };
    expect(
      claudeUsageResponseToLimits({ checkedAt, response: utilizationOnly }).limits.windows,
    ).toEqual([monthlyWindow]);
  });

  it("flags a $0 cap instead of reporting a monthly window", () => {
    const response = {
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: null,
        extra_usage: { is_enabled: true, used_credits: 0, monthly_limit: 0, utilization: null },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits).toEqual({
      checkedAt,
      windows: [],
      zeroSpendCap: true,
    });
  });

  it("omits disabled budgets and refuses invalid money without an enabled fallback", () => {
    const rateLimits = enterpriseResponse.rate_limits;
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...rateLimits,
        spend: { ...rateLimits.spend, enabled: false },
        extra_usage: { ...rateLimits.extra_usage, is_enabled: false },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([]);
    response.rate_limits.spend = {
      ...rateLimits.spend,
      limit: { ...rateLimits.spend.limit, currency: "EUR" },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([]);
    response.rate_limits.spend = {
      ...rateLimits.spend,
      limit: { ...rateLimits.spend.limit, amount_minor: 0 },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([]);
  });
});

describe("claudeRateLimitEventToUpdate", () => {
  it("scales the 0–1 utilization and epoch-second reset onto the probe's window id", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed_warning",
          rateLimitType: "seven_day",
          utilization: 0.85,
          resetsAt: 1_784_000_000,
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 85,
          windowDurationMins: 10080,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
      ],
    });
  });

  it("reads both windows from the unified block, even without a top-level utilization", () => {
    const session = {
      id: "five_hour",
      kind: "session",
      label: "Session",
      windowDurationMins: 300,
      usedPercent: 82,
      resetsAt: "2026-10-30T01:30:00.000Z",
    };
    const weekly = {
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      windowDurationMins: 10080,
      usedPercent: 11,
      resetsAt: "2026-11-05T12:20:00.000Z",
    };
    const unifiedWindows = {
      five_hour: { utilization: 0.82, resetsAt: 1_793_323_800, status: "allowed" },
      seven_day: { utilization: 0.11, resetsAt: 1_793_881_200, status: "allowed" },
    };
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed",
          rateLimitType: "five_hour",
          resetsAt: 1_793_323_800,
          ...({ unifiedWindows } as object),
        },
        noNames,
      ),
    ).toEqual({ windows: [session, weekly] });
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed_warning",
          rateLimitType: "seven_day",
          utilization: 0.93,
          resetsAt: 1_793_881_200,
          ...({
            unifiedWindows: {
              five_hour: { utilization: 0.71, resetsAt: 1_793_323_800 },
              seven_day: { utilization: 0.93, resetsAt: 1_793_881_200 },
            },
          } as object),
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        { ...session, usedPercent: 71 },
        { ...weekly, usedPercent: 93 },
      ],
    });
  });

  it("lands the streamed overage-included bucket on the row the probe named", () => {
    const event = {
      status: "allowed",
      rateLimitType: "seven_day_overage_included" as never,
      utilization: 0.4,
    } as const;
    expect(claudeRateLimitEventToUpdate(event, noNames)).toBeUndefined();
    expect(claudeRateLimitEventToUpdate(event, { overageIncluded: "Fable" })).toEqual({
      windows: [
        {
          id: "seven_day_fable",
          kind: "weekly",
          label: "Weekly · Fable",
          usedPercent: 40,
          windowDurationMins: 10080,
        },
      ],
    });
  });
});

effectIt.layer(NodeServices.layer)("makeClaudeLoginUsageLimits", (it) => {
  const session = { id: "five_hour", kind: "session", label: "Session", usedPercent: 90 } as const;

  it.effect("holds only what live events reported, across a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fs.makeTempDirectoryScoped(), "login.json");
      const login = yield* makeClaudeLoginUsageLimits(file);
      expect(yield* login.current).toBeUndefined();
      const event = claudeRateLimitEventToUpdate(
        {
          status: "allowed",
          rateLimitType: "five_hour",
          ...({
            unifiedWindows: {
              five_hour: { utilization: 0.82, resetsAt: 1_793_323_800 },
              seven_day: { utilization: 0.11, resetsAt: 1_793_881_200 },
            },
          } as object),
        },
        noNames,
      )!;
      yield* login.record({ ...event, checkedAt });
      yield* login.record({ checkedAt: "2026-07-18T10:05:00.000Z", windows: [session] });
      const reading = {
        checkedAt: "2026-07-18T10:05:00.000Z",
        windows: [{ ...event.windows[0], usedPercent: 90 }, event.windows[1]],
      };
      expect(yield* login.current).toEqual(reading);
      expect(yield* (yield* makeClaudeLoginUsageLimits(file)).current).toEqual(reading);
    }),
  );

  it.effect("drops windows whose reset has passed, also after a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fs.makeTempDirectoryScoped(), "login.json");
      const login = yield* makeClaudeLoginUsageLimits(file);
      const weekly = {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 7,
        resetsAt: "1970-01-03T00:00:00.000Z",
      } as const;
      const sessionWindow = { ...session, resetsAt: "1970-01-01T05:00:00.000Z" } as const;
      yield* login.record({
        checkedAt: "1970-01-01T00:00:00.000Z",
        windows: [sessionWindow, weekly],
      });

      yield* TestClock.setTime(Date.parse("1970-01-01T06:00:00.000Z"));
      expect((yield* login.current)?.windows).toEqual([weekly]);
      expect((yield* (yield* makeClaudeLoginUsageLimits(file)).current)?.windows).toEqual([weekly]);

      yield* TestClock.setTime(Date.parse("1970-01-03T00:00:00.000Z"));
      expect(yield* login.current).toBeUndefined();
      expect(yield* (yield* makeClaudeLoginUsageLimits(file)).current).toBeUndefined();
    }),
  );

  it.effect("takes a missing or old reading at most once per 30 minutes per login", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fs.makeTempDirectoryScoped(), "login.json");
      const login = yield* makeClaudeLoginUsageLimits(file);
      const reads = yield* Ref.make(0);
      const answer = yield* Ref.make<{ retryAfterMs: number | undefined } | undefined>({
        retryAfterMs: undefined,
      });
      const read = Ref.update(reads, (count) => count + 1).pipe(
        Effect.andThen(Ref.get(answer)),
        Effect.map((attempt) =>
          attempt === undefined
            ? undefined
            : {
                update: attempt.retryAfterMs === undefined ? { windows: [session] } : undefined,
                retryAfterMs: attempt.retryAfterMs,
              },
        ),
      );
      const minutes = (count: number) => TestClock.adjust(`${count} minutes`);

      yield* TestClock.setTime(Date.parse("1970-01-02T00:00:00.000Z"));
      expect(yield* login.refreshIfStale(read)).toEqual({
        checkedAt: "1970-01-02T00:00:00.000Z",
        windows: [session],
      });
      expect(yield* login.current).toEqual({
        checkedAt: "1970-01-02T00:00:00.000Z",
        windows: [session],
      });
      yield* minutes(29);
      expect(yield* login.refreshIfStale(read)).toBeUndefined();
      expect(yield* Ref.get(reads)).toBe(1);

      yield* minutes(2);
      yield* Ref.set(answer, { retryAfterMs: 2 * 60 * 60 * 1000 });
      expect(yield* login.refreshIfStale(read)).toBeUndefined();
      expect(yield* Ref.get(reads)).toBe(2);
      yield* minutes(90);
      expect(yield* login.refreshIfStale(read)).toBeUndefined();
      expect(yield* Ref.get(reads)).toBe(2);

      yield* minutes(31);
      yield* Ref.set(answer, undefined);
      expect(yield* login.refreshIfStale(read)).toBeUndefined();
      expect(yield* login.refreshIfStale(read)).toBeUndefined();
      expect(yield* Ref.get(reads)).toBe(4);

      yield* Ref.set(answer, { retryAfterMs: undefined });
      expect((yield* login.refreshIfStale(read))?.checkedAt).toBe("1970-01-02T02:32:00.000Z");
      expect((yield* login.current)?.checkedAt).toBe("1970-01-02T02:32:00.000Z");
      expect(yield* Ref.get(reads)).toBe(5);
    }),
  );

  it.effect("starts empty from an unreadable file and keeps recording when it cannot save", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      for (const contents of ["not json", '{"checkedAt":1,"windows":[]}']) {
        const file = path.join(directory, "login.json");
        yield* fs.writeFileString(file, contents);
        expect(yield* (yield* makeClaudeLoginUsageLimits(file)).current).toBeUndefined();
      }
      const blocker = path.join(directory, "blocker");
      yield* fs.writeFileString(blocker, "");
      const unsaved = yield* makeClaudeLoginUsageLimits(path.join(blocker, "login.json"));
      yield* unsaved.record({ checkedAt, windows: [session] });
      expect(yield* unsaved.current).toEqual({ checkedAt, windows: [session] });
    }),
  );
});

describe("claudeRateLimitHeadersToUpdate", () => {
  it("reads the unified 5h and 7d windows from message response headers", () => {
    expect(
      claudeRateLimitHeadersToUpdate({
        "anthropic-ratelimit-unified-5h-utilization": "0.25",
        "anthropic-ratelimit-unified-5h-reset": "1796223600",
        "anthropic-ratelimit-unified-7d-utilization": "0.48",
        "anthropic-ratelimit-unified-status": "allowed",
      }),
    ).toEqual({
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          windowDurationMins: 300,
          usedPercent: 25,
          resetsAt: "2026-12-02T15:00:00.000Z",
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          windowDurationMins: 10080,
          usedPercent: 48,
        },
      ],
    });
    expect(
      claudeRateLimitHeadersToUpdate({ "anthropic-ratelimit-unified-status": "allowed" }),
    ).toBe(undefined);
  });
});

describe("claudeReadingAsOf", () => {
  it("shows the time for a reading from today and adds the date otherwise", () => {
    const at = (iso: string) => Date.parse(iso);
    expect(
      claudeReadingAsOf({
        checkedAt: "2026-11-05T14:10:00.000Z",
        now: at("2026-11-05T18:00:00.000Z"),
        timeZone: "UTC",
      }),
    ).toBe("2:10 PM");
    expect(
      claudeReadingAsOf({
        checkedAt: "2026-11-05T14:10:00.000Z",
        now: at("2026-11-06T09:00:00.000Z"),
        timeZone: "UTC",
      }),
    ).toBe("Nov 5, 2:10 PM");
    expect(
      claudeReadingAsOf({
        checkedAt: "2026-11-05T23:30:00.000Z",
        now: at("2026-11-06T00:10:00.000Z"),
        timeZone: "America/New_York",
      }),
    ).toBe("6:30 PM");
  });
});
