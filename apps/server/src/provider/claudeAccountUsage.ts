import {
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";

import * as ServerConfig from "../config.ts";
import {
  type ClaudeLoginAccount,
  type ClaudeLoginToken,
  claudeLoginTokenUsable,
  claudeRetryAfterMs,
  sha256Hex,
} from "./claudeLogin.ts";
import { claudeResetCreditsToContract, withClaudeHeaders } from "./claudeResetCredits.ts";
import { ClaudeOauthUsage, claudeOauthUsageToLimits } from "./claudeUsageLimits.ts";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const LOGIN_QUERY = "cedar_ember=1&skip_spend=1";
const SEED_SPACING_MS = 20 * 60 * 1000;
const SUCCESSES_BEFORE_RELAXING = 3;
const DEFAULT_RETRY_AFTER_MS = 5 * 60 * 1000;
const LEGACY_READ_FLOOR_MS = 15 * 60 * 1000;
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
const REQUEST_LOG = "requests.ndjson";
const REQUEST_LOG_ROTATED = "requests.ndjson.1";
const REQUEST_LOG_MAX_BYTES = 5 * 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const TOKEN_POLICY_TTL_MS = 7 * 24 * HOUR_MS;

export const CLAUDE_USAGE_RATE_LIMITED_MESSAGE =
  "Claude is rate limiting usage reads. Try again later.";
export const CLAUDE_SIGN_IN_EXPIRED_MESSAGE =
  "Claude's sign-in for this account needs refreshing. Send a message on this account, then refresh.";

export type ClaudeUsageReadReason = "limitsView" | "redemption" | "hubRefresh";

const TokenPolicy = Schema.Struct({
  spacingMs: Schema.Number,
  successes: Schema.Number,
  usedAt: Schema.Number,
  lastRequestAt: Schema.optional(Schema.Number),
  lastReadAt: Schema.optional(Schema.Number),
});
type TokenPolicy = typeof TokenPolicy.Type;

const StoredWindow = Schema.Struct({ window: ServerProviderUsageWindow, readAt: Schema.Number });
type StoredWindow = typeof StoredWindow.Type;

const Stored = Schema.Struct({
  windows: Schema.Array(StoredWindow),
  resetCredits: Schema.optional(ServerProviderResetCredits),
  zeroSpendCap: Schema.optional(Schema.Boolean),
  updatedAt: Schema.optional(Schema.Number),
  updatedBy: Schema.optional(Schema.Literals(["turn", "read"])),
  endpointReadAt: Schema.optional(Schema.Number),
  lastRequestAt: Schema.optional(Schema.Number),
  blockedUntil: Schema.optional(Schema.Number),
  tokens: Schema.optional(Schema.Record(Schema.String, TokenPolicy)),
});
type Stored = typeof Stored.Type;
const EMPTY: Stored = { windows: [] };
const LegacyStored = Schema.Struct({
  reading: Schema.optional(ServerProviderUsageLimits),
  nextReadAt: Schema.optional(Schema.Number),
  blocked: Schema.optional(Schema.Struct({ until: Schema.Number })),
});
const SingleTokenStored = Schema.Struct({
  token: Schema.optional(
    Schema.Struct({
      key: Schema.String,
      spacingMs: Schema.Number,
      successes: Schema.Number,
      lastRequestAt: Schema.optional(Schema.Number),
      lastReadAt: Schema.optional(Schema.Number),
      blockedUntil: Schema.optional(Schema.Number),
    }),
  ),
});
const RememberedLogin = Schema.Struct({
  credentialFingerprint: Schema.String,
  email: Schema.optional(Schema.String),
  workspaceId: Schema.optional(Schema.String),
});
const decodeRememberedLogin = Schema.decodeEffect(Schema.fromJsonString(RememberedLogin));
const encodeRememberedLogin = Schema.encodeEffect(Schema.fromJsonString(RememberedLogin));
const decodeStored = Schema.decodeEffect(Schema.fromJsonString(Stored));
const decodeLegacyStored = Schema.decodeEffect(Schema.fromJsonString(LegacyStored));
const decodeSingleTokenStored = Schema.decodeEffect(Schema.fromJsonString(SingleTokenStored));
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(Stored));
const encodeLogLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeOauthUsage));
const decodeLoggedRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      at: Schema.String,
      tokenKey: Schema.String,
      skipped: Schema.optional(Schema.String),
    }),
  ),
);

