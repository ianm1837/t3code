import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import {
  CLAUDE_SIGN_IN_EXPIRED_MESSAGE,
  CLAUDE_USAGE_RATE_LIMITED_MESSAGE,
  make,
} from "./claudeAccountUsage.ts";
import { claudeRateLimitEventToUpdate } from "./claudeUsageLimits.ts";

const work = "a".repeat(64);
const personal = "b".repeat(64);
const token = (accessToken: string, expiresAt?: number) => ({
  accessToken,
  expiresAt,
  accountUuid: undefined,
  organizationUuid: undefined,
});

const usageBody = ({ weekly, spend }: { readonly weekly: number; readonly spend?: number }) => ({
  five_hour: { utilization: 20, resets_at: "2099-01-01T00:00:00Z" },
  seven_day: { utilization: weekly, resets_at: "2099-01-07T00:00:00Z" },
  ...(spend === undefined
    ? {}
    : {
        extra_usage: {
          is_enabled: true,
          monthly_limit: 100,
          used_credits: spend,
          utilization: spend,
        },
      }),
  limits: [
    {
      kind: "weekly_scoped",
      percent: 7,
      resets_at: "2099-01-07T00:00:00Z",
      scope: { model: { display_name: "Fable" } },
    },
  ],
  cedar_ember: {
    eligible: true,
    next_grant_id: "grant_work",
    grants: [{ id: "grant_work", resets_left: 1, usable_now: true }],
  },
});

type Answer =
  | { readonly status: number; readonly body?: unknown; readonly retryAfter?: string }
  | "network";

const usageServer = (answers: ReadonlyArray<Answer>) => {
  const requests: Array<{ readonly url: string; readonly authorization: string | undefined }> = [];
  const client = HttpClient.make((request) => {
    const answer = answers[Math.min(requests.length, answers.length - 1)]!;
    requests.push({
      url: [request.url, UrlParams.toString(request.urlParams)].filter(Boolean).join("?"),
      authorization: request.headers.authorization,
    });
    if (answer === "network") {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request: HttpClientRequest.get(request.url),
            cause: new TypeError("fetch failed"),
          }),
        }),
      );
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json(answer.body ?? {}, {
          status: answer.status,
          headers: {
            "cf-ray": "ray-1",
            ...(answer.retryAfter ? { "retry-after": answer.retryAfter } : {}),
          },
        }),
      ),
    );
  });
  return { requests, client };
};

const ok = (body: unknown = usageBody({ weekly: 40 })) => ({ status: 200, body });

const openStore = ({
  dir,
  client,
}: {
  readonly dir: string;
  readonly client: HttpClient.HttpClient;
}) =>
  make({ dir, machine: { hostname: "fwdev", environmentId: "env-1" } }).pipe(
    Effect.map((store) => ({ ...store, client })),
  );

type Store = Effect.Success<ReturnType<typeof openStore>>;

const readLogin = ({
  store,
  key = work,
  reason = "limitsView",
  accessToken = "work-token",
  expiresAt,
  renew = Effect.undefined,
}: {
  readonly store: Store;
  readonly key?: string;
  readonly reason?: "limitsView" | "redemption";
  readonly accessToken?: string;
  readonly expiresAt?: number;
  readonly renew?: Effect.Effect<ReturnType<typeof token> | undefined>;
}) =>
  store
    .readLogin({
      key,
      instanceId: "claude_work",
      reason,
      token: token(accessToken, expiresAt),
      version: "2.1.330",
      renew,
    })
    .pipe(Effect.provideService(HttpClient.HttpClient, store.client));

const limits = ({ store, key = work }: { readonly store: Store; readonly key?: string }) =>
  store.loginLimits({ key, token: token("work-token") });

const percents = (reading: {
  readonly windows: ReadonlyArray<{ readonly id: string; readonly usedPercent: number }>;
}) => reading.windows.map((window) => [window.id, window.usedPercent]);

const nowIso = Effect.map(Clock.currentTimeMillis, (now) =>
  DateTime.formatIso(DateTime.makeUnsafe(now)),
);

