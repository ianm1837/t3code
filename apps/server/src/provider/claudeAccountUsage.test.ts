import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse, UrlParams } from "effect/http";
import { expect } from "vite-plus/test";

import {
  CLAUDE_USAGE_RATE_LIMITED_MESSAGE,
  ClaudeUsageRead,
  makeClaudeAccountUsage,
} from "./claudeAccountUsage.ts";

const work = { fingerprint: "work-account", accountUuid: "work-uuid" };
const personal = { fingerprint: "personal-account", accountUuid: "personal-uuid" };
const token = (accessToken: string) => ({
  accessToken,
  expiresAt: undefined,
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

const usageServer = (
  answers: ReadonlyArray<{
    readonly status: number;
    readonly body?: unknown;
    readonly retryAfter?: string;
  }>,
) => {
  const requests: Array<{ readonly url: string; readonly authorization: string | undefined }> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const answer = answers[Math.min(requests.length, answers.length - 1)]!;
      requests.push({
        url: `${request.url}?${UrlParams.toString(request.urlParams)}`,
        authorization: request.headers.authorization,
      });
      return HttpClientResponse.fromWeb(
        request,
        Response.json(answer.body ?? {}, {
          status: answer.status,
          headers: answer.retryAfter ? { "retry-after": answer.retryAfter } : {},
        }),
      );
    }),
  );
  return { requests, client };
};

const ok = (body: unknown) => ({ status: 200, body });

const noJitter = { nextIntUnsafe: () => 0, nextDoubleUnsafe: () => 0 };

const read = ({
  store,
  client,
  account = work,
  trigger = ClaudeUsageRead.requested,
  accessToken = "work-token",
}: {
  readonly store: Effect.Success<ReturnType<typeof makeClaudeAccountUsage>>;
  readonly client: HttpClient.HttpClient;
  readonly account?: typeof work;
  readonly trigger?: ClaudeUsageRead;
  readonly accessToken?: string;
}) =>
  store
    .read({ ...account, token: token(accessToken), version: "2.1.330", trigger })
    .pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(Random.Random, noJitter),
    );

const nowIso = Effect.map(Clock.currentTimeMillis, (now) =>
  DateTime.formatIso(DateTime.makeUnsafe(now)),
);

const windowsOf = (limits: { readonly windows: ReadonlyArray<{ readonly id: string }> }) =>
  limits.windows.map((window) => window.id);