export interface ClaudeUsageAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

export type ClaudeUsageSend = (url: string) => Effect.Effect<ClaudeUsageAnswer, Error>;

interface ReadSource {
  readonly tokenKey: string;
  readonly send: ClaudeUsageSend;
  readonly renewed: boolean;
}

const fromLegacy = (legacy: typeof LegacyStored.Type): Stored => {
  const readAt = legacy.reading ? Date.parse(legacy.reading.checkedAt) : Number.NaN;
  const reading = legacy.reading && Number.isFinite(readAt) ? legacy.reading : undefined;
  return {
    windows: reading ? reading.windows.map((window) => ({ window, readAt })) : [],
    ...(reading?.resetCredits ? { resetCredits: reading.resetCredits } : {}),
    ...(reading?.zeroSpendCap ? { zeroSpendCap: true } : {}),
    ...(reading ? { updatedAt: readAt, endpointReadAt: readAt } : {}),
    ...(reading || legacy.nextReadAt !== undefined
      ? {
          lastRequestAt: Math.max(
            reading ? readAt : 0,
            legacy.nextReadAt === undefined ? 0 : legacy.nextReadAt - LEGACY_READ_FLOOR_MS,
          ),
        }
      : {}),
    ...(legacy.blocked ? { blockedUntil: legacy.blocked.until } : {}),
  };
};

const withSingleToken = ({
  stored,
  single,
  now,
}: {
  readonly stored: Stored;
  readonly single: typeof SingleTokenStored.Type;
  readonly now: number;
}): Stored => {
  const token = single.token;
  if (!token || stored.tokens) return stored;
  const { key, blockedUntil, ...policy } = token;
  return {
    ...stored,
    tokens: { [key]: { ...policy, usedAt: now } },
    ...(token.lastRequestAt !== undefined && stored.lastRequestAt === undefined
      ? { lastRequestAt: token.lastRequestAt }
      : {}),
    ...(token.lastReadAt !== undefined && stored.endpointReadAt === undefined
      ? { endpointReadAt: token.lastReadAt }
      : {}),
    ...(blockedUntil !== undefined && stored.blockedUntil === undefined ? { blockedUntil } : {}),
  };
};

const atMost = (value: number | undefined, limit: number) =>
  value === undefined ? undefined : Math.min(value, limit);

const clampToNow = ({ stored, now }: { readonly stored: Stored; readonly now: number }): Stored => {
  const { updatedAt, endpointReadAt, lastRequestAt, blockedUntil, tokens, ...rest } = stored;
  const times = {
    updatedAt: atMost(updatedAt, now),
    endpointReadAt: atMost(endpointReadAt, now),
    lastRequestAt: atMost(lastRequestAt, now),
    blockedUntil: atMost(blockedUntil, now + MAX_RETRY_AFTER_MS),
  };
  return {
    ...rest,
    windows: stored.windows.map((entry) => ({ ...entry, readAt: Math.min(entry.readAt, now) })),
    ...Object.fromEntries(Object.entries(times).filter(([, value]) => value !== undefined)),
    ...(tokens
      ? {
          tokens: Object.fromEntries(
            Object.entries(tokens).map(([tokenKey, policy]) => {
              const { lastRequestAt: request, lastReadAt: read, ...kept } = policy;
              return [
                tokenKey,
                {
                  ...kept,
                  usedAt: Math.min(policy.usedAt, now),
                  ...(request === undefined ? {} : { lastRequestAt: Math.min(request, now) }),
                  ...(read === undefined ? {} : { lastReadAt: Math.min(read, now) }),
                },
              ];
            }),
          ),
        }
      : {}),
  };
};

