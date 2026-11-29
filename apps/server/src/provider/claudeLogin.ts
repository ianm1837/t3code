import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { withClaudeHeaders } from "./claudeResetCredits.ts";
import { CLAUDE_LOGIN_RECHECK_MS } from "./claudeUsageLimits.ts";

const API_BASE = "https://api.anthropic.com";
const HEADER_READING_MODEL = "claude-haiku-5-5";
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

const Credentials = Schema.Struct({
  claudeAiOauth: Schema.optional(
    Schema.Struct({
      accessToken: Schema.optional(Schema.String),
      expiresAt: Schema.optional(Schema.Number),
      accountUuid: Schema.optional(Schema.String),
      organizationUuid: Schema.optional(Schema.String),
    }),
  ),
});
const decodeCredentials = Schema.decodeEffect(Schema.fromJsonString(Credentials));

const AccountConfig = Schema.Struct({
  oauthAccount: Schema.optional(
    Schema.Struct({
      accountUuid: Schema.optional(Schema.String),
      emailAddress: Schema.optional(Schema.String),
      organizationUuid: Schema.optional(Schema.String),
    }),
  ),
});
const decodeAccountConfig = Schema.decodeEffect(Schema.fromJsonString(AccountConfig));

const Profile = Schema.Struct({
  account: Schema.Struct({
    uuid: Schema.NonEmptyString,
    email: Schema.optional(Schema.String),
  }),
  organization: Schema.optional(Schema.Struct({ uuid: Schema.optional(Schema.String) })),
});

export interface ClaudeLoginIdentity {
  readonly accountUuid: string;
  readonly email?: string | undefined;
  readonly organizationUuid?: string | undefined;
}

export interface ClaudeLoginAccount {
  readonly credentialFingerprint: string;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
}

export interface ClaudeLoginToken {
  readonly accessToken: string;
  readonly expiresAt: number | undefined;
  readonly accountUuid: string | undefined;
  readonly organizationUuid: string | undefined;
}

const nonEmpty = (value: string | undefined) => value?.trim() || undefined;

const sha256Hex = Effect.fnUntraced(function* (text: string) {
  return Hex.encode(
    yield* (yield* Digest.Digest).digest(Digest.sha256, new TextEncoder().encode(text)),
  );
});

export const claudeAccountFingerprint = (identity: ClaudeLoginIdentity) =>
  sha256Hex(`claude-account\0${identity.accountUuid}\0${identity.organizationUuid ?? ""}`);

export const claudeUnverifiedLoginFingerprint = ({
  environmentId,
  credentialsDir,
}: {
  readonly environmentId: string;
  readonly credentialsDir: string;
}) => sha256Hex(`claude-secure-storage\0${environmentId}\0${credentialsDir}`);

export const claudeLoginAccount = (identity: ClaudeLoginIdentity) =>
  claudeAccountFingerprint(identity).pipe(
    Effect.map((credentialFingerprint): ClaudeLoginAccount => ({
      credentialFingerprint,
      ...(identity.email ? { email: identity.email } : {}),
      ...(identity.organizationUuid ? { workspaceId: identity.organizationUuid } : {}),
    })),
  );

const parseClaudeLoginToken = (contents: string) =>
  decodeCredentials(contents).pipe(
    Effect.map((credentials) => {
      const oauth = credentials.claudeAiOauth;
      const accessToken = nonEmpty(oauth?.accessToken);
      if (!accessToken) return undefined;
      return {
        accessToken,
        expiresAt: oauth?.expiresAt,
        accountUuid: nonEmpty(oauth?.accountUuid),
        organizationUuid: nonEmpty(oauth?.organizationUuid),
      } satisfies ClaudeLoginToken;
    }),
    Effect.orElseSucceed(() => undefined),
  );

export const readClaudeLoginToken = Effect.fn("readClaudeLoginToken")(function* (
  credentialsDir: string,
) {
  if ((yield* HostProcess.Platform) === "darwin") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(credentialsDir, ".credentials.json")).pipe(
    Effect.flatMap(parseClaudeLoginToken),
    Effect.orElseSucceed(() => undefined),
  );
});

export interface ClaudeKeychainResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly timedOut: boolean;
}

export type ClaudeKeychainRunner = (input: {
  readonly args: ReadonlyArray<string>;
}) => Effect.Effect<ClaudeKeychainResult | undefined>;

const KEYCHAIN_ACCOUNT = /^[a-zA-Z0-9._-]+$/;
const HEX_TEXT = /^(?:[0-9a-fA-F]{2})+$/;

export const claudeKeychainItem = Effect.fn("claudeKeychainItem")(function* ({
  secureStorageDir,
  user,
}: {
  readonly secureStorageDir: string;
  readonly user: string | undefined;
}) {
  const suffix = (yield* sha256Hex(secureStorageDir.normalize("NFC"))).slice(0, 8);
  return {
    service: `Claude Code-credentials-${suffix}`,
    account: user && KEYCHAIN_ACCOUNT.test(user) ? user : "claude-code-user",
  };
});

const keychainContents = (stdout: string) => {
  const trimmed = stdout.trim();
  if (!HEX_TEXT.test(trimmed)) return trimmed;
  const decoded = Hex.decodeString(trimmed);
  return Result.isSuccess(decoded) ? decoded.success : trimmed;
};

