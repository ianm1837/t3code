import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { evaluateTailnetSignIn } from "./TailnetSignIn.ts";

const TCP_HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const tcpRow = (uid: number) =>
  `   0: 0100007F:C738 0100007F:0EBD 01 00000000:00000000 00:00000000 00000000 ${uid} 0 4242 1`;

const TAGS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "100.100.1.2": ["tag:person-alice"],
  "100.100.1.3": ["tag:server"],
  "100.100.1.4": ["tag:person-alice", "tag:server"],
  "100.100.1.5": ["tag:person-mallory"],
};

const base = {
  config: {
    logins: ["Alice@Example.com", "josé@example.com"],
    tagLogins: [
      { tag: "tag:person-alice", login: "alice@example.com" },
      { tag: "tag:person-mallory", login: "mallory@example.com" },
    ],
    origins: ["https://other.tail1234.ts.net"],
    proxyUid: 0,
  },
  remoteClientsAllowed: true,
  platform: "linux" as NodeJS.Platform,
  connection: {
    remote: { address: "127.0.0.1", port: 51000 },
    local: { address: "127.0.0.1", port: 3773 },
  },
  readTcpTables: Effect.succeed([`${TCP_HEADER}\n${tcpRow(0)}`]),
  readLocalAddresses: Effect.succeed(new Set(["127.0.0.1", "100.64.0.1"])),
  readServeRoutes: () =>
    Effect.succeed([{ servePort: 443, mount: "/", host: "host.tail1234.ts.net" }]),
  readNodeTags: (ip: string) => Effect.succeed(TAGS[ip] ?? []),
  headers: {
    "x-forwarded-for": "100.100.1.2",
    "x-forwarded-host": "host.tail1234.ts.net",
    "x-forwarded-proto": "https",
    "tailscale-user-login": "alice@example.com",
    origin: "https://host.tail1234.ts.net",
  } as Readonly<Record<string, string | undefined>>,
};

type Input = Parameters<typeof evaluateTailnetSignIn>[0];
const withHeaders = (headers: Readonly<Record<string, string | undefined>>): Partial<Input> => ({
  headers: { ...base.headers, ...headers },
});

