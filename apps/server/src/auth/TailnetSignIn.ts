import * as NodeNet from "node:net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSharedAddressSpaceHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import {
  PROC_NET_TCP_TABLES,
  procNetTcpConnectionOwner,
  type TcpConnectionEnd,
} from "@t3tools/shared/procNetTcp";
import {
  readTailscaleNodeTags,
  readTailscaleServeRoutesTo,
  type TailscaleServeRoute,
} from "@t3tools/tailscale";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { DESKTOP_RENDERER_ORIGINS } from "../httpCors.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { isLoopbackIpAddress, readConnectionEndsFromSource } from "./utils.ts";

const TailnetSignInRefusalReason = Schema.Literals([
  "disabled",
  "policy",
  "tunnel",
  "peer_not_loopback",
  "proxy_owner",
  "forwarded_for",
  "self_address",
  "login",
  "origin",
  "serve_status",
  "tcp_forward",
]);
type TailnetSignInRefusalReason = typeof TailnetSignInRefusalReason.Type;

export interface TailnetIdentity {
  readonly login: string;
  readonly ip: string;
}

export class TailnetSignInRefusedError extends Schema.TaggedError<TailnetSignInRefusedError>()(
  "TailnetSignInRefusedError",
  { reason: TailnetSignInRefusalReason },
) {
  override get message(): string {
    return `Tailnet sign-in was refused (${this.reason}).`;
  }
}

const SERVE_STATUS_TTL = Duration.seconds(5);

const ENCODED_WORD = /^=\?utf-8\?q\?([^?]*)\?=$/i;

const decodeTailscaleUserLogin = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("=?")) return /^[\x21-\x7e]+$/.test(trimmed) ? trimmed : undefined;
  const bytes: Array<number> = [];
  for (const word of trimmed.split(/\s+/)) {
    const text = ENCODED_WORD.exec(word)?.[1];
    if (text === undefined) return undefined;
    for (let index = 0; index < text.length; index++) {
      const character = text[index]!;
      if (character === "_") {
        bytes.push(0x20);
      } else if (character === "=") {
        const hex = text.slice(index + 1, index + 3);
        if (!/^[\da-f]{2}$/i.test(hex)) return undefined;
        bytes.push(Number.parseInt(hex, 16));
        index += 2;
      } else if (/[\x21-\x7e]/.test(character)) {
        bytes.push(character.charCodeAt(0));
      } else {
        return undefined;
      }
    }
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
};