export const makeClaudeKeychainToken = Effect.fn("makeClaudeKeychainToken")(function* ({
  service,
  account,
  run,
}: {
  readonly service: string;
  readonly account: string;
  readonly run: ClaudeKeychainRunner;
}) {
  const retryAt = yield* SynchronizedRef.make(0);
  return SynchronizedRef.modifyEffect(retryAt, (allowedAt) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now < allowedAt) return [undefined, allowedAt] as const;
      const result = yield* run({
        args: ["find-generic-password", "-a", account, "-w", "-s", service],
      });
      const token =
        result && result.code === 0 && !result.timedOut
          ? yield* parseClaudeLoginToken(keychainContents(result.stdout))
          : undefined;
      return token ? ([token, 0] as const) : ([undefined, now + CLAUDE_LOGIN_RECHECK_MS] as const);
    }),
  );
});

export const claudeLoginTokenUsable = ({
  token,
  now,
}: {
  readonly token: ClaudeLoginToken;
  readonly now: number;
}) => token.expiresAt === undefined || token.expiresAt > now + TOKEN_EXPIRY_MARGIN_MS;

function parseRetryAfterMs({
  value,
  now,
}: {
  readonly value: string | undefined;
  readonly now: number;
}): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const millis = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - now;
  return Number.isFinite(millis) && millis > 0 ? millis : undefined;
}

const readStampedAccount = Effect.fn("readStampedClaudeAccount")(function* ({
  token,
  accountConfigPath,
}: {
  readonly token: ClaudeLoginToken;
  readonly accountConfigPath: string;
}) {
  if (!token.accountUuid || !token.organizationUuid) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const account = yield* fs.readFileString(accountConfigPath).pipe(
    Effect.flatMap(decodeAccountConfig),
    Effect.map((config) => config.oauthAccount),
    Effect.orElseSucceed(() => undefined),
  );
  if (nonEmpty(account?.accountUuid) !== token.accountUuid) return undefined;
  return {
    accountUuid: token.accountUuid,
    email: nonEmpty(account?.emailAddress),
    organizationUuid: token.organizationUuid,
  } satisfies ClaudeLoginIdentity;
});

const fetchClaudeProfile = Effect.fn("fetchClaudeProfile")(
  function* ({ token, version }: { readonly token: string; readonly version: string }) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(`${API_BASE}/api/oauth/profile`).pipe(
        withClaudeHeaders(token, version),
      ),
    );
    if (response.status !== 200) {
      return {
        identity: undefined,
        retryAfterMs: parseRetryAfterMs({
          value: response.headers["retry-after"],
          now: yield* Clock.currentTimeMillis,
        }),
      };
    }
    const profile = yield* HttpClientResponse.schemaBodyJson(Profile)(response);
    return {
      identity: {
        accountUuid: profile.account.uuid,
        email: nonEmpty(profile.account.email),
        organizationUuid: nonEmpty(profile.organization?.uuid),
      } satisfies ClaudeLoginIdentity,
      retryAfterMs: undefined,
    };
  },
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => ({ identity: undefined, retryAfterMs: undefined })),
);

export const readClaudeRateLimitHeaders = Effect.fn("readClaudeRateLimitHeaders")(
  function* ({ token, version }: { readonly token: string; readonly version: string }) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(`${API_BASE}/v1/messages`).pipe(
        withClaudeHeaders(token, version),
        HttpClientRequest.setHeaders({ "anthropic-version": "2023-06-01", "x-app": "cli" }),
        HttpClientRequest.bodyJsonUnsafe({
          model: HEADER_READING_MODEL,
          max_tokens: 1,
          system: [
            { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
          ],
          messages: [{ role: "user", content: "hi" }],
        }),
      ),
    );
    yield* response.text.pipe(Effect.ignore);
    return {
      headers: response.headers,
      retryAfterMs:
        response.status === 429
          ? parseRetryAfterMs({
              value: response.headers["retry-after"],
              now: yield* Clock.currentTimeMillis,
            })
          : undefined,
    };
  },
  Effect.timeout("20 seconds"),
  Effect.orElseSucceed(() => ({ headers: {}, retryAfterMs: undefined })),
);

interface CachedIdentity {
  readonly tokenKey: string;
  readonly identity: ClaudeLoginIdentity | undefined;
  readonly retryAt: number;
}

export const makeClaudeLoginIdentity = Effect.fn("makeClaudeLoginIdentity")(function* ({
  readToken,
  accountConfigPath,
}: {
  readonly readToken: Effect.Effect<ClaudeLoginToken | undefined>;
  readonly accountConfigPath: string;
}) {
  const cache = yield* SynchronizedRef.make<CachedIdentity | undefined>(undefined);
  return (version: string | undefined) =>
    SynchronizedRef.modifyEffect(cache, (cached) =>
      Effect.gen(function* () {
        const token = yield* readToken;
        if (!token) return [undefined, cached] as const;
        const stamped = yield* readStampedAccount({ token, accountConfigPath });
        if (stamped) return [stamped, cached] as const;
        const tokenKey = yield* sha256Hex(token.accessToken);
        const now = yield* Clock.currentTimeMillis;
        const known = cached?.tokenKey === tokenKey ? cached : undefined;
        if (known && (known.identity || now < known.retryAt)) {
          return [known.identity, known] as const;
        }
        if (!version || !claudeLoginTokenUsable({ token, now })) {
          return [undefined, known] as const;
        }
        const { identity, retryAfterMs } = yield* fetchClaudeProfile({
          token: token.accessToken,
          version,
        });
        const next: CachedIdentity = {
          tokenKey,
          identity,
          retryAt: now + Math.max(CLAUDE_LOGIN_RECHECK_MS, retryAfterMs ?? 0),
        };
        return [identity, next] as const;
      }),
    );
});
