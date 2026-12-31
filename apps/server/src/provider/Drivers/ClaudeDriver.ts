import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as Cache from "effect/Cache";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  applyUsageLimitsUpdate,
  needsUsageAccessLimits,
  usageCredentialKeys,
} from "@t3tools/provider-core/server/usageLimits";

import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeProviderCapabilities,
  type ClaudeAdapterDriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { ProviderDriverError } from "../Errors.ts";
import { claudeUsageReader } from "./claudeUsage.ts";
import {
  claudeScopedLimitName,
  readClaudeOverageIncludedModel,
  makeClaudeScopedLimitNames,
} from "../claudeUsageLimits.ts";
import { ClaudeUsageCache } from "../claudeAccountUsage.ts";
import {
  ClaudeKeychain,
  claudeAccountFingerprint,
  type ClaudeKeychainRunner,
  type ClaudeLoginAccount,
  claudeKeychainItem,
  claudeLoginAccount,
  claudeLoginTokenUsable,
  type ClaudeLoginToken,
  makeClaudeKeychainToken,
  claudeUnverifiedLoginFingerprint,
  makeClaudeLoginIdentity,
  readClaudeLoginToken,
  sha256Hex,
} from "../claudeLogin.ts";
import * as ClaudeResetCredits from "../claudeResetCredits.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkClaudeProviderStatus,
  claudeEffectiveEnvironment,
  claudeUsesSavedLogin,
  claudeSecureStorageDir,
  makePendingClaudeProvider,
  probeClaudeCapabilities,
  readClaudeLaunchArgProbeSettings,
  probeClaudeWorkspaceSnapshot,
  type ClaudeCapabilitiesProbe,
  usesOauthToken,
} from "../ClaudeProvider.ts";
import {
  makeManagedServerProvider,
  UsageRefreshRequested,
} from "@t3tools/provider-core/server/managedProvider";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  resolveClaudeModelCatalog,
  scopeClaudeUpgradeMessageToChannel,
} from "../ClaudeModelCatalog.ts";
import {
  makeClaudeCodeModelRoutes,
  resolveClaudeModelSettingsKey,
} from "../ClaudeCodeModelRoutes.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeCredentialKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  readClaudeProjectOAuthToken,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";
import { makeClaudeAuth } from "../ClaudeAuth.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";
import {
  claudeLaunchArgSettingsScope,
  claudeSettingSources,
  readClaudeLaunchArgSettings,
  readClaudeSettingsEnv,
} from "./ClaudeSkills.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const CAPABILITIES_PROBE_TTL = Duration.minutes(5);

export type ClaudeDriverEnv =
  | ClaudeAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | ClaudeUsageCache
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig;

