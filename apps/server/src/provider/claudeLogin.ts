import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { withClaudeHeaders } from "./claudeResetCredits.ts";
import { CLAUDE_LOGIN_RECHECK_MS } from "./claudeUsageLimits.ts";

const API_BASE = "https://api.anthropic.com";
const FABLE_READING_MODEL = "claude-fable-5-2";
const HAIKU_READING_MODEL = "claude-haiku-5-5";
const REFUSED_STATUSES = new Set([400, 403, 404, 429]);
const NO_HEADERS: Readonly<Record<string, string | undefined>> = {};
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

export const ClaudeKeychain = Context.Reference<ClaudeKeychainRunner | undefined>(
  "t3/provider/ClaudeKeychain",
  { defaultValue: () => undefined },
);

export const claudeKeychainItem = Effect.fn("claudeKeychainItem")(function* ({
  storageDir,
  user,
}: {
  readonly storageDir: string | undefined;
  readonly user: string | undefined;
}) {
  const suffix = storageDir
    ? `-${(yield* sha256Hex(storageDir.normalize("NFC"))).slice(0, 8)}`
    : "";
  return {
    service: `Claude Code-credentials${suffix}`,
    account: user && KEYCHAIN_ACCOUNT.test(user) ? user : "claude-code-user",
  };
});

const sharedLock = Semaphore.makeUnsafe(1);
const sharedState = new Map<string, SynchronizedRef.SynchronizedRef<never>>();

const sharedRef = <A>({ key, initial }: { readonly key: string; readonly initial: A }) =>
  sharedLock.withPermits(1)(
    Effect.gen(function* () {
      const existing = sharedState.get(key) as SynchronizedRef.SynchronizedRef<A> | undefined;
      if (existing) return existing;
      const created = yield* SynchronizedRef.make(initial);
      sharedState.set(key, created as unknown as SynchronizedRef.SynchronizedRef<never>);
      return created;
    }),
  );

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
  const retryAt = yield* sharedRef({ key: `keychain\0${service}\0${account}`, initial: 0 });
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

const readSharedAccount = Effect.fn("readSharedClaudeAccount")(function* (
  accountConfigPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(accountConfigPath).pipe(
    Effect.flatMap(decodeAccountConfig),
    Effect.map((config) => config.oauthAccount),
    Effect.orElseSucceed(() => undefined),
  );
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

const sendHeaderReading = Effect.fn("sendClaudeHeaderReading")(function* ({
  token,
  version,
  model,
}: {
  readonly token: string;
  readonly version: string;
  readonly model: string;
}) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(
    HttpClientRequest.post(`${API_BASE}/v1/messages`).pipe(
      withClaudeHeaders(token, version),
      HttpClientRequest.setHeaders({ "anthropic-version": "2023-06-01", "x-app": "cli" }),
      HttpClientRequest.bodyJsonUnsafe({
        model,
        max_tokens: 1,
        system: [
          { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
        ],
        messages: [{ role: "user", content: "hi" }],
      }),
    ),
  );
  yield* response.text.pipe(Effect.ignore);
  return { status: response.status, headers: response.headers };
});

export const readClaudeRateLimitHeaders = Effect.fn("readClaudeRateLimitHeaders")(
  function* ({ token, version }: { readonly token: string; readonly version: string }) {
    const preferred = yield* sendHeaderReading({ token, version, model: FABLE_READING_MODEL });
    const fallback = REFUSED_STATUSES.has(preferred.status)
      ? yield* sendHeaderReading({ token, version, model: HAIKU_READING_MODEL })
      : undefined;
    const headers = fallback ? { ...preferred.headers, ...fallback.headers } : preferred.headers;
    const status = (fallback ?? preferred).status;
    return {
      headers,
      retryAfterMs:
        status === 429
          ? parseRetryAfterMs({
              value: headers["retry-after"],
              now: yield* Clock.currentTimeMillis,
            })
          : undefined,
    };
  },
  Effect.timeout("30 seconds"),
  Effect.orElseSucceed(() => ({ headers: NO_HEADERS, retryAfterMs: undefined })),
);

export interface ClaudeLoginResolution {
  readonly identity: ClaudeLoginIdentity;
  readonly accessToken: string | undefined;
}

interface IdentityState {
  readonly confirmed: ClaudeLoginIdentity | undefined;
  readonly confirmedTokenKey: string | undefined;
  readonly failedTokenKey: string | undefined;
  readonly retryAt: number;
}

const NO_IDENTITY: IdentityState = {
  confirmed: undefined,
  confirmedTokenKey: undefined,
  failedTokenKey: undefined,
  retryAt: 0,
};

export const makeClaudeLoginIdentity = Effect.fn("makeClaudeLoginIdentity")(function* ({
  key,
  readToken,
  accountConfigPath,
}: {
  readonly key: string;
  readonly readToken: Effect.Effect<ClaudeLoginToken | undefined>;
  readonly accountConfigPath: string;
}) {
  const state = yield* sharedRef({ key: `identity\0${key}`, initial: NO_IDENTITY });
  return (version: string | undefined) =>
    SynchronizedRef.modifyEffect(state, (current) =>
      Effect.gen(function* () {
        const lastConfirmed = (): readonly [ClaudeLoginResolution | undefined, IdentityState] => [
          current.confirmed ? { identity: current.confirmed, accessToken: undefined } : undefined,
          current,
        ];
        const confirm = ({
          identity,
          accessToken,
          tokenKey,
        }: {
          readonly identity: ClaudeLoginIdentity;
          readonly accessToken: string;
          readonly tokenKey: string;
        }): readonly [ClaudeLoginResolution, IdentityState] => [
          { identity, accessToken },
          { ...current, confirmed: identity, confirmedTokenKey: tokenKey },
        ];
        const token = yield* readToken;
        if (!token) return lastConfirmed();
        const tokenKey = yield* sha256Hex(token.accessToken);
        const stamped =
          token.accountUuid && token.organizationUuid
            ? { accountUuid: token.accountUuid, organizationUuid: token.organizationUuid }
            : undefined;
        if (stamped) {
          const shared = yield* readSharedAccount(accountConfigPath);
          if (nonEmpty(shared?.accountUuid) === stamped.accountUuid) {
            return confirm({
              identity: { ...stamped, email: nonEmpty(shared?.emailAddress) },
              accessToken: token.accessToken,
              tokenKey,
            });
          }
        }
        if (current.confirmed && current.confirmedTokenKey === tokenKey) {
          return [
            { identity: current.confirmed, accessToken: token.accessToken },
            current,
          ] as const;
        }
        const now = yield* Clock.currentTimeMillis;
        const waiting = current.failedTokenKey === tokenKey && now < current.retryAt;
        let failed = current;
        if (!waiting && version && claudeLoginTokenUsable({ token, now })) {
          const { identity, retryAfterMs } = yield* fetchClaudeProfile({
            token: token.accessToken,
            version,
          });
          if (identity) return confirm({ identity, accessToken: token.accessToken, tokenKey });
          failed = {
            ...current,
            failedTokenKey: tokenKey,
            retryAt: now + Math.max(CLAUDE_LOGIN_RECHECK_MS, retryAfterMs ?? 0),
          };
        }
        if (stamped) {
          const email =
            current.confirmed?.accountUuid === stamped.accountUuid
              ? current.confirmed.email
              : undefined;
          return [
            { identity: { ...stamped, email }, accessToken: token.accessToken },
            failed,
          ] as const;
        }
        return [
          current.confirmed ? { identity: current.confirmed, accessToken: undefined } : undefined,
          failed,
        ] as const;
      }),
    );
});
