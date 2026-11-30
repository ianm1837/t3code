import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import {
  claudeRateLimitEventToUpdate,
  claudeScopedLimitName,
  claudeUsageResponseToLimits,
  readClaudeOverageIncludedModel,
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

const fableWeekly = (usedPercent: number) => ({
  id: "seven_day_fable",
  kind: "weekly",
  label: "Weekly · Fable",
  windowDurationMins: 10080,
  usedPercent,
  resetsAt: "2026-12-02T15:00:00.000Z",
});

describe("Fable weekly window from rate-limit events", () => {
  const event = {
    status: "allowed",
    ...({
      unifiedWindows: {
        seven_day: { utilization: 0.43, resetsAt: 1796223600, status: "allowed" },
        seven_day_overage_included: { utilization: 0.01, resetsAt: 1796223600, status: "allowed" },
      },
    } as object),
  } as const;
  const allowlisted = { overageIncluded: undefined, overageIncludedAllowlisted: "Fable" };

  it("maps seven_day_overage_included to the same window the usage endpoint names", () => {
    const endpointIds = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          ...({
            model_scoped: [{ display_name: "Fable", utilization: 1, resets_at: null }],
          } as object),
        },
      },
    }).limits.windows.map((window) => window.id);

    const update = claudeRateLimitEventToUpdate(event, allowlisted);
    expect(update?.windows.map((window) => window.id)).toEqual(["seven_day", ...endpointIds]);
    expect(update?.windows[1]).toEqual(fableWeekly(1));
    expect(claudeRateLimitEventToUpdate(event, { overageIncluded: "Fable" })?.windows[1]).toEqual(
      fableWeekly(1),
    );
    expect(
      claudeRateLimitEventToUpdate(event, noNames)?.windows.map((window) => window.id),
    ).toEqual(["seven_day"]);
  });

  it("names the window from a stored endpoint reading, so events land on it after a restart", () => {
    const stored = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          seven_day: { utilization: 43, resets_at: "2026-12-02T15:00:00.000Z" },
          ...({
            model_scoped: [{ display_name: "Fable", utilization: 1, resets_at: null }],
          } as object),
        },
      },
    }).limits.windows;
    const overageIncluded = claudeScopedLimitName(stored);
    expect(overageIncluded).toBe("Fable");
    expect(claudeScopedLimitName(stored.filter((window) => window.id === "seven_day"))).toBe(
      undefined,
    );
    expect(claudeRateLimitEventToUpdate(event, { overageIncluded })?.windows[1]).toEqual(
      fableWeekly(1),
    );
  });

  it("keeps a top-level overage event when only the allowlist names the model", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed",
          rateLimitType: "seven_day_overage_included" as never,
          utilization: 0.4,
          resetsAt: 1796223600,
        },
        allowlisted,
      ),
    ).toEqual({ windows: [fableWeekly(40)] });
  });
});

effectIt.layer(NodeServices.layer)("Fable weekly window name", (it) => {
  it.effect("names it from the first model in the shared config's allowlist", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = path.join(yield* fs.makeTempDirectoryScoped(), ".claude.json");
      expect(yield* readClaudeOverageIncludedModel(config)).toBeUndefined();
      yield* fs.writeFileString(
        config,
        JSON.stringify({
          cachedGrowthBookFeatures: {
            tengu_usage_overage_included_models: ["Fable", "Fable 5", "Fable 5.2", "Mythos 5.2"],
          },
        }),
      );
      expect(yield* readClaudeOverageIncludedModel(config)).toBe("Fable");
    }),
  );
});
