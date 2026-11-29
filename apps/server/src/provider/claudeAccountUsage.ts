import { ServerProviderUsageLimits } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  applyUsageLimitsUpdate,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";

import {
  type ClaudeLoginToken,
  claudeLoginTokenUsable,
  claudeRetryAfterMs,
  sha256Hex,
} from "./claudeLogin.ts";
import { claudeResetCreditsToContract, withClaudeHeaders } from "./claudeResetCredits.ts";
import { ClaudeOauthUsage, claudeOauthUsageToLimits } from "./claudeUsageLimits.ts";

const CLAUDE_USAGE_READ_FLOOR_MS = 15 * 60 * 1000;
export const CLAUDE_USAGE_RATE_LIMITED_MESSAGE =
  "Claude is rate limiting usage reads. Try again later.";
const MIN_BACKOFF_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;
const REFRESH_JITTER_MS = 20_000;

export const ClaudeUsageRead = { requested: "requested", redeemed: "redeemed" } as const;
export type ClaudeUsageRead = (typeof ClaudeUsageRead)[keyof typeof ClaudeUsageRead];

const StoredAccountUsage = Schema.Struct({
  reading: Schema.optional(ServerProviderUsageLimits),
  readAt: Schema.optional(Schema.Number),
  blocked: Schema.optional(Schema.Struct({ key: Schema.String, until: Schema.Number })),
});
type StoredAccountUsage = typeof StoredAccountUsage.Type;
const decodeStored = Schema.decodeEffect(Schema.fromJsonString(StoredAccountUsage));
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(StoredAccountUsage));

const fetchClaudeUsage = Effect.fn("fetchClaudeUsage")(
  function* ({ token, version }: { readonly token: string; readonly version: string }) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get("https://api.anthropic.com/api/oauth/usage", {
        urlParams: { cedar_ember: "1", skip_spend: "1" },
      }).pipe(withClaudeHeaders(token, version)),
    );
    if (response.status === 429 || response.status === 403) {
      return { _tag: "blocked" as const, retryAfter: response.headers["retry-after"] };
    }
    const usage = yield* HttpClientResponse.schemaBodyJson(ClaudeOauthUsage)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    return { _tag: "read" as const, usage };
  },
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => ({ _tag: "failed" as const })),
);

const withoutPastWindows = ({
  reading,
  now,
}: {
  readonly reading: ServerProviderUsageLimits;
  readonly now: number;
}) => ({
  ...reading,
  windows: reading.windows.filter(
    (window) => window.resetsAt === undefined || Date.parse(window.resetsAt) > now,
  ),
});