const policyFor = ({
  stored,
  tokenKey,
  now,
}: {
  readonly stored: Stored;
  readonly tokenKey: string;
  readonly now: number;
}): TokenPolicy => {
  const known = stored.tokens?.[tokenKey];
  if (known) return known;
  const newest = Object.values(stored.tokens ?? {}).toSorted((a, b) => b.usedAt - a.usedAt)[0];
  return { spacingMs: newest?.spacingMs ?? SEED_SPACING_MS, successes: 0, usedAt: now };
};

const withPolicy = ({
  stored,
  tokenKey,
  policy,
  now,
}: {
  readonly stored: Stored;
  readonly tokenKey: string;
  readonly policy: TokenPolicy;
  readonly now: number;
}): Stored => ({
  ...stored,
  tokens: Object.fromEntries([
    ...Object.entries(stored.tokens ?? {}).filter(
      ([key, kept]) => key !== tokenKey && now - kept.usedAt < TOKEN_POLICY_TTL_MS,
    ),
    [tokenKey, { ...policy, usedAt: now }],
  ]),
});

const isBlocked = ({ stored, now }: { readonly stored: Stored; readonly now: number }) =>
  stored.blockedUntil !== undefined && now < stored.blockedUntil;

const latest = (...times: ReadonlyArray<number | undefined>) => {
  const known = times.filter((time): time is number => time !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
};

const afterRefusal = ({
  policy,
  lastRequestAt,
  blockedUntil,
  now,
}: {
  readonly policy: TokenPolicy;
  readonly lastRequestAt: number | undefined;
  readonly blockedUntil: number;
  readonly now: number;
}): TokenPolicy => {
  const gap = lastRequestAt === undefined ? 0 : now - lastRequestAt;
  const widened =
    2 * Math.max(SEED_SPACING_MS, policy.spacingMs, gap <= MAX_RETRY_AFTER_MS ? gap : 0);
  return {
    ...policy,
    lastRequestAt: now,
    spacingMs: Math.min(MAX_RETRY_AFTER_MS, Math.max(widened, blockedUntil - now)),
    successes: 0,
  };
};

const retryUntil = ({
  retryAfter,
  now,
}: {
  readonly retryAfter: string | undefined;
  readonly now: number;
}) =>
  now +
  Math.min(
    MAX_RETRY_AFTER_MS,
    claudeRetryAfterMs({ value: retryAfter, now }) ?? DEFAULT_RETRY_AFTER_MS,
  );

const afterSuccess = ({
  policy,
  now,
}: {
  readonly policy: TokenPolicy;
  readonly now: number;
}): TokenPolicy => {
  const successes = policy.successes + 1;
  const relax = successes >= SUCCESSES_BEFORE_RELAXING && policy.spacingMs > SEED_SPACING_MS;
  return {
    ...policy,
    lastRequestAt: now,
    lastReadAt: now,
    successes: relax ? 0 : successes,
    spacingMs: relax
      ? Math.max(
          SEED_SPACING_MS,
          Math.round(policy.spacingMs - (policy.spacingMs - SEED_SPACING_MS) / 2),
        )
      : policy.spacingMs,
  };
};

const withKnownReset = ({
  window,
  kept,
  readAt,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly kept: ServerProviderUsageWindow;
  readonly readAt: number;
}): ServerProviderUsageWindow =>
  window.resetsAt !== undefined ||
  kept.resetsAt === undefined ||
  Date.parse(kept.resetsAt) <= readAt
    ? window
    : {
        ...window,
        resetsAt: kept.resetsAt,
        ...(kept.windowDurationMins === undefined
          ? {}
          : { windowDurationMins: kept.windowDurationMins }),
      };

const newestWindows = ({
  stored,
  windows,
  readAt,
  replace,
}: {
  readonly stored: ReadonlyArray<StoredWindow>;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly readAt: number;
  readonly replace: boolean;
}): ReadonlyArray<StoredWindow> => {
  const byId = new Map(stored.map((entry) => [entry.window.id, entry] as const));
  const incomingIds = new Set(windows.map((window) => window.id));
  return [
    ...windows.map((window) => {
      const kept = byId.get(window.id);
      if (kept && kept.readAt > readAt) return kept;
      return {
        window: kept && !replace ? withKnownReset({ window, kept: kept.window, readAt }) : window,
        readAt,
      };
    }),
    ...stored.filter(
      (entry) => !incomingIds.has(entry.window.id) && (!replace || entry.readAt > readAt),
    ),
  ];
};

const outcomeOf = (status: number) =>
  status === 429
    ? "rateLimited"
    : status === 403
      ? "forbidden"
      : status >= 200 && status < 300
        ? "ok"
        : "httpError";

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

export const make = Effect.fn("ClaudeUsageCache.make")(function* ({
  dir,
  machine,
}: {
  readonly dir: string;
  readonly machine: { readonly hostname: string; readonly environmentId: string | undefined };
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const lock = yield* Semaphore.make(1);
  const logLock = yield* Semaphore.make(1);
  const accounts = new Map<
    string,
    {
      readonly state: SynchronizedRef.SynchronizedRef<Stored>;
      readonly reads: Semaphore.Semaphore;
    }
  >();
  const fileFor = (key: string) => path.join(dir, `${key}.json`);
  const logFile = path.join(dir, REQUEST_LOG);
  const rotatedLogFile = path.join(dir, REQUEST_LOG_ROTATED);

  const account = (key: string) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const existing = accounts.get(key);
        if (existing) return existing;
        const contents = yield* fs
          .readFileString(fileFor(key))
          .pipe(Effect.orElseSucceed(() => ""));
        const now = yield* Clock.currentTimeMillis;
        const decoded = yield* decodeStored(contents).pipe(
          Effect.flatMap((current) =>
            decodeSingleTokenStored(contents).pipe(
              Effect.map((single) => withSingleToken({ stored: current, single, now })),
              Effect.orElseSucceed(() => current),
            ),
          ),
          Effect.catch(() => decodeLegacyStored(contents).pipe(Effect.map(fromLegacy))),
          Effect.orElseSucceed(() => EMPTY),
        );
        const stored = clampToNow({ stored: decoded, now });
        const created = {
          state: yield* SynchronizedRef.make(stored),
          reads: yield* Semaphore.make(1),
        };
        accounts.set(key, created);
        return created;
      }),
    );

  const change = ({
    key,
    next,
  }: {
    readonly key: string;
    readonly next: (stored: Stored) => Stored;
  }) =>
    account(key).pipe(
      Effect.flatMap(({ state }) =>
        SynchronizedRef.updateEffect(state, (stored) => {
          const updated = next(stored);
          return encodeStored(updated).pipe(
            Effect.flatMap((contents) =>
              writeFileStringAtomically({ filePath: fileFor(key), contents }),
            ),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.ignore({ log: true }),
            Effect.as(updated),
          );
        }),
      ),
    );

  const requestsLastHour = ({
    tokenKey,
    now,
  }: {
    readonly tokenKey: string;
    readonly now: number;
  }) =>
    Effect.forEach([rotatedLogFile, logFile], (file) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
    ).pipe(
      Effect.map(
        (contents) =>
          contents
            .join("")
            .split("\n")
            .flatMap((line) => Option.toArray(decodeLoggedRequest(line)))
            .filter(
              (entry) =>
                entry.tokenKey === tokenKey &&
                entry.skipped === undefined &&
                now - Date.parse(entry.at) < HOUR_MS,
            ).length,
      ),
    );

  const appendLog = (line: Readonly<Record<string, unknown>>) =>
    logLock.withPermits(1)(
      Effect.gen(function* () {
        const size = yield* fs.stat(logFile).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0),
        );
        const text = `${yield* encodeLogLine(line)}\n`;
        if (size > 0 && size + text.length > REQUEST_LOG_MAX_BYTES) {
          yield* fs.rename(logFile, rotatedLogFile);
        }
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(logFile, text, { flag: "a" });
      }).pipe(Effect.ignore({ log: true })),
    );

  const identity = ({
    key,
    tokenKey,
    instanceId,
    reason,
  }: {
    readonly key: string;
    readonly tokenKey: string;
    readonly instanceId: string;
    readonly reason: ClaudeUsageReadReason;
  }) => ({
    machine: {
      hostname: machine.hostname,
      ...(machine.environmentId ? { environmentId: machine.environmentId } : {}),
    },
    tokenKey: tokenKey.slice(0, 12),
    account: key.slice(0, 12),
    instanceId,
    reason,
  });

  const record = Effect.fn("ClaudeUsageCache.record")(function* ({
    key,
    update,
  }: {
    readonly key: string;
    readonly update: ProviderUsageLimitsReport;
  }) {
    const readAt = Date.parse(update.checkedAt);
    if (update.windows.length === 0 || !Number.isFinite(readAt)) return;
    yield* change({
      key,
      next: (stored) => ({
        ...stored,
        windows: newestWindows({
          stored: stored.windows,
          windows: update.windows,
          readAt,
          replace: false,
        }),
        ...(readAt >= (stored.updatedAt ?? 0) ? { updatedAt: readAt, updatedBy: "turn" } : {}),
      }),
    });
  });

  const readThrough = Effect.fn("ClaudeUsageCache.readThrough")(function* ({
    key,
    instanceId,
    reason,
    source,
    renew,
    query,
  }: {
    readonly key: string;
    readonly instanceId: string;
    readonly reason: ClaudeUsageReadReason;
    readonly source: { readonly tokenKey: string; readonly send: ClaudeUsageSend | undefined };
    readonly renew: Effect.Effect<ReadSource | undefined>;
    readonly query: string;
  }) {
    const { state, reads } = yield* account(key);
    return yield* reads.withPermits(1)(
      Effect.gen(function* () {
        const stored = yield* SynchronizedRef.get(state);
        const now = yield* Clock.currentTimeMillis;
        const decided = policyFor({ stored, tokenKey: source.tokenKey, now });
        const touchedAt = latest(stored.updatedAt, stored.lastRequestAt);
        const endpointTouchedAt = latest(stored.endpointReadAt, stored.lastRequestAt);
        const within = (time: number | undefined) =>
          time !== undefined && now - time < decided.spacingMs;
        const skipped = isBlocked({ stored, now })
          ? "blocked"
          : reason !== "redemption" && within(touchedAt) && within(endpointTouchedAt)
            ? stored.updatedBy === "turn" && (stored.updatedAt ?? 0) > (endpointTouchedAt ?? 0)
              ? "recent"
              : "spacing"
            : undefined;
        if (skipped) {
          yield* appendLog({
            at: isoAt(now),
            ...identity({ key, tokenKey: source.tokenKey, instanceId, reason }),
            skipped,
            readingAgeMs: stored.updatedAt === undefined ? null : now - stored.updatedAt,
            endpointAgeMs: stored.endpointReadAt === undefined ? null : now - stored.endpointReadAt,
            minSpacingMs: decided.spacingMs,
            ...(stored.blockedUntil === undefined
              ? {}
              : { blockedUntil: isoAt(stored.blockedUntil) }),
          });
          return;
        }
        const chosen: ReadSource | undefined = source.send
          ? { tokenKey: source.tokenKey, send: source.send, renewed: false }
          : yield* renew;
        if (!chosen) return;
        const sentAt = yield* Clock.currentTimeMillis;
        const current = yield* SynchronizedRef.get(state);
        const policy = policyFor({ stored: current, tokenKey: chosen.tokenKey, now: sentAt });
        if (isBlocked({ stored: current, now: sentAt })) return;
        const url = query ? `${USAGE_URL}?${query}` : USAGE_URL;
        const answer = yield* chosen.send(url).pipe(Effect.timeout("10 seconds"), Effect.result);
        const durationMs = (yield* Clock.currentTimeMillis) - sentAt;
        const status = Result.isSuccess(answer) ? answer.success.status : null;
        const headers = Result.isSuccess(answer) ? answer.success.headers : {};
        const usage =
          Result.isSuccess(answer) && outcomeOf(answer.success.status) === "ok"
            ? yield* decodeUsage(answer.success.body).pipe(Effect.result)
            : undefined;
        const outcome =
          status === null
            ? "networkError"
            : usage && Result.isFailure(usage)
              ? "decodeError"
              : outcomeOf(status);
        const refused = outcome === "rateLimited" || outcome === "forbidden";
        const refusedUntil = retryUntil({ retryAfter: headers["retry-after"], now: sentAt });
        const next =
          outcome === "ok"
            ? afterSuccess({ policy, now: sentAt })
            : refused
              ? afterRefusal({
                  policy,
                  lastRequestAt: current.lastRequestAt,
                  blockedUntil: refusedUntil,
                  now: sentAt,
                })
              : { ...policy, lastRequestAt: sentAt };
        const requested = (stored: Stored): Stored => {
          const { blockedUntil: _blockedUntil, ...rest } = withPolicy({
            stored,
            tokenKey: chosen.tokenKey,
            policy: next,
            now: sentAt,
          });
          return {
            ...rest,
            lastRequestAt: Math.max(stored.lastRequestAt ?? 0, sentAt),
            ...(refused
              ? { blockedUntil: refusedUntil }
              : stored.blockedUntil !== undefined && stored.blockedUntil > sentAt
                ? { blockedUntil: stored.blockedUntil }
                : {}),
          };
        };
        yield* appendLog({
          at: isoAt(sentAt),
          durationMs,
          ...identity({ key, tokenKey: chosen.tokenKey, instanceId, reason }),
          variant: query,
          status,
          retryAfterSeconds: headers["retry-after"] ?? null,
          ...(headers["cf-ray"] ? { cfRay: headers["cf-ray"] } : {}),
          ...(headers["request-id"] ? { requestId: headers["request-id"] } : {}),
          outcome,
          sinceLastRequestMs:
            policy.lastRequestAt === undefined ? null : sentAt - policy.lastRequestAt,
          sinceLastSuccessMs: policy.lastReadAt === undefined ? null : sentAt - policy.lastReadAt,
          requestsLastHour:
            (yield* requestsLastHour({ tokenKey: chosen.tokenKey.slice(0, 12), now: sentAt })) + 1,
          minSpacingMsBefore: policy.spacingMs,
          minSpacingMsAfter: next.spacingMs,
          renewed: chosen.renewed,
        });
        if (outcome !== "ok") {
          yield* Effect.logWarning("Claude usage read failed.", {
            outcome,
            status: status ?? "none",
          });
        }
        const read = usage && Result.isSuccess(usage) ? usage.success : undefined;
        if (!read) {
          yield* change({ key, next: requested });
          return answer;
        }
        const { limits } = claudeOauthUsageToLimits({ usage: read, checkedAt: isoAt(sentAt) });
        const credits =
          query === LOGIN_QUERY
            ? claudeResetCreditsToContract(read.cedar_ember, sentAt)
            : undefined;
        yield* change({
          key,
          next: (latestStored) => {
            const {
              resetCredits: _credits,
              zeroSpendCap: _zero,
              ...rest
            } = requested(latestStored);
            return {
              ...rest,
              windows: newestWindows({
                stored: latestStored.windows,
                windows: limits.windows,
                readAt: sentAt,
                replace: true,
              }),
              ...(credits ? { resetCredits: credits } : {}),
              ...(limits.zeroSpendCap ? { zeroSpendCap: true } : {}),
              ...(sentAt >= (latestStored.updatedAt ?? 0)
                ? { updatedAt: sentAt, updatedBy: "read" as const }
                : {}),
              endpointReadAt: Math.max(latestStored.endpointReadAt ?? 0, sentAt),
            };
          },
        });
        return answer;
      }),
    );
  });

  const limitsOf = Effect.fn("ClaudeUsageCache.limits")(function* ({
    key,
    expired,
  }: {
    readonly key: string | undefined;
    readonly expired: boolean;
  }) {
    const stored =
      key === undefined ? EMPTY : yield* SynchronizedRef.get((yield* account(key)).state);
    const now = yield* Clock.currentTimeMillis;
    const windows = stored.windows.filter(
      ({ window }) => window.resetsAt === undefined || Date.parse(window.resetsAt) > now,
    );
    if (windows.length > 0) {
      return {
        ...makeUsageLimits({
          checkedAt: isoAt(
            Math.min(
              ...windows.map((entry) => entry.readAt),
              ...(stored.resetCredits && stored.endpointReadAt !== undefined
                ? [stored.endpointReadAt]
                : []),
            ),
          ),
          windows: windows.map((entry) => entry.window),
        }),
        ...(stored.zeroSpendCap ? { zeroSpendCap: true } : {}),
        ...(stored.resetCredits ? { resetCredits: stored.resetCredits } : {}),
      } satisfies ServerProviderUsageLimits;
    }
    const message = isBlocked({ stored, now })
      ? CLAUDE_USAGE_RATE_LIMITED_MESSAGE
      : expired
        ? CLAUDE_SIGN_IN_EXPIRED_MESSAGE
        : undefined;
    return makeUnavailableUsageLimits({
      checkedAt: isoAt(now),
      reason: "probeFailed",
      ...(message ? { message } : {}),
    });
  });

  const tokenKeyOf = (token: ClaudeLoginToken) =>
    sha256Hex(token.accessToken).pipe(Effect.provideService(Digest.Digest, digest));

  const loginSend = ({
    token,
    version,
    httpClient,
  }: {
    readonly token: ClaudeLoginToken;
    readonly version: string;
    readonly httpClient: HttpClient.HttpClient;
  }) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now): ClaudeUsageSend | undefined =>
        claudeLoginTokenUsable({ token, now })
          ? (url) =>
              httpClient
                .execute(
                  HttpClientRequest.get(url.split("?")[0] ?? url, {
                    urlParams: Object.fromEntries(new URLSearchParams(url.split("?")[1] ?? "")),
                  }).pipe(withClaudeHeaders(token.accessToken, version)),
                )
                .pipe(
                  Effect.flatMap((response) =>
                    response.text.pipe(
                      Effect.map((body) => ({
                        status: response.status,
                        headers: response.headers,
                        body,
                      })),
                    ),
                  ),
                )
          : undefined,
      ),
    );

  const readLogin = Effect.fn("ClaudeUsageCache.readLogin")(function* ({
    key,
    instanceId,
    reason,
    token,
    version,
    renew,
  }: {
    readonly key: string;
    readonly instanceId: string;
    readonly reason: "limitsView" | "redemption";
    readonly token: ClaudeLoginToken;
    readonly version: string;
    readonly renew: Effect.Effect<ClaudeLoginToken | undefined>;
  }) {
    const httpClient = yield* HttpClient.HttpClient;
    yield* readThrough({
      key,
      instanceId,
      reason,
      query: LOGIN_QUERY,
      source: {
        tokenKey: yield* tokenKeyOf(token),
        send: yield* loginSend({ token, version, httpClient }),
      },
      renew: Effect.gen(function* () {
        const renewed = yield* renew;
        const send = renewed
          ? yield* loginSend({ token: renewed, version, httpClient })
          : undefined;
        return renewed && send
          ? { tokenKey: yield* tokenKeyOf(renewed), send, renewed: true }
          : undefined;
      }),
    });
  });

  const loginLimits = Effect.fn("ClaudeUsageCache.loginLimits")(function* ({
    key,
    token,
  }: {
    readonly key: string | undefined;
    readonly token: ClaudeLoginToken | undefined;
  }) {
    const now = yield* Clock.currentTimeMillis;
    return yield* limitsOf({
      key,
      expired: token !== undefined && !claudeLoginTokenUsable({ token, now }),
    });
  });

  const readHub = Effect.fn("ClaudeUsageCache.readHub")(function* ({
    key,
    instanceId,
    send,
  }: {
    readonly key: string;
    readonly instanceId: string;
    readonly send: ClaudeUsageSend;
  }) {
    const answer = yield* readThrough({
      key,
      instanceId,
      reason: "hubRefresh",
      query: "",
      source: { tokenKey: key, send },
      renew: Effect.undefined,
    });
    return { answer, limits: yield* limitsOf({ key, expired: false }) };
  });

  const remembered = new Map<string, ClaudeLoginAccount | undefined>();
  const loginFile = (source: string) =>
    sha256Hex(source).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.map((name) => path.join(dir, "logins", `${name}.json`)),
    );

  const rememberedLogin = Effect.fn("ClaudeUsageCache.rememberedLogin")(function* (source: string) {
    if (remembered.has(source)) return remembered.get(source);
    const account = yield* fs.readFileString(yield* loginFile(source)).pipe(
      Effect.flatMap(decodeRememberedLogin),
      Effect.orElseSucceed(() => undefined),
    );
    remembered.set(source, account);
    return account;
  }, lock.withPermits(1));

  const rememberLogin = Effect.fn("ClaudeUsageCache.rememberLogin")(function* ({
    source,
    account,
  }: {
    readonly source: string;
    readonly account: ClaudeLoginAccount;
  }) {
    const known = yield* rememberedLogin(source);
    if (
      known?.credentialFingerprint === account.credentialFingerprint &&
      known.email === account.email &&
      known.workspaceId === account.workspaceId
    ) {
      return;
    }
    const kept = {
      credentialFingerprint: account.credentialFingerprint,
      ...(account.email ? { email: account.email } : {}),
      ...(account.workspaceId ? { workspaceId: account.workspaceId } : {}),
    };
    remembered.set(source, kept);
    yield* encodeRememberedLogin(kept).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (contents) {
          return yield* writeFileStringAtomically({ filePath: yield* loginFile(source), contents });
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.ignore({ log: true }),
    );
  });

  return { record, readLogin, loginLimits, readHub, rememberedLogin, rememberLogin };
});

export class ClaudeUsageCache extends Context.Service<
  ClaudeUsageCache,
  Effect.Success<ReturnType<typeof make>>
>()("t3/provider/claudeAccountUsage/ClaudeUsageCache") {}

export const layer = Layer.effect(
  ClaudeUsageCache,
  Effect.gen(function* () {
    const { stateDir, environmentIdPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const environmentId = yield* fs.readFileString(environmentIdPath).pipe(
      Effect.map((contents) => contents.trim() || undefined),
      Effect.orElseSucceed(() => undefined),
    );
    return yield* make({
      dir: (yield* Path.Path).join(stateDir, "claude-usage"),
      machine: { hostname: yield* HostProcess.Hostname, environmentId },
    });
  }),
);

export const layerTest = Layer.effect(
  ClaudeUsageCache,
  Effect.gen(function* () {
    return yield* make({
      dir: yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
      machine: { hostname: "test", environmentId: undefined },
    });
  }),
);