describe("evaluateTailnetSignIn", () => {
  it.effect.each<{
    readonly name: string;
    readonly input: Partial<Input>;
    readonly login: string;
  }>([
    { name: "the server's own origin", input: {}, login: "alice@example.com" },
    {
      name: "no Origin header",
      input: withHeaders({ origin: undefined }),
      login: "alice@example.com",
    },
    {
      name: "the desktop app origin",
      input: withHeaders({ origin: "t3code://app" }),
      login: "alice@example.com",
    },
    {
      name: "a configured extra origin",
      input: withHeaders({ origin: "https://other.tail1234.ts.net" }),
      login: "alice@example.com",
    },
    {
      name: "a Q-encoded login and a Tailscale IPv6 address",
      input: withHeaders({
        "tailscale-user-login": "=?utf-8?q?jos=C3=A9@example.com?=",
        "x-forwarded-for": "fd7a:115c:a1e0::1",
      }),
      login: "josé@example.com",
    },
    {
      name: "a tagged device whose tag names an allowlisted login",
      input: withHeaders({ "tailscale-user-login": undefined }),
      login: "alice@example.com",
    },
  ])("signs in with $name", ({ input, login }) =>
    Effect.gen(function* () {
      const identity = yield* evaluateTailnetSignIn({ ...base, ...input });
      assert.strictEqual(identity.login, login);
    }),
  );

  it.effect.each<{
    readonly name: string;
    readonly input: Partial<Input>;
    readonly reason: string;
  }>([
    { name: "sign-in is not configured", input: { config: undefined }, reason: "disabled" },
    {
      name: "the allowlist is empty",
      input: { config: { ...base.config, logins: [] } },
      reason: "disabled",
    },
    {
      name: "managed policy keeps remote clients out",
      input: { remoteClientsAllowed: false },
      reason: "policy",
    },
    {
      name: "a Cloudflare tunnel carried it",
      input: withHeaders({ "cf-ray": "1" }),
      reason: "tunnel",
    },
    {
      name: "Tailscale Funnel carried it from the public internet",
      input: withHeaders({
        "tailscale-funnel-request": "?1",
        "tailscale-user-login": undefined,
      }),
      reason: "tunnel",
    },
    {
      name: "the peer is not loopback",
      input: {
        connection: {
          remote: { address: "100.100.1.2", port: 51000 },
          local: { address: "100.64.0.1", port: 3773 },
        },
      },
      reason: "peer_not_loopback",
    },
    {
      name: "another user's process forged the loopback request",
      input: { readTcpTables: Effect.succeed([`${TCP_HEADER}\n${tcpRow(1000)}`]) },
      reason: "proxy_owner",
    },
    {
      name: "the connection's owner cannot be read",
      input: { readTcpTables: Effect.succeed([TCP_HEADER]) },
      reason: "proxy_owner",
    },
    {
      name: "the platform cannot name the owner",
      input: { platform: "darwin" },
      reason: "proxy_owner",
    },
    {
      name: "X-Forwarded-For names more than one address",
      input: withHeaders({ "x-forwarded-for": "100.100.1.2, 100.100.1.3" }),
      reason: "forwarded_for",
    },
    {
      name: "X-Forwarded-For is not a tailnet address",
      input: withHeaders({ "x-forwarded-for": "192.168.1.5" }),
      reason: "forwarded_for",
    },
    {
      name: "the server called itself through its own tailnet name",
      input: withHeaders({ "x-forwarded-for": "100.64.0.1" }),
      reason: "self_address",
    },
    {
      name: "the login is not allowlisted",
      input: withHeaders({ "tailscale-user-login": "mallory@example.com" }),
      reason: "login",
    },
    {
      name: "a tagged device's tag names nobody",
      input: withHeaders({ "tailscale-user-login": undefined, "x-forwarded-for": "100.100.1.3" }),
      reason: "login",
    },
    {
      name: "a tagged device carries a second tag",
      input: withHeaders({ "tailscale-user-login": undefined, "x-forwarded-for": "100.100.1.4" }),
      reason: "login",
    },
    {
      name: "a tag names a login that is not allowlisted",
      input: withHeaders({ "tailscale-user-login": undefined, "x-forwarded-for": "100.100.1.5" }),
      reason: "login",
    },
    {
      name: "tags are not configured",
      input: {
        config: { ...base.config, tagLogins: [] },
        ...withHeaders({ "tailscale-user-login": undefined }),
      },
      reason: "login",
    },
    {
      name: "another user's process forged a tagged device's request",
      input: {
        readTcpTables: Effect.succeed([`${TCP_HEADER}\n${tcpRow(1000)}`]),
        ...withHeaders({ "tailscale-user-login": undefined }),
      },
      reason: "proxy_owner",
    },
    {
      name: "the login is a malformed encoded word",
      input: withHeaders({ "tailscale-user-login": "=?utf-8?q?alice=ZZ@example.com?=" }),
      reason: "login",
    },
    {
      name: "another site's page asked",
      input: withHeaders({ origin: "https://evil.example" }),
      reason: "origin",
    },
    {
      name: "a sandboxed page asked",
      input: withHeaders({ origin: "null" }),
      reason: "origin",
    },
    {
      name: "a raw TCP forward reaches this server",
      input: {
        readServeRoutes: (target) =>
          Effect.succeed(target.port === 3773 ? [{ servePort: 8443 }] : []),
      },
      reason: "tcp_forward",
    },
    {
      name: "the Serve configuration cannot be read",
      input: { readServeRoutes: () => Effect.undefined },
      reason: "serve_status",
    },
  ])("refuses when $name", ({ input, reason }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(evaluateTailnetSignIn({ ...base, ...input }));
      assert.strictEqual(error.reason, reason);
    }),
  );

  it.effect("refuses a request its headers rule out without reading the host", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evaluateTailnetSignIn({
          ...base,
          ...withHeaders({ "tailscale-user-login": "mallory@example.com" }),
          readTcpTables: Effect.die("read /proc"),
          readLocalAddresses: Effect.die("read addresses"),
          readServeRoutes: () => Effect.die("read Serve"),
        }),
      );
      assert.strictEqual(error.reason, "login");
    }),
  );
});