export const makeClaudeAccountUsage = Effect.fn("makeClaudeAccountUsage")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);
  const accounts = new Map<
    string,
    {
      readonly state: SynchronizedRef.SynchronizedRef<StoredAccountUsage>;
      readonly reads: Semaphore.Semaphore;
    }
  >();
  const fileFor = (fingerprint: string) => path.join(dir, `${fingerprint}.json`);
  const account = (fingerprint: string) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const existing = accounts.get(fingerprint);
        if (existing) return existing;
        const stored = yield* fs.readFileString(fileFor(fingerprint)).pipe(
          Effect.flatMap(decodeStored),
          Effect.orElseSucceed((): StoredAccountUsage => ({})),
        );
        const created = {
          state: yield* SynchronizedRef.make(stored),
          reads: yield* Semaphore.make(1),
        };
        accounts.set(fingerprint, created);
        return created;
      }),
    );
  const change = ({
    fingerprint,
    next,
  }: {
    readonly fingerprint: string;
    readonly next: (stored: StoredAccountUsage) => StoredAccountUsage;
  }) =>
    account(fingerprint).pipe(
      Effect.flatMap(({ state }) =>
        SynchronizedRef.updateEffect(state, (stored) => {
          const updated = next(stored);
          return encodeStored(updated).pipe(
            Effect.flatMap((contents) =>
              writeFileStringAtomically({ filePath: fileFor(fingerprint), contents }),
            ),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.ignore({ log: true }),
            Effect.as(updated),
          );
        }),
      ),
    );

  const record = ({
    fingerprint,
    update,
  }: {
    readonly fingerprint: string;
    readonly update: ProviderUsageLimitsReport;
  }) =>
    update.windows.length === 0
      ? Effect.void
      : change({
          fingerprint,
          next: (stored) => {
            const merged = applyUsageLimitsUpdate({
              previous:
                stored.reading ?? makeUsageLimits({ checkedAt: update.checkedAt, windows: [] }),
              update,
              checkedAt: update.checkedAt,
            });
            return merged
              ? { ...stored, reading: { ...merged, checkedAt: update.checkedAt } }
              : stored;
          },
        });

  const read = Effect.fn("ClaudeAccountUsage.read")(function* ({
    fingerprint,
    accountUuid,
    token,
    version,
    trigger,
  }: {
    readonly fingerprint: string;
    readonly accountUuid: string;
    readonly token: ClaudeLoginToken;
    readonly version: string;
    readonly trigger: ClaudeUsageRead;
  }) {
    if (!claudeLoginTokenUsable({ token, now: yield* Clock.currentTimeMillis })) return undefined;
    const key = yield* sha256Hex(`${token.accessToken}\0${accountUuid}`);
    const { state, reads } = yield* account(fingerprint);
    return yield* reads.withPermits(1)(
      Effect.gen(function* () {
        const stored = yield* SynchronizedRef.get(state);
        const now = yield* Clock.currentTimeMillis;
        if (stored.blocked?.key === key && now < stored.blocked.until) return undefined;
        if (trigger === ClaudeUsageRead.requested) {
          if (stored.readAt !== undefined && now - stored.readAt < CLAUDE_USAGE_READ_FLOOR_MS) {
            return undefined;
          }
          yield* Effect.sleep(yield* Random.nextIntBetween(0, REFRESH_JITTER_MS));
        }
        const readAt = yield* Clock.currentTimeMillis;
        yield* change({ fingerprint, next: (current) => ({ ...current, readAt }) });
        const result = yield* fetchClaudeUsage({ token: token.accessToken, version });
        if (result._tag === "blocked") {
          const retryAfterMs = claudeRetryAfterMs({ value: result.retryAfter, now: readAt }) ?? 0;
          const until = readAt + Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, retryAfterMs));
          yield* change({
            fingerprint,
            next: (current) => ({ ...current, blocked: { key, until } }),
          });
          return undefined;
        }
        if (result._tag === "failed") return undefined;
        const { limits, names } = claudeOauthUsageToLimits({
          usage: result.usage,
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(readAt)),
        });
        const resetCredits = claudeResetCreditsToContract(result.usage.cedar_ember, readAt);
        yield* change({
          fingerprint,
          next: ({ blocked: _blocked, ...current }) => ({
            ...current,
            reading: { ...limits, ...(resetCredits ? { resetCredits } : {}) },
          }),
        });
        return names;
      }),
    );
  });

  const limits = Effect.fn("ClaudeAccountUsage.limits")(function* (fingerprint: string) {
    const stored = yield* SynchronizedRef.get((yield* account(fingerprint)).state);
    const now = yield* Clock.currentTimeMillis;
    const reading = stored.reading && withoutPastWindows({ reading: stored.reading, now });
    if (reading && reading.windows.length > 0) {
      return { ...reading, credentialFingerprint: fingerprint };
    }
    return {
      ...makeUnavailableUsageLimits({
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        reason: "probeFailed",
        ...(stored.blocked && now < stored.blocked.until
          ? { message: CLAUDE_USAGE_RATE_LIMITED_MESSAGE }
          : {}),
      }),
      credentialFingerprint: fingerprint,
    };
  });

  return { record, read, limits };
});

export type ClaudeAccountUsage = Effect.Success<ReturnType<typeof makeClaudeAccountUsage>>;

const sharedLock = Semaphore.makeUnsafe(1);
const shared = new Map<string, ClaudeAccountUsage>();

export const sharedClaudeAccountUsage = (dir: string) =>
  sharedLock.withPermits(1)(
    Effect.gen(function* () {
      const existing = shared.get(dir);
      if (existing) return existing;
      const created = yield* makeClaudeAccountUsage(dir);
      shared.set(dir, created);
      return created;
    }),
  );
