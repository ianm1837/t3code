import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import { paceOf, paceRemainingPercent } from "@t3tools/shared/usageLimits";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import {
  type ClaudeScopedLimitNames,
  claudeRateLimitHeadersToUpdate,
  claudeRateLimitEventToUpdate,
  claudeReadingAsOf,
  claudeUsageResponseToLimits,
  makeClaudeLoginUsageLimits,
  readClaudeOverageIncludedModel,
  recordClaudeUsageResponse,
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
            label: "Fable",
            usedPercent: 73,
            windowDurationMins: 10080,
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
        ],
      },
    });
  });

  it("gives an unstarted session the weekly reset while the weekly limit is spent", () => {
    const windows = (fiveHourUtilization: number, fiveHourResetsAt: string | null = null) =>
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: fiveHourUtilization, resets_at: fiveHourResetsAt },
            seven_day: { utilization: 100, resets_at: "2026-07-24T08:59:00Z" },
          },
        },
      }).limits.windows;

    const unstartedSession = windows(0)[0]!;
    expect(unstartedSession).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 0,
      resetsAt: "2026-07-24T08:59:00.000Z",
    });
    for (const now of [
      Date.parse("2026-07-20T08:59:00.000Z"),
      Date.parse("2026-07-24T06:59:00.000Z"),
    ]) {
      expect(paceOf(unstartedSession, now)).toBeNull();
      expect(paceRemainingPercent(unstartedSession, now)).toBeNull();
    }
    expect(windows(12)[0]).not.toHaveProperty("resetsAt");
    expect(windows(0, "2026-07-18T14:39:00Z")[0]).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 0,
      windowDurationMins: 300,
      resetsAt: "2026-07-18T14:39:00.000Z",
    });
  });

  it("leaves an unstarted session without a reset while weekly usage remains", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 0, resets_at: null },
            seven_day: { utilization: 99, resets_at: "2026-07-24T08:59:00Z" },
          },
        },
      }).limits.windows[0],
    ).not.toHaveProperty("resetsAt");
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

  it("omits window duration without a reset so borrowed weekly resets stay unpaced while real sessions keep pace", () => {
    const borrowed = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 0, resets_at: null },
          seven_day: { utilization: 100, resets_at: "2026-07-24T08:59:00Z" },
        },
      },
    }).limits;

    const noResetUpdate = claudeRateLimitEventToUpdate(
      { status: "rejected", rateLimitType: "five_hour", utilization: 0.12 },
      noNames,
    )!;
    expect(noResetUpdate.windows[0]).not.toHaveProperty("windowDurationMins");

    const afterBorrowedEvent = applyUsageLimitsUpdate({
      previous: borrowed,
      update: noResetUpdate,
      checkedAt: "2026-07-18T10:05:00.000Z",
    })!;
    const borrowedSession = afterBorrowedEvent.windows[0]!;
    expect(borrowedSession).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 12,
      resetsAt: "2026-07-24T08:59:00.000Z",
    });
    const twoHoursBeforeWeekly = Date.parse("2026-07-24T06:59:00.000Z");
    expect(paceOf(borrowedSession, twoHoursBeforeWeekly)).toBeNull();
    expect(paceRemainingPercent(borrowedSession, twoHoursBeforeWeekly)).toBeNull();

    const realResetUpdate = claudeRateLimitEventToUpdate(
      {
        status: "allowed",
        rateLimitType: "five_hour",
        utilization: 0.1,
        resetsAt: Math.floor(Date.parse("2026-07-24T13:59:00.000Z") / 1000),
      },
      noNames,
    )!;
    const restoredSession = applyUsageLimitsUpdate({
      previous: afterBorrowedEvent,
      update: realResetUpdate,
      checkedAt: "2026-07-24T09:05:00.000Z",
    })!.windows[0]!;
    expect(restoredSession).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 10,
      windowDurationMins: 300,
      resetsAt: "2026-07-24T13:59:00.000Z",
    });
    expect(paceRemainingPercent(restoredSession, Date.parse("2026-07-24T11:59:00.000Z"))).toBe(40);

    const started = claudeUsageResponseToLimits({
      checkedAt,
      response: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 20, resets_at: "2026-07-18T14:39:00Z" },
          seven_day: { utilization: 50, resets_at: "2026-07-24T08:59:00Z" },
        },
      },
    }).limits;
    const startedSession = applyUsageLimitsUpdate({
      previous: started,
      update: claudeRateLimitEventToUpdate(
        { status: "allowed", rateLimitType: "five_hour", utilization: 0.35 },
        noNames,
      )!,
      checkedAt: "2026-07-18T10:39:00.000Z",
    })!.windows[0]!;
    expect(startedSession).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 35,
      windowDurationMins: 300,
      resetsAt: "2026-07-18T14:39:00.000Z",
    });
    expect(paceRemainingPercent(startedSession, Date.parse("2026-07-18T12:39:00.000Z"))).toBe(40);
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
});

const anyAccount = { credentialFingerprint: undefined } as const;

const loginFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(yield* fs.makeTempDirectoryScoped(), "login.json");
});