export const ClaudeDriver: ProviderDriver<ClaudeSettings, ClaudeDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  usage: claudeUsageReader,
  create: Effect.fn("ClaudeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const digest = yield* Digest.Digest;
    // The server cwd is $HOME in packaged desktop builds, and `claude`
    // wrappers that scope themselves to their cwd refuse to run there.
    const { stateDir, environmentIdPath } = yield* ServerConfig.ServerConfig;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const catalogService = yield* ModelCatalog.ModelCatalog;
    const modelCatalog = catalogService
      .current(DRIVER_KIND)
      .pipe(Effect.map(resolveClaudeModelCatalog));
    const processEnv = yield* mergeClaudeProcessEnvironment(
      { ...config, enabled },
      environment,
      process.env,
    );
    const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
    } satisfies ClaudeSettings;
    const resolveMaintenance = yield* makeClaudeMaintenanceResolution({
      binaryPath: effectiveConfig.binaryPath,
      env: processEnv,
      npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const continuationGroupKey = yield* makeClaudeContinuationGroupKey(effectiveConfig, processEnv);
    const credentialKey = yield* makeClaudeCredentialKey(effectiveConfig, processEnv);
    const configDir = yield* resolveClaudeHomePath(effectiveConfig, processEnv);
    const platform = yield* HostProcess.Platform;
    const savedLoginKey = platform === "darwin" ? configDir : credentialKey;
    const accountConfigPath = yield* ClaudeResetCredits.claudeAccountConfigPath(
      effectiveConfig.homePath.trim() || processEnv.CLAUDE_CONFIG_DIR?.trim()
        ? configDir
        : undefined,
    );
    const stampInstanceIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });
    // The vendor install script puts `claude` where the default binary path finds it.
    const canInstall = ["", "claude"].includes(config.binaryPath.trim());
    const stampIdentity = (provider: Parameters<typeof stampInstanceIdentity>[0]) => ({
      ...stampInstanceIdentity(provider),
      setup: { canAuthenticate: true, canInstall },
    });

    const scopedLimitNames = yield* makeClaudeScopedLimitNames;
    const refreshOverageAllowlist = readClaudeOverageIncludedModel(accountConfigPath).pipe(
      Effect.flatMap((overageIncludedAllowlisted) =>
        Ref.update(scopedLimitNames, (names) => ({ ...names, overageIncludedAllowlisted })),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    yield* refreshOverageAllowlist;
    // The SDK's user source is the host's home, not a custom one; same rule as the adapter.
    const customHome =
      effectiveConfig.homePath.trim().length > 0 ||
      processEnv.CLAUDE_CONFIG_DIR !== (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR;
    // Only a successful probe records routes, so a failed one never sends turns back to slugs
    // the backend rejects.
    const modelRoutes = yield* makeClaudeCodeModelRoutes(
      (cwd) =>
        resolveClaudeModelSettingsKey(
          customHome ? ["project", "local"] : ["user", "project", "local"],
          cwd,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      stateDir,
    );
    // Retain reports until the registry subscribes; end its listener on teardown.
    const workspaceRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(workspaceRescans));
    const secureStorageDir = claudeSecureStorageDir(processEnv);
    const accountUsage = yield* ClaudeUsageCache;
    const credentialsDir = secureStorageDir ?? configDir;
    const processRunner = yield* ProcessRunner.make().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const injectedKeychain = yield* ClaudeKeychain;
    const processKeychain: ClaudeKeychainRunner = ({ args }) =>
      processRunner
        .run({
          command: "security",
          args,
          timeout: "5 seconds",
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: 64 * 1024,
          outputMode: "truncate",
        })
        .pipe(
          Effect.map(({ code, stdout, timedOut }) => ({ code, stdout, timedOut })),
          Effect.orElseSucceed(() => undefined),
        );
    const keychainItem =
      platform === "darwin"
        ? yield* claudeKeychainItem({
            storageDir: secureStorageDir
              ? (processEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? secureStorageDir)
              : (yield* makeClaudeEnvironment(effectiveConfig, processEnv)).CLAUDE_CONFIG_DIR ||
                undefined,
            user: processEnv.USER || (yield* HostProcess.Username) || undefined,
          }).pipe(Effect.provideService(Digest.Digest, digest))
        : undefined;
    const keychainToken = keychainItem
      ? yield* makeClaudeKeychainToken({
          ...keychainItem,
          run: injectedKeychain ?? processKeychain,
        })
      : undefined;
    const readLoginToken = (keychainToken ?? readClaudeLoginToken(credentialsDir)).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const loginKey = keychainItem
      ? `keychain\0${keychainItem.service}\0${keychainItem.account}`
      : `file\0${credentialsDir}`;
    const loginIdentity = yield* makeClaudeLoginIdentity({
      key: loginKey,
      readToken: readLoginToken,
      accountConfigPath,
    });
    const resolveLogin = (version: string | undefined) =>
      usageAccess.pipe(
        Effect.flatMap((allowed) => (allowed ? loginIdentity(version) : Effect.undefined)),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(Digest.Digest, digest),
      );
    const unverifiedAccount = yield* Effect.cached(
      fileSystem.readFileString(environmentIdPath).pipe(
        Effect.map((environmentId) => environmentId.trim() || stateDir),
        Effect.orElseSucceed(() => stateDir),
        Effect.flatMap((environmentId) =>
          claudeUnverifiedLoginFingerprint({ environmentId, credentialsDir }),
        ),
        Effect.map((credentialFingerprint): ClaudeLoginAccount => ({ credentialFingerprint })),
        Effect.provideService(Digest.Digest, digest),
      ),
    );
    const fallbackAccount = secureStorageDir ? unverifiedAccount : Effect.undefined;
    const effectiveEnvironment = claudeEffectiveEnvironment({
      settings: effectiveConfig,
      cwd: stateDir,
      environment: processEnv,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    let currentProvider: ProviderInstance["snapshot"] | undefined;
    const lastGoodCapabilities = yield* Ref.make<ClaudeCapabilitiesProbe | undefined>(undefined);
    const lastProbedCapabilities = yield* Ref.make<ClaudeCapabilitiesProbe | undefined>(undefined);
    const usesSavedLogin = Ref.get(lastProbedCapabilities).pipe(
      Effect.flatMap((capabilities) =>
        capabilities === undefined
          ? Effect.succeed(false)
          : effectiveEnvironment.pipe(
              Effect.map((environment) => claudeUsesSavedLogin({ capabilities, environment })),
            ),
      ),
    );
    const renewThroughCli = Effect.suspend(() => Cache.invalidateAll(capabilitiesProbeCache)).pipe(
      Effect.andThen(Effect.suspend(() => resolveCapabilities.pipe(Effect.ignore))),
    );
    const renewalTried = yield* Ref.make<ReadonlySet<string>>(new Set());
    const renewOncePerToken = Effect.fn("ClaudeDriver.renewOncePerToken")(
      function* (token: ClaudeLoginToken) {
        const tokenKey = yield* sha256Hex(token.accessToken);
        const tried = yield* Ref.modify(renewalTried, (keys) => [
          keys.has(tokenKey),
          new Set([...keys, tokenKey]),
        ]);
        if (!tried) yield* renewThroughCli;
        return !tried;
      },
      Effect.provideService(Digest.Digest, digest),
    );
    const renewToken = ({
      version,
      fingerprint,
      token,
    }: {
      readonly version: string;
      readonly fingerprint: string;
      readonly token: ClaudeLoginToken;
    }) =>
      renewOncePerToken(token).pipe(
        Effect.flatMap((renewed) => (renewed ? resolveLogin(version) : Effect.undefined)),
        Effect.flatMap((login) =>
          login?.token
            ? claudeLoginAccount(login.identity).pipe(
                Effect.map((account) =>
                  account.credentialFingerprint === fingerprint ? login.token : undefined,
                ),
              )
            : Effect.undefined,
        ),
        Effect.provideService(Digest.Digest, digest),
      );
    const trustedRememberedLogin = Effect.gen(function* () {
      const remembered = yield* accountUsage.rememberedLogin(loginKey);
      if (!remembered) return undefined;
      const own = yield* ClaudeResetCredits.readClaudeOauthAccount(
        path.join(credentialsDir, ".claude.json"),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const accountUuid = typeof own?.accountUuid === "string" ? own.accountUuid.trim() : "";
      const organizationUuid = own?.organizationUuid?.trim() ?? "";
      if (!accountUuid || !organizationUuid) return remembered;
      const ownFingerprint = yield* claudeAccountFingerprint({
        accountUuid,
        organizationUuid,
      }).pipe(Effect.provideService(Digest.Digest, digest));
      return ownFingerprint === remembered.credentialFingerprint ? remembered : undefined;
    });
    const confirmLogin = Effect.fn("ClaudeDriver.confirmLogin")(
      function* (version: string | undefined) {
        const login = yield* resolveLogin(version);
        const account = login ? yield* claudeLoginAccount(login.identity) : undefined;
        if (login?.token && account) {
          yield* accountUsage.rememberLogin({ source: loginKey, account });
        }
        return { login, account };
      },
      Effect.provideService(Digest.Digest, digest),
    );
    const expiredToken = Effect.zipWith(readLoginToken, Clock.currentTimeMillis, (token, now) =>
      token !== undefined && !claudeLoginTokenUsable({ token, now }) ? token : undefined,
    );
    const readUsage = Effect.fn("ClaudeDriver.readUsage")(function* ({
      version,
      read,
    }: {
      readonly version: string | undefined;
      readonly read: "limitsView" | "redemption" | undefined;
    }) {
      const allowed = yield* usageAccess;
      let { login, account } = yield* confirmLogin(version);
      if (allowed && read && version) {
        const expired = login?.token ? undefined : yield* expiredToken;
        const target = login?.token ? account : expired ? yield* trustedRememberedLogin : undefined;
        const token = login?.token ?? expired;
        if (token && target) {
          yield* accountUsage
            .readLogin({
              key: target.credentialFingerprint,
              instanceId,
              reason: read,
              token,
              version,
              renew: renewToken({ version, fingerprint: target.credentialFingerprint, token }),
            })
            .pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
        } else if (expired) {
          yield* renewOncePerToken(expired);
        }
        ({ login, account } = yield* confirmLogin(version));
        if (
          login?.token &&
          account &&
          account.credentialFingerprint !== target?.credentialFingerprint
        ) {
          yield* accountUsage
            .readLogin({
              key: account.credentialFingerprint,
              instanceId,
              reason: read,
              token: login.token,
              version,
              renew: Effect.undefined,
            })
            .pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
        }
      }
      const expired = login?.token ? undefined : yield* expiredToken;
      const remembered = expired && allowed ? yield* trustedRememberedLogin : undefined;
      const shown = remembered ?? account ?? (yield* fallbackAccount);
      const fingerprint = shown?.credentialFingerprint;
      const withFingerprint = (limits: ServerProviderUsageLimits) =>
        fingerprint ? { ...limits, credentialFingerprint: fingerprint } : limits;
      if (!allowed) {
        return { account: shown, usageLimits: withFingerprint(yield* needsUsageAccessLimits) };
      }
      const token = login?.token ?? expired;
      if (!fingerprint || !token) {
        return {
          account: shown,
          usageLimits: withFingerprint(
            yield* accountUsage.loginLimits({ key: undefined, token: yield* readLoginToken }),
          ),
        };
      }
      const usageLimits = yield* accountUsage.loginLimits({ key: fingerprint, token });
      const name = claudeScopedLimitName(usageLimits.windows);
      if (name) {
        yield* Ref.update(scopedLimitNames, (previous) => ({ ...previous, overageIncluded: name }));
      }
      return { account: shown, usageLimits: withFingerprint(usageLimits) };
    });
    const recordTurnUsage = Effect.fn("ClaudeDriver.recordTurnUsage")(
      function* (update: ProviderUsageLimitsReport) {
        if (!currentProvider || !(yield* usageAccess) || !(yield* usesSavedLogin)) return;
        const { version } = yield* currentProvider.getSnapshot;
        const login = yield* resolveLogin(version ?? undefined);
        if (!login?.token) return;
        const { credentialFingerprint } = yield* claudeLoginAccount(login.identity);
        yield* accountUsage.record({ key: credentialFingerprint, update });
      },
      Effect.provideService(Digest.Digest, digest),
    );
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      hasNeedsOwnTurn: true,
      hasReadSteers: true,
      // A restart drops the state of stdio MCP servers, and can miss the prompt cache behind a
      // gateway. A running Claude follows external logins itself, so nothing invalidates it.
      viewedIdlePolicy: () => ({ timeoutMs: 8 * 60 * 1000, invalidated: Effect.never }),
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("../../orchestration-v2/Adapters/ClaudeAdapter.ts"),
      create: ({ createClaudeAdapter }) =>
        createClaudeAdapter(
          {
            instanceId,
            displayName,
            accentColor,
            environment,
            enabled,
            config,
          },
          {
            scopedLimitNames,
            // Untraced: each live usage tick already runs inside the query's message handler.
            onUsageLimits: Effect.fnUntraced(function* (update, cwd, isCurrent) {
              const key = cwd ? yield* workspaceTokenKey(cwd) : undefined;
              if (!(yield* isCurrent(key))) return;
              if (key) {
                const scoped = yield* Cache.get(workspaceLimits, key);
                yield* Ref.update(scoped, (previous) =>
                  applyUsageLimitsUpdate({ previous, update, checkedAt: update.checkedAt }),
                );
                return;
              }
              const current = yield* snapshot.getSnapshot;
              if (!(yield* isCurrent(usageCredentialKeys.get(current.auth) ?? null))) return;
              yield* applyTurnUsage(update);
            }),
            captureUsageLogin: (launchToken) =>
              tokenHash(
                launchToken === undefined ? undefined : { CLAUDE_CODE_OAUTH_TOKEN: launchToken },
              ).pipe(
                Effect.map(
                  (launched) => (key?: string | null) =>
                    key === undefined
                      ? readOauthTokenHash.pipe(Effect.map((current) => launched === current))
                      : Effect.succeed(
                          launched
                            ? key === `token:${launched}`
                            : key === null || key === savedLoginKey,
                        ),
                ),
              ),
            onSessionInit: (cwd) => Queue.offer(workspaceRescans, cwd).pipe(Effect.asVoid),
            modelCatalog,
            routeModelCatalog: modelRoutes.route,
          },
        ),
    });
    const textGeneration = yield* makeClaudeTextGeneration(
      effectiveConfig,
      processEnv,
      modelCatalog,
      modelRoutes.route,
    );

    // Untraced: readClaudeSettingsEnv already traces the lookup. Keep credentials out of spans.
    const tokenHash = Effect.fnUntraced(
      function* (launchArgEnv: unknown) {
        const settingsEnv = yield* readClaudeSettingsEnv(
          effectiveConfig,
          undefined,
          processEnv,
          launchArgEnv,
        );
        const settingsToken = settingsEnv.CLAUDE_CODE_OAUTH_TOKEN;
        const token = (
          typeof settingsToken === "string" ? settingsToken : processEnv.CLAUDE_CODE_OAUTH_TOKEN
        )?.trim();
        return token
          ? yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(token))
          : undefined;
      },
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    // Claude Code lets a token in its settings replace the process one, and the settings can change
    // while the server runs. Compare the query's launch token with the current settings on a report.
    const settingsScope = yield* claudeLaunchArgSettingsScope(effectiveConfig);
    const settingSources = claudeSettingSources(effectiveConfig.launchArgs);
    const launchSettings = (cwd: string | null) =>
      readClaudeLaunchArgSettings({
        settings: effectiveConfig,
        cwd,
        fileSystem,
        path,
      }).pipe(Effect.orElseSucceed(() => undefined));
    const readOauthTokenHash = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return undefined;
      const settings = settingsScope === "instance" ? yield* launchSettings(null) : undefined;
      return yield* tokenHash(settings?.env);
    });
    const workspaceTokenKey = Effect.fn("ClaudeDriver.workspaceTokenKey")(function* (cwd: string) {
      if (!effectiveConfig.enabled) return undefined;
      const settings = settingsScope ? yield* launchSettings(cwd) : undefined;
      const launchToken = settings?.env?.CLAUDE_CODE_OAUTH_TOKEN;
      if (typeof launchToken === "string" && settingsScope === "instance") return undefined;
      const token =
        typeof launchToken === "string"
          ? launchToken
          : yield* readClaudeProjectOAuthToken(cwd, fileSystem, path, settingSources);
      if (token === undefined) return undefined;
      const hash = yield* tokenHash({ CLAUDE_CODE_OAUTH_TOKEN: token });
      if (hash) return `token:${hash}`;
      // An empty override clears the instance token. Keep the saved login's reports off that token.
      return (yield* readOauthTokenHash) ? savedLoginKey : undefined;
    });
    // A project token's streamed windows cannot be published as the machine login's limits.
    const workspaceLimits = yield* Cache.make({
      capacity: 64,
      lookup: (_key: string) => Ref.make<ServerProvider["usageLimits"]>(undefined),
    });
    const workspaceUsage = Effect.fn("ClaudeDriver.workspaceUsage")(function* (cwd: string) {
      const key = yield* workspaceTokenKey(cwd);
      if (!key) return undefined;
      return { key, usageLimits: yield* Ref.get(yield* Cache.get(workspaceLimits, key)) };
    });
    // The probe must use the same launch settings as the credential recorded on its result.
    const readProbeCredential = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return { key: undefined, launch: undefined };
      const launch = yield* readClaudeLaunchArgProbeSettings(effectiveConfig, stateDir);
      const hash = yield* tokenHash(launch.authEnv);
      return { key: hash ? `token:${hash}` : undefined, launch };
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    let credential = yield* readProbeCredential;
    const stampCredential = (provider: ServerProvider) => {
      if (credential.key) usageCredentialKeys.set(provider.auth, credential.key);
      return provider;
    };
    // The organization ID comes from Claude's sign-in file, which T3 reads only with usage access.
    // A token overrides that sign-in, so the file's organization is not the token's.
    const readOrganizationId = Effect.fnUntraced(function* (
      capabilities: Pick<ClaudeCapabilitiesProbe, "tokenSource">,
    ) {
      if (!(yield* usageAccess) || usesOauthToken(capabilities)) return undefined;
      return yield* ClaudeResetCredits.readClaudeOrganizationId(accountConfigPath);
    });
    // Per-instance capabilities cache: keyed on binary + resolved HOME so
    // account-specific probes never share auth metadata across instances.
    const capabilitiesProbeCache = yield* Cache.makeWith(
      () =>
        probeClaudeCapabilities(
          effectiveConfig,
          processEnv,
          stateDir,
          true,
          credential.launch,
        ).pipe(
          Effect.flatMap((capabilities) =>
            readOrganizationId(capabilities).pipe(
              Effect.map((workspaceId) => ({
                _tag: "fresh" as const,
                capabilities:
                  workspaceId === undefined ? capabilities : { ...capabilities, workspaceId },
              })),
            ),
          ),
          Effect.tap(({ capabilities }) =>
            Ref.set(lastGoodCapabilities, capabilities).pipe(
              Effect.andThen(Ref.set(lastProbedCapabilities, capabilities)),
              Effect.andThen(modelRoutes.record(capabilities.models ?? [])),
            ),
          ),
          Effect.ensuring(modelRoutes.settle),
          Effect.catch((error) =>
            Ref.getAndSet(lastGoodCapabilities, undefined).pipe(
              Effect.flatMap((capabilities) =>
                capabilities === undefined
                  ? Effect.fail(error)
                  : readOrganizationId(capabilities).pipe(
                      Effect.flatMap((workspaceId) =>
                        workspaceId === capabilities.workspaceId
                          ? Effect.succeed({ _tag: "fallback" as const, capabilities })
                          : Effect.fail(error),
                      ),
                    ),
              ),
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      {
        capacity: 1,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && exit.value._tag === "fresh"
            ? CAPABILITIES_PROBE_TTL
            : Duration.zero,
      },
    );
    const capabilitiesCacheKey = yield* makeClaudeCapabilitiesCacheKey(
      effectiveConfig,
      stateDir,
      processEnv,
    );
    // A probe holds the organization ID only if access was allowed, so a changed answer probes again.
    const resolveCapabilities = usageAccess.pipe(
      Effect.flatMap((allowed) =>
        Cache.get(capabilitiesProbeCache, `${capabilitiesCacheKey}\0${allowed}`),
      ),
      Effect.map((result) => result.capabilities),
    );

    const checkProvider = readProbeCredential.pipe(
      Effect.tap(
        Effect.fnUntraced(function* (next) {
          if (next.key !== credential.key) {
            yield* Ref.set(lastGoodCapabilities, undefined);
            yield* Ref.set(lastProbedCapabilities, undefined);
            yield* Cache.invalidateAll(capabilitiesProbeCache);
          }
          credential = next;
        }),
      ),
      Effect.andThen(refreshOverageAllowlist),
      Effect.andThen(catalogService.refreshInBackground),
      Effect.andThen(
        modelCatalog.pipe(
          Effect.flatMap((catalog) =>
            checkClaudeProviderStatus(
              effectiveConfig,
              () => resolveCapabilities,
              processEnv,
              stateDir,
              catalog,
              (version) =>
                UsageRefreshRequested.pipe(
                  Effect.flatMap((requested) =>
                    readUsage({ version, read: requested ? "limitsView" : undefined }),
                  ),
                ),
            ),
          ),
          Effect.tap((provider) =>
            provider.auth.status === "unauthenticated"
              ? Cache.invalidateAll(capabilitiesProbeCache)
              : Effect.void,
          ),
          Effect.map(stampIdentity),
          Effect.map(stampCredential),
        ),
      ),
      // Disabled checks never reach the probe; failed version checks and interruption stop it early.
      Effect.ensuring(modelRoutes.settle),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const checkUsageLimits = Effect.gen(function* () {
      if (!effectiveConfig.enabled || !currentProvider) return undefined;
      const current = yield* currentProvider.getSnapshot;
      if ((yield* readProbeCredential).key !== usageCredentialKeys.get(current.auth)) {
        // A usage-only merge would retain the previous login and its reset credits.
        yield* currentProvider.refresh;
        return undefined;
      }
      if (!(yield* usesSavedLogin)) return undefined;
      const { account, usageLimits } = yield* readUsage({
        version: current.version ?? undefined,
        read: (yield* UsageRefreshRequested) ? "limitsView" : undefined,
      });
      const auth = {
        ...(account?.email ? { email: account.email } : {}),
        ...(account?.workspaceId ? { workspaceId: account.workspaceId } : {}),
      };
      return { usageLimits, ...(auth.email || auth.workspaceId ? { auth } : {}) };
    });

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<ClaudeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        modelCatalog.pipe(
          Effect.flatMap((catalog) => makePendingClaudeProvider(settings.provider, catalog)),
          Effect.map(stampIdentity),
          Effect.map(stampCredential),
        ),
      checkProvider,
      checkUsageLimits,
      awaitEnrichmentOnRefresh: true,
      // Counted from creation, the first check would land before the startup usage reading expires.
      delayFirstInterval: true,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.zipWith(modelCatalog, (enrichedSnapshot, catalog) =>
            scopeClaudeUpgradeMessageToChannel(catalog, enrichedSnapshot),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Claude snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    currentProvider = snapshot;
    const applyTurnUsage = (update: ProviderUsageLimitsReport) =>
      recordTurnUsage(update).pipe(Effect.andThen(snapshot.applyUsageLimits(update)));

    const auth = yield* makeClaudeAuth({
      instanceId,
      credentialKey,
      binaryPath: effectiveConfig.binaryPath,
      environment: yield* makeClaudeEnvironment(effectiveConfig, processEnv),
      onChanged: Cache.invalidateAll(capabilitiesProbeCache).pipe(
        Effect.andThen(snapshot.refresh),
        Effect.ignore,
      ),
    });

    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = Effect.fn(
      "ClaudeDriver.consumeResetCredit",
    )(
      function* (creditId) {
        if (yield* readOauthTokenHash) return "noCredit" as const;
        const version = (yield* snapshot.getSnapshot).version;
        const login = version ? yield* resolveLogin(version) : undefined;
        const fingerprint = login?.token
          ? (yield* claudeLoginAccount(login.identity)).credentialFingerprint
          : undefined;
        const credits = fingerprint
          ? (yield* accountUsage.loginLimits({ key: fingerprint, token: login?.token }))
              .resetCredits
          : undefined;
        const grantId =
          creditId === undefined
            ? credits?.nextCreditId
            : credits?.options?.some((option) => option.creditId === creditId)
              ? creditId
              : undefined;
        const token = login?.token;
        if (!grantId || !version || !token || !fingerprint) return "noCredit" as const;
        const outcome = yield* resetCreditCoordinator.redeem(
          fingerprint,
          (requestId) =>
            ClaudeResetCredits.consumeClaudeResetCredit({
              accessToken: token.accessToken,
              organizationUuid: login.identity.organizationUuid,
              version,
              grantId,
              requestId,
            }),
          ClaudeResetCredits.isSettledClaudeResetCreditFailure,
        );
        yield* readUsage({ version, read: "redemption" });
        return outcome;
      },
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(Digest.Digest, digest),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail:
              cause._tag === "ClaudeResetCreditError"
                ? cause.message
                : "Claude could not redeem the reset.",
            cause,
          }),
      ),
      Effect.tap((outcome) =>
        ResetCreditCoordinator.refreshAfterRedemption({
          outcome,
          getSnapshot: snapshot.getSnapshot,
          refresh: (snapshot.refreshUsage?.() ?? Effect.void).pipe(
            Effect.ignore,
            Effect.andThen(snapshot.getSnapshot),
          ),
        }).pipe(
          Effect.filterOrFail(
            (confirmed) => confirmed,
            () =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail:
                  "The reset was applied, but Claude could not confirm the new limits. Refresh to check.",
              }),
          ),
        ),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity: {
        ...fallbackContinuationIdentity,
        continuationKey: continuationGroupKey,
      },
      // Claude Code prefers a token to the directory's login, so its limits belong to the token.
      // macOS keys logins by the literal config directory, even across symlinks.
      usageLimitKeyForCwd: workspaceUsage,
      usageLimitKey: readOauthTokenHash.pipe(
        Effect.map((hash) =>
          hash
            ? { key: `token:${hash}`, isCredential: true }
            : platform === "darwin"
              ? { key: configDir }
              : undefined,
        ),
      ),
      displayName,
      accentColor,
      enabled,
      snapshot: { ...snapshot, applyUsageLimits: applyTurnUsage },
      invalidateCaches: Cache.invalidateAll(capabilitiesProbeCache),
      workspaceRescans: Stream.fromQueue(workspaceRescans),
      // Unreadable settings report no limit; the thread's own notice covers a refused mode.
      runtimeModeLimitsForCwd: (cwd: string) =>
        Effect.tryPromise({
          try: () => import("../../orchestration-v2/Adapters/ClaudeModeAvailability.ts"),
          catch: (cause) =>
            new ClaudeAgentSdkQueryRunnerError({ cause, method: "resolveSettings" }),
        }).pipe(
          Effect.flatMap(({ resolveClaudeModeAvailability }) =>
            resolveClaudeModeAvailability({
              settings: effectiveConfig,
              homePath: configDir,
              customHome,
              cwd,
              fileSystem,
              path,
            }),
          ),
          Effect.map((availability) =>
            availability.autoDisabledBy === undefined
              ? []
              : [{ mode: "auto" as const, reason: availability.autoDisabledBy }],
          ),
          Effect.orElseSucceed(() => []),
          Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        ),
      snapshotForCwd: (cwd: string) =>
        snapshot.getSnapshot.pipe(
          Effect.flatMap((machineSnapshot) =>
            probeClaudeWorkspaceSnapshot(effectiveConfig, machineSnapshot, cwd, processEnv),
          ),
          Effect.zipWith(workspaceUsage(cwd), (project, scoped) =>
            scoped ? { ...project, usageLimits: scoped.usageLimits } : project,
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      orchestrationAdapter,
      textGeneration,
      investigatesCheckout: true,
      consumeResetCredit,
      auth,
    } satisfies ProviderInstance;
  }),
};