const tempDir = Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
});

const parseLines = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const hubBody = JSON.stringify(usageBody({ weekly: 30 }));

const logLines = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fs.readFileString(path.join(dir, "requests.ndjson"));
    return { text, lines: parseLines(text) };
  });

effectIt.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ClaudeUsageCache", (it) => {
  it.effect("reads windows, the Fable limit and reset credits in one request", () =>
    Effect.gen(function* () {
      const server = usageServer([ok()]);
      const store = yield* openStore({ dir: yield* tempDir, client: server.client });
      const readAt = yield* nowIso;

      yield* readLogin({ store });
      expect(server.requests).toEqual([
        {
          url: "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
          authorization: "Bearer work-token",
        },
      ]);
      const reading = yield* limits({ store });
      expect(percents(reading)).toEqual([
        ["five_hour", 20],
        ["seven_day", 40],
        ["seven_day_fable", 7],
      ]);
      expect(reading.resetCredits?.nextCreditId).toBe("grant_work");
      expect(reading.checkedAt).toBe(readAt);
    }),
  );

  it.effect("reads again only once the token's spacing has passed since the last update", () =>
    Effect.gen(function* () {
      const server = usageServer([ok()]);
      const store = yield* openStore({ dir: yield* tempDir, client: server.client });

      yield* readLogin({ store });
      yield* TestClock.adjust("19 minutes");
      yield* readLogin({ store });
      expect(server.requests).toHaveLength(1);
      yield* TestClock.adjust("1 minute");
      yield* readLogin({ store });
      expect(server.requests).toHaveLength(2);
    }),
  );

  it.effect(
    "reads once per spacing while turns keep the live windows current, and reports the oldest part",
    () =>
      Effect.gen(function* () {
        const server = usageServer([ok()]);
        const store = yield* openStore({ dir: yield* tempDir, client: server.client });

        const endpointReadAt = yield* nowIso;
        yield* readLogin({ store });
        yield* TestClock.adjust("15 minutes");
        yield* store.record({
          key: work,
          update: {
            checkedAt: yield* nowIso,
            windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 45 }],
          },
        });
        yield* readLogin({ store });
        expect(server.requests).toHaveLength(1);
        const reading = yield* limits({ store });
        expect(percents(reading)[1]).toEqual(["seven_day", 45]);
        expect(reading.checkedAt).toBe(endpointReadAt);

        yield* TestClock.adjust("5 minutes");
        yield* readLogin({ store });
        expect(server.requests).toHaveLength(2);
        yield* readLogin({ store, reason: "redemption" });
        expect(server.requests).toHaveLength(3);
      }),
  );

  it.effect("fills a turn window's missing reset from the reading until that reset passes", () =>
    Effect.gen(function* () {
      const weeklyReset = "1970-01-01T02:00:00.000Z";
      const server = usageServer([
        ok({
          five_hour: { utilization: 0, resets_at: null },
          seven_day: { utilization: 100, resets_at: weeklyReset },
        }),
      ]);
      const store = yield* openStore({ dir: yield* tempDir, client: server.client });
      yield* readLogin({ store });
      const recordTurn = Effect.gen(function* () {
        const update = claudeRateLimitEventToUpdate(
          {
            status: "allowed",
            ...({
              unifiedWindows: { five_hour: { utilization: 0.12 }, seven_day: { utilization: 0.9 } },
            } as object),
          },
          { overageIncluded: undefined },
        )!;
        yield* store.record({ key: work, update: { ...update, checkedAt: yield* nowIso } });
      });
      const session = { id: "five_hour", kind: "session", label: "Session", usedPercent: 12 };
      const weekly = { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 90 };

      yield* TestClock.adjust("1 minute");
      yield* recordTurn;
      expect((yield* limits({ store })).windows).toEqual([
        { ...session, resetsAt: weeklyReset },
        { ...weekly, windowDurationMins: 10080, resetsAt: weeklyReset },
      ]);

      yield* TestClock.adjust("2 hours");
      yield* recordTurn;
      expect((yield* limits({ store })).windows).toEqual([session, weekly]);
    }),
  );

  it.effect("keeps turn windows newer than an endpoint read that was already in flight", () =>
    Effect.gen(function* () {
      const server = usageServer([ok(usageBody({ weekly: 40, spend: 5 })), ok()]);
      const sent = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      let held = false;
      const client = HttpClient.make((request) =>
        held
          ? Deferred.succeed(sent, undefined).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.andThen(server.client.execute(request)),
            )
          : server.client.execute(request),
      );
      const store = yield* openStore({ dir: yield* tempDir, client });
      yield* readLogin({ store });
      yield* TestClock.adjust("20 minutes");
      held = true;
      const reading = yield* readLogin({ store }).pipe(Effect.forkChild);
      yield* Deferred.await(sent);
      yield* TestClock.adjust("1 second");
      yield* store.record({
        key: work,
        update: {
          checkedAt: yield* nowIso,
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 70 }],
        },
      });
      yield* Deferred.succeed(answer, undefined);
      yield* Fiber.join(reading);

      expect(percents(yield* limits({ store }))).toEqual([
        ["five_hour", 70],
        ["seven_day", 40],
        ["seven_day_fable", 7],
      ]);
    }),
  );

  it.effect("shares one in-flight read between concurrent requests", () =>
    Effect.gen(function* () {
      const server = usageServer([ok()]);
      const sent = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const client = HttpClient.make((request) =>
        Deferred.succeed(sent, undefined).pipe(
          Effect.andThen(Deferred.await(answer)),
          Effect.andThen(server.client.execute(request)),
        ),
      );
      const store = yield* openStore({ dir: yield* tempDir, client });
      const first = yield* readLogin({ store }).pipe(Effect.forkChild);
      yield* Deferred.await(sent);
      const others = yield* Effect.forEach([1, 2], () =>
        readLogin({ store }).pipe(Effect.forkChild),
      );
      yield* Deferred.succeed(answer, undefined);
      yield* Fiber.join(first);
      yield* Fiber.joinAll(others);
      expect(server.requests).toHaveLength(1);
    }),
  );

  it.effect("learns the spacing from a 429 and keeps it and the Retry-After across a restart", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const server = usageServer([ok(), { status: 429, retryAfter: "120" }, ok()]);
      const first = yield* openStore({ dir, client: server.client });
      yield* readLogin({ store: first });
      yield* TestClock.adjust("45 minutes");
      yield* readLogin({ store: first });
      expect(server.requests).toHaveLength(2);

      const restarted = yield* openStore({ dir, client: server.client });
      yield* TestClock.adjust("1 minute");
      yield* readLogin({ store: restarted, reason: "redemption" });
      expect(server.requests).toHaveLength(2);
      yield* TestClock.adjust("1 minute");
      yield* readLogin({ store: restarted, reason: "redemption" });
      expect(server.requests).toHaveLength(3);

      yield* TestClock.adjust("59 minutes");
      yield* readLogin({ store: restarted });
      expect(server.requests).toHaveLength(3);
      yield* TestClock.adjust("1 minute");
      yield* readLogin({ store: restarted });
      expect(server.requests).toHaveLength(4);
    }),
  );

  it.effect("blocks five minutes without a Retry-After and at most an hour with one", () =>
    Effect.gen(function* () {
      const server = usageServer([{ status: 403 }, { status: 429, retryAfter: "7200" }, ok()]);
      const store = yield* openStore({ dir: yield* tempDir, client: server.client });
      const redeem = readLogin({ store, reason: "redemption" });

      yield* redeem;
      yield* TestClock.adjust("4 minutes");
      yield* redeem;
      expect(server.requests).toHaveLength(1);
      yield* TestClock.adjust("1 minute");
      yield* redeem;
      expect(server.requests).toHaveLength(2);
      yield* TestClock.adjust("59 minutes");
      yield* redeem;
      expect(server.requests).toHaveLength(2);
      yield* TestClock.adjust("1 minute");
      yield* redeem;
      expect(server.requests).toHaveLength(3);
    }),
  );

  it.effect("steps the learned spacing halfway back to the seed after three good reads", () =>
    Effect.gen(function* () {
      const server = usageServer([ok(), { status: 429, retryAfter: "1" }, ok()]);
      const store = yield* openStore({ dir: yield* tempDir, client: server.client });
      yield* readLogin({ store });
      yield* TestClock.adjust("60 minutes");
      yield* readLogin({ store });
      yield* TestClock.adjust("1 second");
      for (const _ of [1, 2]) {
        yield* readLogin({ store, reason: "redemption" });
        yield* TestClock.adjust("59 minutes");
        yield* readLogin({ store });
        yield* TestClock.adjust("1 minute");
      }
      expect(server.requests).toHaveLength(4);
      yield* readLogin({ store, reason: "redemption" });
      expect(server.requests).toHaveLength(5);

      yield* TestClock.adjust("39 minutes");
      yield* readLogin({ store });
      expect(server.requests).toHaveLength(5);
      yield* TestClock.adjust("1 minute");
      yield* readLogin({ store });
      expect(server.requests).toHaveLength(6);
    }),
  );

  it.effect("keeps the last reading when a read fails and spaces the next try like any other", () =>
    Effect.gen(function* () {
      const server = usageServer([ok(), "network", { status: 503 }, ok(usageBody({ weekly: 60 }))]);
      const store = yield* openStore({ dir: yield* tempDir, client: server.client });
      yield* readLogin({ store });
      const good = yield* limits({ store });
      yield* TestClock.adjust("20 minutes");
      yield* readLogin({ store });
      yield* readLogin({ store });
      expect(server.requests).toHaveLength(2);
      expect(yield* limits({ store })).toEqual(good);
      yield* TestClock.adjust("20 minutes");
      yield* readLogin({ store });
      yield* TestClock.adjust("20 minutes");
      yield* readLogin({ store });
      expect(server.requests).toHaveLength(4);
      expect(percents(yield* limits({ store }))[1]).toEqual(["seven_day", 60]);
    }),
  );

  it.effect(
    "doubles the spacing on each refusal up to an hour, then relaxes after good reads",
    () =>
      Effect.gen(function* () {
        const server = usageServer([
          ok(),
          { status: 429, retryAfter: "1" },
          { status: 429, retryAfter: "1" },
          ok(),
        ]);
        const store = yield* openStore({ dir: yield* tempDir, client: server.client });
        const look = (wait: Duration.Input) =>
          TestClock.adjust(wait).pipe(
            Effect.andThen(readLogin({ store })),
            Effect.andThen(Effect.sync(() => server.requests.length)),
          );
        yield* readLogin({ store });
        expect(yield* look("20 minutes")).toBe(2);
        expect(yield* look("39 minutes")).toBe(2);
        expect(yield* look("1 minute")).toBe(3);
        expect(yield* look("59 minutes")).toBe(3);
        expect(yield* look("1 minute")).toBe(4);
        expect(yield* look("60 minutes")).toBe(5);
        expect(yield* look("60 minutes")).toBe(6);
        expect(yield* look("39 minutes")).toBe(6);
        expect(yield* look("1 minute")).toBe(7);
      }),
  );

  it.effect("keeps a block and the learned spacing for the account when the token changes", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const server = usageServer([ok(), { status: 429, retryAfter: "600" }, ok(), ok()]);
      const store = yield* openStore({ dir, client: server.client });
      yield* readLogin({ store });
      yield* TestClock.adjust("45 minutes");
      yield* readLogin({ store });
      expect(server.requests).toHaveLength(2);

      const rotated = yield* openStore({ dir, client: server.client });
      yield* TestClock.adjust("9 minutes");
      yield* readLogin({ store: rotated, accessToken: "rotated-token", reason: "redemption" });
      expect(server.requests).toHaveLength(2);
      expect(
        (yield* rotated.loginLimits({ key: work, token: token("rotated-token") })).windows,
      ).not.toEqual([]);
      yield* TestClock.adjust("1 minute");
      yield* readLogin({ store: rotated, accessToken: "rotated-token", reason: "redemption" });
      expect(server.requests.map((request) => request.authorization)).toEqual([
        "Bearer work-token",
        "Bearer work-token",
        "Bearer rotated-token",
      ]);

      yield* TestClock.adjust("59 minutes");
      yield* readLogin({ store: rotated, accessToken: "rotated-token" });
      yield* readLogin({ store: rotated });
      expect(server.requests).toHaveLength(3);
      yield* TestClock.adjust("1 minute");
      yield* readLogin({ store: rotated });
      expect(server.requests).toHaveLength(4);
    }),
  );

  it.effect("reads a store written before the cache kept window times, with its block", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const now = yield* Clock.currentTimeMillis;
      const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(now - 10 * 60_000));
      yield* fs.writeFileString(
        path.join(dir, `${work}.json`),
        JSON.stringify({
          reading: {
            checkedAt,
            windows: [
              {
                id: "seven_day",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 33,
                resetsAt: "2099-01-07T00:00:00.000Z",
              },
            ],
            resetCredits: { availableCount: 1, nextCreditId: "grant_old" },
          },
          nextReadAt: now + 5 * 60_000,
          blocked: { key: "0".repeat(64), until: now + 46 * 60_000 },
        }),
      );
      const server = usageServer([ok()]);
      const store = yield* openStore({ dir, client: server.client });
      const reading = yield* limits({ store });
      expect([percents(reading), reading.checkedAt, reading.resetCredits?.nextCreditId]).toEqual([
        [["seven_day", 33]],
        checkedAt,
        "grant_old",
      ]);
      yield* TestClock.adjust("45 minutes");
      yield* readLogin({ store, reason: "redemption" });
      expect(server.requests).toHaveLength(0);
      yield* TestClock.adjust("1 minute");
      yield* readLogin({ store });
      expect(server.requests).toHaveLength(1);
    }),
  );

  it.effect(
    "keeps the request timing of a store written before window times, and of a single-token store",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const now = yield* Clock.currentTimeMillis;
        const window = {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 33,
          resetsAt: "2099-01-07T00:00:00.000Z",
        } as const;
        yield* fs.writeFileString(
          path.join(dir, `${work}.json`),
          JSON.stringify({
            reading: {
              checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 60_000)),
              windows: [window],
            },
            nextReadAt: now + 14 * 60_000,
          }),
        );
        yield* fs.writeFileString(
          path.join(dir, `${personal}.json`),
          JSON.stringify({
            windows: [{ window, readAt: now - 60_000 }],
            updatedAt: now - 60_000,
            token: {
              key: "f".repeat(64),
              spacingMs: 20 * 60_000,
              successes: 0,
              lastRequestAt: now - 60_000,
              lastReadAt: now - 60_000,
              blockedUntil: now + 30 * 60_000,
            },
          }),
        );
        const server = usageServer([ok()]);
        const store = yield* openStore({ dir, client: server.client });
        yield* readLogin({ store });
        yield* readLogin({
          store,
          key: personal,
          accessToken: "personal-token",
          reason: "redemption",
        });
        expect(server.requests).toHaveLength(0);
        yield* TestClock.adjust("19 minutes");
        yield* readLogin({ store });
        expect(server.requests).toHaveLength(1);
        yield* TestClock.adjust("10 minutes");
        yield* readLogin({
          store,
          key: personal,
          accessToken: "personal-token",
          reason: "redemption",
        });
        expect(server.requests).toHaveLength(1);
        yield* TestClock.adjust("1 minute");
        yield* readLogin({
          store,
          key: personal,
          accessToken: "personal-token",
          reason: "redemption",
        });
        expect(server.requests).toHaveLength(2);
      }),
  );

  it.effect("pulls times stamped in the future back to now when it loads them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const now = yield* Clock.currentTimeMillis;
      const future = now + 10 * 60 * 60_000;
      yield* fs.writeFileString(
        path.join(dir, `${work}.json`),
        JSON.stringify({
          windows: [
            {
              window: { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 33 },
              readAt: future,
            },
          ],
          updatedAt: future,
          endpointReadAt: future,
          lastRequestAt: future,
          blockedUntil: future,
        }),
      );
      const server = usageServer([ok()]);
      const store = yield* openStore({ dir, client: server.client });
      expect((yield* limits({ store })).checkedAt).toBe(
        DateTime.formatIso(DateTime.makeUnsafe(now)),
      );
      yield* TestClock.adjust("59 minutes");
      yield* readLogin({ store, reason: "redemption" });
      expect(server.requests).toHaveLength(0);
      yield* TestClock.adjust("1 minute");
      yield* readLogin({ store });
      expect(server.requests).toHaveLength(1);
    }),
  );

  it.effect("explains a missing reading by the rate limit or the expired sign-in", () =>
    Effect.gen(function* () {
      const server = usageServer([{ status: 429 }]);
      const store = yield* openStore({ dir: yield* tempDir, client: server.client });
      yield* readLogin({ store });
      expect((yield* limits({ store })).unavailable).toEqual({
        reason: "probeFailed",
        message: CLAUDE_USAGE_RATE_LIMITED_MESSAGE,
      });

      yield* TestClock.adjust("1 hour");
      expect(
        (yield* store.loginLimits({ key: personal, token: token("personal-token", 0) }))
          .unavailable,
      ).toEqual({ reason: "probeFailed", message: CLAUDE_SIGN_IN_EXPIRED_MESSAGE });
    }),
  );

  it.effect("renews an expired token only before a read it decides to make", () =>
    Effect.gen(function* () {
      const server = usageServer([ok()]);
      const dir = yield* tempDir;
      const store = yield* openStore({ dir, client: server.client });
      let renewals = 0;
      const renew = Effect.sync(() => {
        renewals += 1;
        return token("renewed-token");
      });
      yield* TestClock.adjust("1 hour");
      yield* readLogin({ store, expiresAt: 0, renew });
      yield* readLogin({ store, expiresAt: 0, renew });
      expect([renewals, server.requests.map((request) => request.authorization)]).toEqual([
        1,
        ["Bearer renewed-token"],
      ]);
      expect((yield* logLines(dir)).lines[0]?.renewed).toBe(true);

      yield* TestClock.adjust("20 minutes");
      yield* readLogin({ store, expiresAt: 0, renew: Effect.undefined });
      expect(server.requests).toHaveLength(1);
    }),
  );

  it.effect("keeps each account's reading and reset credits to that account", () =>
    Effect.gen(function* () {
      const server = usageServer([
        ok(),
        ok({ ...usageBody({ weekly: 10 }), cedar_ember: { eligible: false } }),
      ]);
      const store = yield* openStore({ dir: yield* tempDir, client: server.client });
      yield* readLogin({ store });
      expect((yield* limits({ store, key: personal })).windows).toEqual([]);

      yield* readLogin({ store, key: personal, accessToken: "personal-token" });
      expect(server.requests[1]?.authorization).toBe("Bearer personal-token");
      expect((yield* limits({ store, key: personal })).resetCredits).toBeUndefined();
      expect((yield* limits({ store })).resetCredits?.nextCreditId).toBe("grant_work");
    }),
  );

  it.effect("drops windows an endpoint read no longer reports, such as monthly spend", () =>
    Effect.gen(function* () {
      const server = usageServer([ok(usageBody({ weekly: 40, spend: 5 })), ok()]);
      const store = yield* openStore({ dir: yield* tempDir, client: server.client });
      yield* readLogin({ store });
      expect(percents(yield* limits({ store })).map(([id]) => id)).toContain("monthly_spend");
      yield* TestClock.adjust("20 minutes");
      yield* readLogin({ store });
      expect(percents(yield* limits({ store })).map(([id]) => id)).not.toContain("monthly_spend");
    }),
  );

  it.effect("logs each request and each skipped look without the token or the body", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const server = usageServer([ok(), { status: 429, retryAfter: "60" }]);
      const store = yield* openStore({ dir, client: server.client });
      yield* readLogin({ store });
      yield* TestClock.adjust("10 minutes");
      yield* readLogin({ store });
      yield* TestClock.adjust("15 minutes");
      const refusedAt = yield* nowIso;
      yield* readLogin({ store });
      yield* readLogin({ store, reason: "redemption" });

      const { text, lines } = yield* logLines(dir);
      expect(text).not.toContain("work-token");
      expect(text).not.toContain("grant_work");
      expect(lines.map((line) => line.outcome ?? line.skipped)).toEqual([
        "ok",
        "spacing",
        "rateLimited",
        "blocked",
      ]);
      expect(lines[2]).toEqual({
        at: refusedAt,
        durationMs: 0,
        machine: { hostname: "fwdev", environmentId: "env-1" },
        tokenKey: expect.stringMatching(/^[0-9a-f]{12}$/),
        account: work.slice(0, 12),
        instanceId: "claude_work",
        reason: "limitsView",
        variant: "cedar_ember=1&skip_spend=1",
        status: 429,
        retryAfterSeconds: "60",
        cfRay: "ray-1",
        outcome: "rateLimited",
        sinceLastRequestMs: 25 * 60_000,
        sinceLastSuccessMs: 25 * 60_000,
        requestsLastHour: 2,
        minSpacingMsBefore: 20 * 60_000,
        minSpacingMsAfter: 50 * 60_000,
        renewed: false,
      });
      expect(lines[1]).toMatchObject({ skipped: "spacing", readingAgeMs: 10 * 60_000 });
      expect(lines[3]).toMatchObject({ reason: "redemption", skipped: "blocked" });
    }),
  );

  it.effect("reads a hub account through the same policy, with the hub's transport", () =>
    Effect.gen(function* () {
      const store = yield* openStore({ dir: yield* tempDir, client: usageServer([ok()]).client });
      const urls: Array<string> = [];
      const send = (url: string) =>
        Effect.sync(() => {
          urls.push(url);
          return { status: 200, headers: {}, body: hubBody };
        });
      const hub = "c".repeat(64);
      const first = yield* store.readHub({ key: hub, instanceId: "cliproxy", send });
      yield* TestClock.adjust("5 minutes");
      const second = yield* store.readHub({ key: hub, instanceId: "cliproxy", send });
      expect(urls).toEqual(["https://api.anthropic.com/api/oauth/usage"]);
      expect(second.limits).toEqual(first.limits);
      expect(first.limits.resetCredits).toBeUndefined();
    }),
  );

  it.effect("is the only source file that names the usage endpoint", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.resolve(import.meta.dirname, "../../../..");
      const sourceFile = /\.(?:[cm]?[jt]sx?)$/;
      const skipped = /\.test\.|\.fixture\.|\/test\/|\/testkit\//;
      const walk = (dir: string): Effect.Effect<ReadonlyArray<string>> =>
        fs.readDirectory(dir).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          Effect.flatMap((names) =>
            Effect.forEach(names, (name) => {
              const full = path.join(dir, name);
              if (name === "node_modules" || name.startsWith(".")) return Effect.succeed([]);
              return fs.stat(full).pipe(
                Effect.flatMap((info) =>
                  info.type === "Directory"
                    ? walk(full)
                    : Effect.succeed(sourceFile.test(name) && !skipped.test(full) ? [full] : []),
                ),
                Effect.orElseSucceed((): ReadonlyArray<string> => []),
              );
            }),
          ),
          Effect.map((nested) => nested.flat()),
        );
      const packages = yield* Effect.forEach(["apps", "packages"], (group) =>
        fs.readDirectory(path.join(root, group)).pipe(
          Effect.map((names) => names.map((name) => path.join(root, group, name, "src"))),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        ),
      );
      const files = (yield* Effect.forEach(packages.flat(), walk)).flat();
      const naming = yield* Effect.filter(files, (file) =>
        fs.readFileString(file).pipe(
          Effect.map((contents) => contents.includes("/api/oauth/usage")),
          Effect.orElseSucceed(() => false),
        ),
      );
      expect(files.length).toBeGreaterThan(100);
      expect(naming.map((file) => path.relative(root, file))).toEqual([
        "apps/server/src/provider/claudeAccountUsage.ts",
      ]);
    }),
  );
});
