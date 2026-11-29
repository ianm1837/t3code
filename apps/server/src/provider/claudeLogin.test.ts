import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vite-plus/test";

import {
  type ClaudeKeychainResult,
  claudeAccountFingerprint,
  claudeKeychainItem,
  claudeLoginAccount,
  claudeUnverifiedLoginFingerprint,
  makeClaudeKeychainToken,
  makeClaudeLoginIdentity,
  readClaudeLoginToken,
  readClaudeRateLimitHeaders,
} from "./claudeLogin.ts";

const personal = {
  uuid: "dd9f4db9-0000-4000-8000-000000000001",
  email: "personal@example.com",
  organization: "60b1fad9-0000-4000-8000-000000000001",
};
const contact = {
  uuid: "e591b4b2-0000-4000-8000-000000000002",
  email: "contact@example.com",
  organization: "53d4f437-0000-4000-8000-000000000002",
};

const profileServer = (accounts: Record<string, typeof personal | "rateLimited">) => {
  const requests: Array<string> = [];
  const client = HttpClient.make((request) => {
    const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
    requests.push(`${request.url} ${token}`);
    const account = accounts[token];
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        account === undefined
          ? new Response("{}", { status: 401 })
          : account === "rateLimited"
            ? new Response("{}", { status: 429, headers: { "retry-after": "7200" } })
            : Response.json({
                account: { uuid: account.uuid, email: account.email },
                organization: { uuid: account.organization },
              }),
      ),
    );
  });
  return { requests, client };
};

const writeLogin = Effect.fn("writeLogin")(function* ({
  dir,
  accessToken,
  expiresAt = Date.parse("1970-01-02T00:00:00.000Z"),
  accountUuid,
  organizationUuid,
}: {
  readonly dir: string;
  readonly accessToken: string;
  readonly expiresAt?: number;
  readonly accountUuid?: string;
  readonly organizationUuid?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(
    path.join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken,
        expiresAt,
        ...(accountUuid ? { accountUuid } : {}),
        ...(organizationUuid ? { organizationUuid } : {}),
      },
    }),
  );
});

const fileIdentity = Effect.fn("fileIdentity")(function* ({
  dir,
  accountConfigPath,
}: {
  readonly dir: string;
  readonly accountConfigPath: string;
}) {
  const readToken = readClaudeLoginToken(dir).pipe(
    Effect.provideService(FileSystem.FileSystem, yield* FileSystem.FileSystem),
    Effect.provideService(Path.Path, yield* Path.Path),
  );
  return yield* makeClaudeLoginIdentity({ key: `file\0${dir}`, readToken, accountConfigPath });
});

const keychainRunner = (answers: Array<ClaudeKeychainResult | undefined>) => {
  const calls: Array<ReadonlyArray<string>> = [];
  return {
    calls,
    run: ({ args }: { readonly args: ReadonlyArray<string> }) =>
      Effect.sync(() => {
        calls.push(args);
        return answers.shift();
      }),
  };
};

