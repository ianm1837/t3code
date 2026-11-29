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
  claudeAccountFingerprint,
  claudeLoginAccount,
  claudeUnverifiedLoginFingerprint,
  makeClaudeLoginIdentity,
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
}: {
  readonly dir: string;
  readonly accessToken: string;
  readonly expiresAt?: number;
  readonly accountUuid?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(
    path.join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken, expiresAt, ...(accountUuid ? { accountUuid } : {}) },
    }),
  );
});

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
        const identify = yield* makeClaudeLoginIdentity({ credentialsDir: dir, accountConfigPath });
        const resolve = identify("2.1.330").pipe(
          Effect.provideService(HttpClient.HttpClient, server.client),
        );

        const expected = {
          accountUuid: personal.uuid,
          email: personal.email,
          organizationUuid: personal.organization,
        };
        expect(yield* resolve).toEqual(expected);
        expect(yield* resolve).toEqual(expected);
        expect(server.requests).toEqual([
          "https://api.anthropic.com/api/oauth/profile personal-token",
        ]);

        yield* writeLogin({ dir, accessToken: "contact-token" });
        expect((yield* resolve)?.email).toBe(contact.email);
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
        yield* writeLogin({ dir, accessToken: "personal-token", accountUuid: personal.uuid });
        const server = profileServer({});
        const identify = yield* makeClaudeLoginIdentity({ credentialsDir: dir, accountConfigPath });
        const resolve = identify("2.1.330").pipe(
          Effect.provideService(HttpClient.HttpClient, server.client),
        );
        expect(yield* resolve).toEqual({
          accountUuid: personal.uuid,
          email: personal.email,
          organizationUuid: personal.organization,
        });

        yield* writeLogin({ dir, accessToken: "other-token", accountUuid: contact.uuid });
        expect(yield* resolve).toBeUndefined();
        expect(server.requests).toEqual([
          "https://api.anthropic.com/api/oauth/profile other-token",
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
        const identify = yield* makeClaudeLoginIdentity({ credentialsDir: dir, accountConfigPath });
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

    it.effect("reads no token from the macOS Keychain", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const dir = path.join(root, "login");
        yield* writeLogin({ dir, accessToken: "personal-token" });
        const server = profileServer({ "personal-token": personal });
        const identify = yield* makeClaudeLoginIdentity({
          credentialsDir: dir,
          accountConfigPath: path.join(root, ".claude.json"),
        });
        expect(
          yield* identify("2.1.330").pipe(
            Effect.provideService(HttpClient.HttpClient, server.client),
          ),
        ).toBeUndefined();
        expect(server.requests).toEqual([]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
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