const reloaded = Effect.fn("reloaded")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const copy = path.join(yield* fs.makeTempDirectoryScoped(), "login.json");
  yield* fs.copyFile(file, copy);
  return yield* makeClaudeLoginUsageLimits(copy);
});

effectIt.layer(NodeServices.layer)("makeClaudeLoginUsageLimits", (it) => {
  const session = { id: "five_hour", kind: "session", label: "Session", usedPercent: 90 } as const;
  const weekly = { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 40 } as const;
  const fable = {
    id: "seven_day_fable",
    kind: "weekly",
    label: "Weekly · Fable",
    usedPercent: 3,
  } as const;

  it.effect("holds only what live events reported, across a restart", () =>
    Effect.gen(function* () {
      const file = yield* loginFile;
      const login = yield* makeClaudeLoginUsageLimits(file);
      expect(yield* login.current(anyAccount)).toBeUndefined();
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
      yield* login.record({ update: { ...event, checkedAt }, credentialFingerprint: undefined });
      yield* login.record({
        update: { checkedAt: "2026-07-18T10:05:00.000Z", windows: [session] },
        credentialFingerprint: undefined,
      });
      const reading = {
        checkedAt,
        windows: [{ ...event.windows[0], usedPercent: 90 }, event.windows[1]],
      };
      expect(yield* login.current(anyAccount)).toEqual(reading);
      expect(yield* (yield* reloaded(file)).current(anyAccount)).toEqual(reading);
    }),
  );

  it.effect("drops windows whose reset has passed, also after a restart", () =>
    Effect.gen(function* () {
      const file = yield* loginFile;
      const login = yield* makeClaudeLoginUsageLimits(file);
      const resetting = { ...weekly, resetsAt: "1970-01-03T00:00:00.000Z" } as const;
      const sessionWindow = { ...session, resetsAt: "1970-01-01T05:00:00.000Z" } as const;
      yield* login.record({
        update: { checkedAt: "1970-01-01T00:00:00.000Z", windows: [sessionWindow, resetting] },
        credentialFingerprint: undefined,
      });

      yield* TestClock.setTime(Date.parse("1970-01-01T06:00:00.000Z"));
      expect((yield* login.current(anyAccount))?.windows).toEqual([resetting]);
      expect((yield* (yield* reloaded(file)).current(anyAccount))?.windows).toEqual([resetting]);

      yield* TestClock.setTime(Date.parse("1970-01-03T00:00:00.000Z"));
      expect(yield* login.current(anyAccount)).toBeUndefined();
      expect(yield* (yield* reloaded(file)).current(anyAccount)).toBeUndefined();
    }),
  );

  it.effect("drops a reading taken for another account", () =>
    Effect.gen(function* () {
      const file = yield* loginFile;
      const login = yield* makeClaudeLoginUsageLimits(file);
      yield* TestClock.setTime(Date.parse("1970-01-02T00:00:00.000Z"));
      yield* login.record({
        update: { checkedAt: "1970-01-02T00:00:00.000Z", windows: [session, fable] },
        credentialFingerprint: "account-a",
      });
      expect((yield* login.current({ credentialFingerprint: "account-a" }))?.windows).toEqual([
        session,
        fable,
      ]);
      expect(yield* login.current({ credentialFingerprint: "account-b" })).toBeUndefined();
      expect(
        yield* (yield* reloaded(file)).current({ credentialFingerprint: "account-b" }),
      ).toBeUndefined();

      const reads = yield* Ref.make(0);
      const read = Ref.update(reads, (count) => count + 1).pipe(
        Effect.as({ update: { windows: [weekly] }, retryAfterMs: undefined }),
      );
      yield* login.refreshIfStale({ read, credentialFingerprint: "account-b" });
      expect(yield* Ref.get(reads)).toBe(1);
      expect(yield* login.current({ credentialFingerprint: "account-b" })).toEqual({
        checkedAt: "1970-01-02T00:00:00.000Z",
        windows: [weekly],
        credentialFingerprint: "account-b",
      });
      expect(yield* login.current({ credentialFingerprint: "account-a" })).toBeUndefined();
    }),
  );

  it.effect(
    "keeps windows a header reading missed at their own reading time until they reset",
    () =>
      Effect.gen(function* () {
        const file = yield* loginFile;
        const login = yield* makeClaudeLoginUsageLimits(file);
        const fableUntil = { ...fable, resetsAt: "1970-01-05T00:00:00.000Z" } as const;
        yield* TestClock.setTime(Date.parse("1970-01-02T00:00:00.000Z"));
        yield* login.record({
          update: { checkedAt: "1970-01-02T00:00:00.000Z", windows: [weekly, fableUntil] },
          credentialFingerprint: undefined,
        });
        yield* TestClock.adjust("40 minutes");
        const read = Effect.succeed({
          update: { windows: [{ ...weekly, usedPercent: 55 }] },
          retryAfterMs: undefined,
        });
        yield* login.refreshIfStale({ read, credentialFingerprint: undefined });

        expect(yield* login.current(anyAccount)).toEqual({
          checkedAt: "1970-01-02T00:00:00.000Z",
          windows: [{ ...weekly, usedPercent: 55 }, fableUntil],
        });
        yield* TestClock.setTime(Date.parse("1970-01-05T00:00:00.000Z"));
        expect((yield* login.current(anyAccount))?.windows).toEqual([
          { ...weekly, usedPercent: 55 },
        ]);
        expect((yield* login.current(anyAccount))?.checkedAt).toBe("1970-01-02T00:40:00.000Z");
      }),
  );

  it.effect("takes a missing or old reading at most once per 30 minutes per login", () =>
    Effect.gen(function* () {
      const file = yield* loginFile;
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
      const refresh = (store = login) =>
        store.refreshIfStale({ read, credentialFingerprint: undefined });
      const minutes = (count: number) => TestClock.adjust(`${count} minutes`);

      yield* TestClock.setTime(Date.parse("1970-01-02T00:00:00.000Z"));
      expect(yield* refresh()).toEqual({
        checkedAt: "1970-01-02T00:00:00.000Z",
        windows: [session],
      });
      yield* minutes(29);
      expect(yield* refresh()).toBeUndefined();
      expect(yield* Ref.get(reads)).toBe(1);

      yield* minutes(2);
      yield* Ref.set(answer, { retryAfterMs: 2 * 60 * 60 * 1000 });
      expect(yield* refresh()).toBeUndefined();
      expect(yield* Ref.get(reads)).toBe(2);
      yield* minutes(90);
      expect(yield* refresh(yield* makeClaudeLoginUsageLimits(file))).toBeUndefined();
      expect(yield* Ref.get(reads)).toBe(2);

      yield* minutes(31);
      yield* Ref.set(answer, undefined);
      expect(yield* refresh()).toBeUndefined();
      expect(yield* refresh()).toBeUndefined();
      expect(yield* Ref.get(reads)).toBe(4);

      yield* Ref.set(answer, { retryAfterMs: undefined });
      expect((yield* refresh())?.checkedAt).toBe("1970-01-02T02:32:00.000Z");
      expect((yield* login.current(anyAccount))?.checkedAt).toBe("1970-01-02T02:32:00.000Z");
      expect(yield* Ref.get(reads)).toBe(5);
    }),
  );

  it.effect("starts empty from an unreadable file and keeps recording when it cannot save", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      for (const [name, contents] of [
        ["bad.json", "not json"],
        ["wrong.json", '{"checkedAt":1,"windows":[]}'],
      ] as const) {
        const file = path.join(directory, name);
        yield* fs.writeFileString(file, contents);
        expect(
          yield* (yield* makeClaudeLoginUsageLimits(file)).current(anyAccount),
        ).toBeUndefined();
      }
      const blocker = path.join(directory, "blocker");
      yield* fs.writeFileString(blocker, "");
      const unsaved = yield* makeClaudeLoginUsageLimits(path.join(blocker, "login.json"));
      yield* unsaved.record({
        update: { checkedAt, windows: [session] },
        credentialFingerprint: undefined,
      });
      expect(yield* unsaved.current(anyAccount)).toEqual({ checkedAt, windows: [session] });
    }),
  );
});