const toOrigin = (value: string): string | undefined => {
  try {
    const origin = new URL(value).origin;
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
};

const firstHeaderValue = (value: string | undefined) => value?.split(",")[0]?.trim() || undefined;

const isAllowedOrigin = ({
  headers,
  extraOrigins,
}: {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly extraOrigins: ReadonlyArray<string>;
}): boolean => {
  const origin = headers.origin;
  if (origin === undefined) return true;
  const forwardedHost = firstHeaderValue(headers["x-forwarded-host"]);
  const forwardedProto =
    firstHeaderValue(headers["x-forwarded-proto"]) === "https" ? "https" : "http";
  const allowed = new Set<string>(DESKTOP_RENDERER_ORIGINS);
  const ownOrigin = forwardedHost ? toOrigin(`${forwardedProto}://${forwardedHost}`) : undefined;
  if (ownOrigin) allowed.add(ownOrigin);
  for (const extra of extraOrigins) {
    const normalized = toOrigin(extra);
    if (normalized) allowed.add(normalized);
  }
  return allowed.has(origin) || allowed.has(toOrigin(origin) ?? "");
};

const refuse = (reason: TailnetSignInRefusalReason) =>
  Effect.fail(new TailnetSignInRefusedError({ reason }));

export const evaluateTailnetSignIn = Effect.fn("TailnetSignIn.evaluate")(function* ({
  config,
  remoteClientsAllowed,
  platform,
  connection,
  headers,
  readTcpTables,
  readLocalAddresses,
  readServeRoutes,
  readNodeTags,
}: {
  readonly config: ServerConfig.TailnetSignInConfig | undefined;
  readonly remoteClientsAllowed: boolean;
  readonly platform: NodeJS.Platform;
  readonly connection:
    | { readonly remote: TcpConnectionEnd; readonly local: TcpConnectionEnd }
    | undefined;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly readTcpTables: Effect.Effect<ReadonlyArray<string>>;
  readonly readLocalAddresses: Effect.Effect<ReadonlySet<string>>;
  readonly readServeRoutes: (
    target: TcpConnectionEnd,
  ) => Effect.Effect<ReadonlyArray<TailscaleServeRoute> | undefined>;
  readonly readNodeTags: (ip: string) => Effect.Effect<ReadonlyArray<string>>;
}) {
  if (config === undefined || config.logins.length === 0) return yield* refuse("disabled");
  if (!remoteClientsAllowed) return yield* refuse("policy");
  if (headers["cf-ray"] !== undefined) return yield* refuse("tunnel");
  if (connection === undefined || !isLoopbackIpAddress(connection.remote.address)) {
    return yield* refuse("peer_not_loopback");
  }
  const forwardedFor = headers["x-forwarded-for"]?.trim().toLowerCase();
  if (
    forwardedFor === undefined ||
    NodeNet.isIP(forwardedFor) === 0 ||
    !(isTailnetHost(forwardedFor) || isSharedAddressSpaceHost(forwardedFor))
  ) {
    return yield* refuse("forwarded_for");
  }
  const isAllowedLogin = (login: string | undefined): login is string =>
    login !== undefined && config.logins.some((allowed) => allowed.toLowerCase() === login);
  const tagLogins = config.tagLogins ?? [];
  const sentLogin = headers["tailscale-user-login"];
  const userLogin = decodeTailscaleUserLogin(sentLogin)?.toLowerCase();
  const needsTag = sentLogin === undefined && tagLogins.length > 0;
  if (!needsTag && !isAllowedLogin(userLogin)) return yield* refuse("login");
  if (!isAllowedOrigin({ headers, extraOrigins: config.origins })) return yield* refuse("origin");
  if (platform !== "linux") return yield* refuse("proxy_owner");
  const proxyOwner = procNetTcpConnectionOwner({
    tables: yield* readTcpTables,
    client: connection.remote,
    listener: connection.local,
  });
  if (proxyOwner === undefined || proxyOwner !== config.proxyUid) {
    return yield* refuse("proxy_owner");
  }
  const ownAddresses = new Set(
    [...(yield* readLocalAddresses)].map((address) => address.toLowerCase()),
  );
  if (ownAddresses.has(forwardedFor)) return yield* refuse("self_address");
  const routes = yield* readServeRoutes(connection.local);
  if (routes === undefined) return yield* refuse("serve_status");
  if (routes.some((route) => route.mount === undefined)) return yield* refuse("tcp_forward");
  const tags = needsTag ? yield* readNodeTags(forwardedFor) : [];
  const login = needsTag
    ? tagLogins.find(({ tag }) => tags.length === 1 && tags[0] === tag)?.login.toLowerCase()
    : userLogin;
  if (!isAllowedLogin(login)) return yield* refuse("login");
  return { login, ip: forwardedFor } satisfies TailnetIdentity;
});

export class TailnetSignIn extends Context.Service<
  TailnetSignIn,
  {
    readonly authorize: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<TailnetIdentity, TailnetSignInRefusedError>;
  }
>()("t3/auth/TailnetSignIn") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const addresses = yield* HostProcess.Addresses;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serveRoutes = yield* Cache.make({
    capacity: 8,
    timeToLive: SERVE_STATUS_TTL,
    lookup: (key: string) => {
      const separator = key.lastIndexOf(":");
      return readTailscaleServeRoutesTo({
        host: key.slice(0, separator),
        port: Number(key.slice(separator + 1)),
      });
    },
  });

  const authorize = Effect.fn("TailnetSignIn.authorize")(
    function* (request: HttpServerRequest.HttpServerRequest) {
      return yield* evaluateTailnetSignIn({
        config: config.tailnetSignIn,
        remoteClientsAllowed: ManagedLimits.allowsRemoteClients(policy),
        platform,
        connection: readConnectionEndsFromSource(request.source),
        headers: request.headers,
        readTcpTables: Effect.forEach(PROC_NET_TCP_TABLES, (path) =>
          fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => "")),
        ),
        readLocalAddresses: addresses,
        readServeRoutes: (target) =>
          Cache.get(serveRoutes, `${target.address}:${target.port}`).pipe(
            Effect.orElseSucceed(() => undefined),
          ),
        readNodeTags: (ip) =>
          readTailscaleNodeTags(ip).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(HostProcess.Platform, platform),
            Effect.orElseSucceed(() => []),
          ),
      });
    },
    Effect.tapError((error) =>
      Effect.logWarning("Refused a tailnet sign-in.", { reason: error.reason }),
    ),
  );

  return TailnetSignIn.of({ authorize });
});

export const layer = Layer.effect(TailnetSignIn, make);