effectIt.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "makeClaudeLoginIdentity",
  (it) => {
    it.effect("names the account behind a login's own token, once per token", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const dir = path.join(root, ".claude-personal");
        const accountConfigPath = path.join(root, ".claude.json");
        yield* fs.writeFileString(
          accountConfigPath,
          JSON.stringify({
            oauthAccount: { accountUuid: contact.uuid, emailAddress: contact.email },
          }),
        );
        yield* writeLogin({ dir, accessToken: "personal-token" });
        const server = profileServer({ "personal-token": personal, "contact-token": contact });
        const identify = yield* fileIdentity({ dir, accountConfigPath });
        const resolve = identify("2.1.330").pipe(
          Effect.provideService(HttpClient.HttpClient, server.client),
        );

        const expected = {
          identity: {
            accountUuid: personal.uuid,
            email: personal.email,
            organizationUuid: personal.organization,
          },
          token: expect.objectContaining({ accessToken: "personal-token" }),
        };
        expect(yield* resolve).toEqual(expected);
        expect(yield* resolve).toEqual(expected);
        const sameFolder = yield* fileIdentity({ dir, accountConfigPath });
        expect(
          yield* sameFolder("2.1.330").pipe(
            Effect.provideService(HttpClient.HttpClient, server.client),
          ),
        ).toEqual(expected);
        expect(server.requests).toEqual([
          "https://api.anthropic.com/api/oauth/profile personal-token",
        ]);

        yield* writeLogin({ dir, accessToken: "contact-token" });
        expect((yield* resolve)?.identity.email).toBe(contact.email);
        expect(server.requests).toHaveLength(2);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );

    it.effect("trusts the shared account only when the login's token names the same account", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const dir = path.join(root, ".claude");
        const accountConfigPath = path.join(root, ".claude.json");
        yield* fs.writeFileString(
          accountConfigPath,
          JSON.stringify({
            oauthAccount: {
              accountUuid: personal.uuid,
              emailAddress: personal.email,
              organizationUuid: personal.organization,
            },
          }),
        );
        yield* writeLogin({
          dir,
          accessToken: "personal-token",
          accountUuid: personal.uuid,
          organizationUuid: personal.organization,
        });
        const server = profileServer({});
        const identify = yield* fileIdentity({ dir, accountConfigPath });
        const resolve = identify("2.1.330").pipe(
          Effect.provideService(HttpClient.HttpClient, server.client),
        );
        const confirmed = {
          accountUuid: personal.uuid,
          email: personal.email,
          organizationUuid: personal.organization,
        };
        expect(yield* resolve).toEqual({
          identity: confirmed,
          token: expect.objectContaining({ accessToken: "personal-token" }),
        });

        yield* writeLogin({
          dir,
          accessToken: "other-token",
          accountUuid: contact.uuid,
          organizationUuid: contact.organization,
        });
        expect(yield* resolve).toEqual({
          identity: {
            accountUuid: contact.uuid,
            email: undefined,
            organizationUuid: contact.organization,
          },
          token: expect.objectContaining({ accessToken: "other-token" }),
        });
        yield* writeLogin({ dir, accessToken: "unstamped-org-token", accountUuid: personal.uuid });
        expect(yield* resolve).toEqual({ identity: confirmed, token: undefined });
        expect(server.requests).toEqual([
          "https://api.anthropic.com/api/oauth/profile other-token",
          "https://api.anthropic.com/api/oauth/profile unstamped-org-token",
        ]);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );

    it.effect("waits out a refused profile lookup and never uses an expired token", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const dir = path.join(root, "login");
        const accountConfigPath = path.join(root, ".claude.json");
        const server = profileServer({ "limited-token": "rateLimited" });
        const identify = yield* fileIdentity({ dir, accountConfigPath });
        const resolve = identify("2.1.330").pipe(
          Effect.provideService(HttpClient.HttpClient, server.client),
        );

        yield* writeLogin({ dir, accessToken: "expired-token", expiresAt: 0 });
        expect(yield* resolve).toBeUndefined();
        expect(server.requests).toEqual([]);

        yield* writeLogin({ dir, accessToken: "limited-token" });
        expect(yield* resolve).toBeUndefined();
        yield* TestClock.adjust("119 minutes");
        expect(yield* resolve).toBeUndefined();
        expect(server.requests).toHaveLength(1);
        yield* TestClock.adjust("2 minutes");
        expect(yield* resolve).toBeUndefined();
        expect(server.requests).toHaveLength(2);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );

    it.effect(
      "keeps the last confirmed account while a rotated or expired token is unconfirmed",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const dir = path.join(root, "login");
          const server = profileServer({
            "personal-token": personal,
            "rotated-token": "rateLimited",
          });
          const identify = yield* fileIdentity({
            dir,
            accountConfigPath: path.join(root, ".claude.json"),
          });
          const resolve = identify("2.1.330").pipe(
            Effect.provideService(HttpClient.HttpClient, server.client),
          );
          yield* writeLogin({ dir, accessToken: "personal-token" });
          expect((yield* resolve)?.token?.accessToken).toBe("personal-token");

          const kept = {
            identity: {
              accountUuid: personal.uuid,
              email: personal.email,
              organizationUuid: personal.organization,
            },
            token: undefined,
          };
          yield* writeLogin({ dir, accessToken: "rotated-token" });
          expect(yield* resolve).toEqual(kept);
          yield* writeLogin({ dir, accessToken: "expired-token", expiresAt: 0 });
          expect(yield* resolve).toEqual(kept);
          expect(server.requests).toHaveLength(2);
        }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );

    it.effect("reads a login from the Keychain item Claude Code names after its dir", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const item = yield* claudeKeychainItem({
          storageDir: "/Users/dev/.claude-personal",
          user: "dev",
        });
        expect(item).toEqual({ service: "Claude Code-credentials-402de754", account: "dev" });
        expect(yield* claudeKeychainItem({ storageDir: undefined, user: "dev user" })).toEqual({
          service: "Claude Code-credentials",
          account: "claude-code-user",
        });

        const secret = JSON.stringify({
          claudeAiOauth: { accessToken: "personal-token", expiresAt: 86_400_000 },
        });
        const keychain = keychainRunner([
          { code: 0, stdout: `${secret}\n`, timedOut: false },
          { code: 0, stdout: Buffer.from(secret).toString("hex"), timedOut: false },
        ]);
        const readToken = yield* makeClaudeKeychainToken({ ...item, run: keychain.run });
        const server = profileServer({ "personal-token": personal });
        const identify = yield* makeClaudeLoginIdentity({
          key: `keychain\0${root}`,
          readToken,
          accountConfigPath: path.join(root, ".claude.json"),
        });
        expect(
          (yield* identify("2.1.330").pipe(
            Effect.provideService(HttpClient.HttpClient, server.client),
          ))?.identity.email,
        ).toBe(personal.email);
        expect((yield* readToken)?.accessToken).toBe("personal-token");
        expect(keychain.calls).toEqual([
          ["find-generic-password", "-a", "dev", "-w", "-s", "Claude Code-credentials-402de754"],
          ["find-generic-password", "-a", "dev", "-w", "-s", "Claude Code-credentials-402de754"],
        ]);
      }),
    );

    it.effect(
      "stops asking the Keychain for 30 minutes after a missing, denied or stuck read",
      () =>
        Effect.gen(function* () {
          for (const [index, failure] of [
            { code: 44, stdout: "", timedOut: false },
            { code: 51, stdout: "", timedOut: false },
            { code: null, stdout: "", timedOut: true },
            { code: 0, stdout: "not json", timedOut: false },
            undefined,
          ].entries()) {
            const keychain = keychainRunner([failure]);
            const readToken = yield* makeClaudeKeychainToken({
              service: "Claude Code-credentials-402de754",
              account: `failing-${index}`,
              run: keychain.run,
            });
            expect(yield* readToken).toBeUndefined();
            yield* TestClock.adjust("29 minutes");
            expect(yield* readToken).toBeUndefined();
            expect(keychain.calls).toHaveLength(1);
            yield* TestClock.adjust("1 minute");
            expect(yield* readToken).toBeUndefined();
            expect(keychain.calls).toHaveLength(2);
          }
        }),
    );

    it.effect(
      "reads the Fable window with a Fable message and falls back to Haiku when refused",
      () =>
        Effect.gen(function* () {
          const send = (fableStatus: number) =>
            Effect.gen(function* () {
              const models: Array<string> = [];
              const client = HttpClient.make((request) =>
                Effect.sync(() => {
                  const body =
                    request.body._tag === "Uint8Array"
                      ? new TextDecoder().decode(request.body.body)
                      : "{}";
                  const model = (JSON.parse(body) as { readonly model: string }).model;
                  models.push(model);
                  const fable = model === "claude-fable-5-2";
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json(
                      {},
                      {
                        status: fable ? fableStatus : 200,
                        headers: fable
                          ? {
                              "anthropic-ratelimit-unified-7d-utilization": "0.9",
                              "anthropic-ratelimit-unified-7d_oi-utilization": "1",
                            }
                          : { "anthropic-ratelimit-unified-7d-utilization": "0.52" },
                      },
                    ),
                  );
                }),
              );
              const { headers } = yield* readClaudeRateLimitHeaders({
                token: "personal-token",
                version: "2.1.330",
              }).pipe(Effect.provideService(HttpClient.HttpClient, client));
              return {
                models,
                weekly: headers["anthropic-ratelimit-unified-7d-utilization"],
                fable: headers["anthropic-ratelimit-unified-7d_oi-utilization"],
              };
            });
          expect(yield* send(200)).toEqual({
            models: ["claude-fable-5-2"],
            weekly: "0.9",
            fable: "1",
          });
          for (const refused of [400, 403, 404, 429, 500, 503, 529]) {
            expect(yield* send(refused)).toEqual({
              models: ["claude-fable-5-2", "claude-haiku-5-5"],
              weekly: "0.52",
              fable: "1",
            });
          }
        }),
    );

    it.effect("keys one account the same everywhere and an unread login by its machine", () =>
      Effect.gen(function* () {
        const identity = { accountUuid: personal.uuid, organizationUuid: personal.organization };
        expect(yield* claudeLoginAccount({ ...identity, email: personal.email })).toEqual({
          credentialFingerprint: yield* claudeAccountFingerprint(identity),
          email: personal.email,
          workspaceId: personal.organization,
        });
        expect(yield* claudeAccountFingerprint(identity)).not.toBe(
          yield* claudeAccountFingerprint({
            accountUuid: contact.uuid,
            organizationUuid: contact.organization,
          }),
        );
        const credentialsDir = "/home/dev/.claude-personal";
        expect(
          yield* claudeUnverifiedLoginFingerprint({ environmentId: "fwdev", credentialsDir }),
        ).not.toBe(
          yield* claudeUnverifiedLoginFingerprint({ environmentId: "neostor", credentialsDir }),
        );
      }),
    );
  },
);