const fableWeekly = (usedPercent: number) => ({
  id: "seven_day_fable",
  kind: "weekly",
  label: "Weekly · Fable",
  windowDurationMins: 10080,
  usedPercent,
  resetsAt: "2026-12-02T15:00:00.000Z",
});

describe("claudeRateLimitHeadersToUpdate", () => {
  it("reads the unified 5h, 7d and Fable windows from message response headers", () => {
    const headers = {
      "anthropic-ratelimit-unified-5h-utilization": "0.25",
      "anthropic-ratelimit-unified-5h-reset": "1796223600",
      "anthropic-ratelimit-unified-7d-utilization": "0.48",
      "anthropic-ratelimit-unified-7d_oi-utilization": "0.01",
      "anthropic-ratelimit-unified-7d_oi-reset": "1796223600",
      "anthropic-ratelimit-unified-status": "allowed",
    };
    const shared = [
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
    ];
    expect(claudeRateLimitHeadersToUpdate({ headers, overageIncluded: "Fable" })).toEqual({
      windows: [...shared, fableWeekly(1)],
    });
    expect(claudeRateLimitHeadersToUpdate({ headers, overageIncluded: undefined })).toEqual({
      windows: shared,
    });
    expect(
      claudeRateLimitHeadersToUpdate({
        headers: { "anthropic-ratelimit-unified-status": "allowed" },
        overageIncluded: "Fable",
      }),
    ).toBe(undefined);
  });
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
  it.effect("names it from the shared config's allowlist and keeps that name past get_usage", () =>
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
      const name = yield* readClaudeOverageIncludedModel(config);
      expect(name).toBe("Fable");

      const names = yield* Ref.make<ClaudeScopedLimitNames>({
        overageIncluded: undefined,
        overageIncludedAllowlisted: name,
      });
      yield* recordClaudeUsageResponse(names, {
        checkedAt,
        response: { rate_limits_available: true, rate_limits: {} },
      });
      expect(yield* Ref.get(names)).toEqual({
        overageIncluded: undefined,
        overageIncludedAllowlisted: "Fable",
      });
    }),
  );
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