effectIt.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ClaudeAccountUsage", (it) => {
  it.effect("reads windows, the Fable limit and reset credits in one request", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const store = yield* makeClaudeAccountUsage(dir);
      const server = usageServer([ok(usageBody({ weekly: 40 }))]);
      const readAt = yield* nowIso;

      expect(yield* read({ store, client: server.client })).toEqual({ overageIncluded: "Fable" });
      expect(server.requests).toEqual([
        {
          url: "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
          authorization: "Bearer work-token",
        },
      ]);
      const limits = yield* store.limits(work.fingerprint);
      expect(windowsOf(limits)).toEqual(["five_hour", "seven_day", "seven_day_fable"]);
      expect(limits.credentialFingerprint).toBe(work.fingerprint);
      expect(limits.resetCredits?.nextCreditId).toBe("grant_work");
      expect(limits.checkedAt).toBe(readAt);
    }),
  );

  it.effect("reads at most once per 15 minutes on request, but at once after a redemption", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const store = yield* makeClaudeAccountUsage(dir);
      const server = usageServer([ok(usageBody({ weekly: 40 }))]);

      yield* read({ store, client: server.client });
      yield* TestClock.adjust("14 minutes");
      expect(yield* read({ store, client: server.client })).toBeUndefined();
      expect(server.requests).toHaveLength(1);

      yield* read({ store, client: server.client, trigger: ClaudeUsageRead.redeemed });
      expect(server.requests).toHaveLength(2);

      yield* TestClock.adjust("14 minutes");
      yield* read({ store, client: server.client });
      expect(server.requests).toHaveLength(2);
      yield* TestClock.adjust("1 minute");
      yield* read({ store, client: server.client });
      expect(server.requests).toHaveLength(3);
    }),
  );

  it.effect("shares one in-flight read between concurrent requests", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const store = yield* makeClaudeAccountUsage(dir);
      const server = usageServer([ok(usageBody({ weekly: 40 }))]);
      const sent = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const held = HttpClient.make((request) =>
        Deferred.succeed(sent, undefined).pipe(
          Effect.andThen(Deferred.await(answer)),
          Effect.andThen(server.client.execute(request)),
        ),
      );
      const first = yield* read({ store, client: held }).pipe(Effect.forkChild);
      yield* Deferred.await(sent);
      const others = yield* Effect.forEach([1, 2], () =>
        read({ store, client: held }).pipe(Effect.forkChild),
      );
      yield* Deferred.succeed(answer, undefined);
      expect(yield* Fiber.join(first)).toEqual({ overageIncluded: "Fable" });
      expect(yield* Fiber.joinAll(others)).toEqual([undefined, undefined]);
      expect(server.requests).toHaveLength(1);
    }),
  );

  it.effect("waits out a 429 or 403 across a restart and keeps the last good reading", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const server = usageServer([
        ok(usageBody({ weekly: 40 })),
        { status: 429, retryAfter: "16" },
        { status: 403 },
        { status: 429, retryAfter: "7200" },
        ok(usageBody({ weekly: 60 })),
      ]);
      const first = yield* makeClaudeAccountUsage(dir);
      yield* read({ store: first, client: server.client });
      const good = yield* first.limits(work.fingerprint);
      yield* TestClock.adjust("15 minutes");
      yield* read({ store: first, client: server.client });
      expect(server.requests).toHaveLength(2);
      expect(yield* first.limits(work.fingerprint)).toEqual(good);

      const restarted = yield* makeClaudeAccountUsage(dir);
      expect(yield* restarted.limits(work.fingerprint)).toEqual(good);
      yield* TestClock.adjust("4 minutes");
      yield* read({ store: restarted, client: server.client, trigger: ClaudeUsageRead.redeemed });
      expect(server.requests).toHaveLength(2);

      yield* TestClock.adjust("1 minute");
      yield* read({ store: restarted, client: server.client, trigger: ClaudeUsageRead.redeemed });
      expect(server.requests).toHaveLength(3);
      yield* TestClock.adjust("5 minutes");
      yield* read({ store: restarted, client: server.client, trigger: ClaudeUsageRead.redeemed });
      expect(server.requests).toHaveLength(4);

      const again = yield* makeClaudeAccountUsage(dir);
      yield* TestClock.adjust("59 minutes");
      yield* read({ store: again, client: server.client, trigger: ClaudeUsageRead.redeemed });
      expect(server.requests).toHaveLength(4);
      yield* TestClock.adjust("1 minute");
      yield* read({ store: again, client: server.client, trigger: ClaudeUsageRead.redeemed });
      expect(server.requests).toHaveLength(5);
      expect((yield* again.limits(work.fingerprint)).windows[1]?.usedPercent).toBe(60);
    }),
  );

  it.effect("says it is rate limited only while blocked with no reading", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const store = yield* makeClaudeAccountUsage(dir);
      yield* read({ store, client: usageServer([{ status: 429 }]).client });
      expect((yield* store.limits(work.fingerprint)).unavailable).toEqual({
        reason: "probeFailed",
        message: CLAUDE_USAGE_RATE_LIMITED_MESSAGE,
      });
      yield* TestClock.adjust("5 minutes");
      expect((yield* store.limits(work.fingerprint)).unavailable).toEqual({
        reason: "probeFailed",
      });
    }),
  );

  it.effect("keeps each account's reading and reset credits to that account", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const store = yield* makeClaudeAccountUsage(dir);
      yield* read({ store, client: usageServer([ok(usageBody({ weekly: 40 }))]).client });

      const other = yield* store.limits(personal.fingerprint);
      expect(other.windows).toEqual([]);
      expect(other.resetCredits).toBeUndefined();
      expect(other.credentialFingerprint).toBe(personal.fingerprint);

      const personalServer = usageServer([
        ok({ ...usageBody({ weekly: 10 }), cedar_ember: { eligible: false } }),
      ]);
      yield* read({
        store,
        client: personalServer.client,
        account: personal,
        accessToken: "personal-token",
      });
      expect(personalServer.requests[0]?.authorization).toBe("Bearer personal-token");
      expect((yield* store.limits(personal.fingerprint)).resetCredits).toBeUndefined();
      expect((yield* store.limits(work.fingerprint)).resetCredits?.nextCreditId).toBe("grant_work");
    }),
  );

  it.effect("updates the windows a turn reports between endpoint reads", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const store = yield* makeClaudeAccountUsage(dir);
      yield* read({ store, client: usageServer([ok(usageBody({ weekly: 40, spend: 5 }))]).client });
      yield* TestClock.adjust("2 minutes");
      yield* store.record({
        fingerprint: work.fingerprint,
        update: {
          checkedAt: "1970-01-01T00:02:00.000Z",
          windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 45 }],
        },
      });
      const limits = yield* store.limits(work.fingerprint);
      expect(limits.checkedAt).toBe("1970-01-01T00:02:00.000Z");
      expect(limits.windows.map((window) => [window.id, window.usedPercent])).toEqual([
        ["five_hour", 20],
        ["seven_day", 45],
        ["seven_day_fable", 7],
        ["monthly_spend", 5],
      ]);
      expect(limits.resetCredits?.nextCreditId).toBe("grant_work");
    }),
  );

  it.effect("replaces windows only the endpoint reports, such as monthly spend", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const store = yield* makeClaudeAccountUsage(dir);
      const server = usageServer([
        ok(usageBody({ weekly: 40, spend: 5 })),
        ok(usageBody({ weekly: 50, spend: 9 })),
        ok(usageBody({ weekly: 55 })),
      ]);
      yield* read({ store, client: server.client });
      yield* TestClock.adjust("15 minutes");
      const readAt = yield* nowIso;
      yield* read({ store, client: server.client });
      const updated = yield* store.limits(work.fingerprint);
      expect(updated.windows.find((window) => window.id === "monthly_spend")?.usedPercent).toBe(9);
      expect(updated.checkedAt).toBe(readAt);

      yield* TestClock.adjust("15 minutes");
      yield* read({ store, client: server.client });
      expect(windowsOf(yield* store.limits(work.fingerprint))).toEqual([
        "five_hour",
        "seven_day",
        "seven_day_fable",
      ]);
    }),
  );

  it.effect("skips an expired token without sending anything", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const store = yield* makeClaudeAccountUsage(dir);
      yield* TestClock.adjust("1 hour");
      const result = yield* store
        .read({
          ...work,
          token: { ...token("work-token"), expiresAt: 0 },
          version: "2.1.330",
          trigger: ClaudeUsageRead.redeemed,
        })
        .pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("must not send a request")),
          ),
        );
      expect(result).toBeUndefined();
    }),
  );
});
