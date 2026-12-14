import * as NodeNet from "node:net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSharedAddressSpaceHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import {
  PROC_NET_TCP_TABLES,
  procNetTcpConnectionOwner,
  type TcpConnectionEnd,
} from "@t3tools/shared/procNetTcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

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
]);
type TailnetSignInRefusalReason = typeof TailnetSignInRefusalReason.Type;

export interface TailnetIdentity {
  readonly login: string;
  readonly ip: string;
}

class TailnetSignInRefusedError extends Schema.TaggedError<TailnetSignInRefusedError>()(
  "TailnetSignInRefusedError",
  { reason: TailnetSignInRefusalReason },
) {
  override get message(): string {
    return `Tailnet sign-in was refused (${this.reason}).`;
  }
}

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

export const evaluateTailnetSignIn = ({
  config,
  remoteClientsAllowed,
  platform,
  connection,
  tcpTables,
  localAddresses,
  headers,
}: {
  readonly config: ServerConfig.TailnetSignInConfig | undefined;
  readonly remoteClientsAllowed: boolean;
  readonly platform: NodeJS.Platform;
  readonly connection:
    | { readonly remote: TcpConnectionEnd; readonly local: TcpConnectionEnd }
    | undefined;
  readonly tcpTables: ReadonlyArray<string>;
  readonly localAddresses: ReadonlySet<string>;
  readonly headers: Readonly<Record<string, string | undefined>>;
}): Result.Result<TailnetIdentity, TailnetSignInRefusalReason> => {
  if (config === undefined || config.logins.length === 0) return Result.fail("disabled");
  if (!remoteClientsAllowed) return Result.fail("policy");
  if (headers["cf-ray"] !== undefined) return Result.fail("tunnel");
  if (connection === undefined || !isLoopbackIpAddress(connection.remote.address)) {
    return Result.fail("peer_not_loopback");
  }
  const proxyOwner =
    platform === "linux"
      ? procNetTcpConnectionOwner({
          tables: tcpTables,
          client: connection.remote,
          listener: connection.local,
        })
      : undefined;
  if (proxyOwner === undefined || proxyOwner !== config.proxyUid) {
    return Result.fail("proxy_owner");
  }
  const forwardedFor = headers["x-forwarded-for"]?.trim().toLowerCase();
  if (
    forwardedFor === undefined ||
    NodeNet.isIP(forwardedFor) === 0 ||
    !(isTailnetHost(forwardedFor) || isSharedAddressSpaceHost(forwardedFor))
  ) {
    return Result.fail("forwarded_for");
  }
  const ownAddresses = new Set([...localAddresses].map((address) => address.toLowerCase()));
  if (ownAddresses.has(forwardedFor)) return Result.fail("self_address");
  const login = decodeTailscaleUserLogin(headers["tailscale-user-login"])?.toLowerCase();
  if (login === undefined || !config.logins.some((allowed) => allowed.toLowerCase() === login)) {
    return Result.fail("login");
  }
  if (!isAllowedOrigin({ headers, extraOrigins: config.origins })) return Result.fail("origin");
  return Result.succeed({ login, ip: forwardedFor });
};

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

  const authorize = Effect.fn("TailnetSignIn.authorize")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const enabled = config.tailnetSignIn !== undefined;
    const tcpTables =
      enabled && platform === "linux"
        ? yield* Effect.forEach(PROC_NET_TCP_TABLES, (path) =>
            fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => "")),
          )
        : [];
    const localAddresses = enabled ? yield* addresses : new Set<string>();
    const decision = evaluateTailnetSignIn({
      config: config.tailnetSignIn,
      remoteClientsAllowed: ManagedLimits.allowsRemoteClients(policy),
      platform,
      connection: readConnectionEndsFromSource(request.source),
      tcpTables,
      localAddresses,
      headers: request.headers,
    });
    if (Result.isFailure(decision)) {
      yield* Effect.logWarning("Refused a tailnet sign-in.", { reason: decision.failure });
      return yield* new TailnetSignInRefusedError({ reason: decision.failure });
    }
    return decision.success;
  });

  return TailnetSignIn.of({ authorize });
});

export const layer = Layer.effect(TailnetSignIn, make);
