import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AntigravitySettings,
  EnvironmentId,
  type ClaudeSettings,
  type CodexSettings,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ResolvedProviderInstanceEnvironment,
  ProviderInstanceId,
  SecretProviderId,
  type ServerProvider,
  SettingsSecretValue,
  type SecretReference,
} from "@t3tools/contracts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { OpenCodeSettings } from "@t3tools/provider-opencode/settings";
import { PiDriver } from "@t3tools/provider-pi/server";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import {
  ClaudeKeychain,
  claudeAccountFingerprint,
  sha256Hex,
  claudeKeychainItem,
  makeClaudeLoginIdentity,
  readClaudeLoginToken,
} from "./claudeLogin.ts";
import { UsageRefreshRequested } from "@t3tools/provider-core/server/managedProvider";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as ClaudeUsageCache from "./claudeAccountUsage.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderDriverError } from "./Errors.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

// The mock CLIs from makeTildeProviderFixtures are scripts Windows cannot execute.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const layerBackgroundPolicyAlwaysRun = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
  reportClientActivity: () => Effect.void,
  removeRpcClient: () => Effect.void,
  snapshot: Effect.succeed({
    hostPower: {
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: TEST_EPOCH,
    },
    leases: [],
    activeForegroundLeaseCount: 0,
    activeScopeKeys: [],
    shouldRunOpportunisticWork: true,
    updatedAt: TEST_EPOCH,
  }),
  shouldRunScopeWork: () => Effect.succeed(true),
  shouldRunOpportunisticWork: Effect.succeed(true),
});

const makeCodexConfig = (overrides: Partial<CodexSettings>): CodexSettings => ({
  enabled: false,
  binaryPath: "codex",
  homePath: "",
  shadowHomePath: "",
  launchArgs: "",
  customModels: [],
  ...overrides,
});

const makeClaudeConfig = (overrides: Partial<ClaudeSettings>): ClaudeSettings => ({
  enabled: false,
  binaryPath: "claude",
  homePath: "",
  customModels: [],
  launchArgs: "",
  autoCompactWindow: "",
  idleCompaction: "default",
  ...overrides,
});

const makeTildeProviderFixtures = Effect.fn(
  "ProviderInstanceRegistry.test.makeTildeProviderFixtures",
)(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* HostProcess.HomeDirectory;
  const fixtureDir = yield* fileSystem.makeTempDirectoryScoped({
    directory: homePath,
    prefix: ".t3-provider-path-test-",
  });
  yield* fileSystem.writeFileString(
    path.join(fixtureDir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  const codexPath = path.join(fixtureDir, "codex");
  const claudePath = path.join(fixtureDir, "claude.mjs");
  const claudeHomePath = path.join(fixtureDir, "claude-home");
  const codexScriptPath = path.join(fixtureDir, "codex-script.json");
  const codexFixtureDir = path.join(import.meta.dirname, "testFixtures");

  yield* fileSystem.copyFile(path.join(codexFixtureDir, "codexCollabMockPeer.sh"), codexPath);
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexCollabMockPeer.mjs"),
    path.join(fixtureDir, "codexCollabMockPeer.mjs"),
  );
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexMultiAgentWire.json"),
    path.join(fixtureDir, "codexMultiAgentWire.json"),
  );
  yield* fileSystem.writeFileString(
    codexScriptPath,
    JSON.stringify({ rootThreadId: "probe-thread", notifications: [] }),
  );
  yield* fileSystem.chmod(codexPath, 0o755);

  yield* fileSystem.copyFile(
    yield* path.fromFileUrl(
      new URL("./testing/ProviderInstanceRegistryLive.fixture.mjs", import.meta.url),
    ),
    claudePath,
  );
  yield* fileSystem.chmod(claudePath, 0o755);
  yield* fileSystem.makeDirectory(claudeHomePath);

  const asTildePath = (filePath: string) => `~/${path.relative(homePath, filePath)}`;
  return {
    codexBinaryPath: asTildePath(codexPath),
    claudeBinaryPath: asTildePath(claudePath),
    claudeHomePath,
    codexScriptPath,
  };
});

describe("ProviderInstanceRegistry — multi-instance codex slice", () => {
  const layerBaseDeps = ServerConfig.layerTest(process.cwd(), {
    prefix: "provider-instance-registry-test",
  }).pipe(
    Layer.provideMerge(
      Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
        endpoint: Effect.succeed("unused-private-pipe"),
      }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(
      Layer.mock(CodexInstallation.CodexInstallation)({
        managedDirectory: "unused-managed-installation",
      }),
    ),
    Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
    Layer.provideMerge(Layer.mock(SecretResolver.SecretResolver)({})),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(
          EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
        ),
      }),
    ),
    Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(layerTestHttpClient),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
    // A real lookup runs `npm view` with its cache in the temp base dir and can outlive that
    // dir's removal at teardown; no test here checks version advisories.
    Layer.provideMerge(
      Layer.succeed(ProviderLatestVersions.ProviderLatestVersions, {
        cached: () => Effect.succeed(null),
        lastKnown: () => Effect.succeed(null),
        invalidate: () => Effect.void,
        invalidateAll: Effect.void,
      }),
    ),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ProviderInstallationGate.layer),
    Layer.provideMerge(ModelManifest.layerTest),
    Layer.provideMerge(ResetCreditCoordinator.layerTest),
  );
  const layerBase = Layer.mergeAll(ProviderHostLive.layer, ClaudeUsageCache.layer).pipe(
    Layer.provideMerge(layerBaseDeps),
  );
  const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(PortScanner.layerTest),
    Layer.provideMerge(layerBase),
  );

  it.effect.each(["replacement", "removal", "creation failure"] as const)(
    "detaches retired provider scopes after repeated %s",
    (scenario) =>
      Effect.gen(function* () {
        const parent = yield* Scope.make();
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped();
        let creates = 0;
        let closes = 0;
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: Effect.fn("ProviderInstanceRegistry.test.create")(function* (
            input: Parameters<typeof CodexDriver.create>[0],
          ) {
            creates++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closes++;
              }),
            );
            if (input.config.binaryPath === "creation-failure") {
              return yield* new ProviderDriverError({
                driver: CodexDriver.driverKind,
                instanceId: input.instanceId,
                detail: "fixture creation failed",
              });
            }
            return yield* CodexDriver.create(input);
          }),
        };
        const siblingId = ProviderInstanceId.make("sibling");
        const retiredId = ProviderInstanceId.make("retired");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          config: makeCodexConfig({ homePath }),
        };
        yield* Effect.gen(function* () {
          const { registry, mutator } = yield* makeProviderInstanceRegistry({
            drivers: [driver],
            configMap: { [siblingId]: entry },
          });
          const sibling = yield* registry.getInstance(siblingId);
          const finalizerCount = () => {
            const state = parent.state;
            return state._tag === "Open" ? (state.finalizers?.size ?? 1) : 0;
          };
          const baseline = finalizerCount();
          for (let index = 0; index < 20; index++) {
            yield* mutator.reconcile({
              [siblingId]: entry,
              [retiredId]: {
                ...entry,
                config: makeCodexConfig({
                  homePath,
                  binaryPath: scenario === "creation failure" ? "creation-failure" : "unused-codex",
                  customModels: [`revision-${index}`],
                }),
              },
            });
            if (scenario === "removal") yield* mutator.reconcile({ [siblingId]: entry });
          }
          yield* mutator.reconcile({ [siblingId]: entry });
          expect(yield* registry.getInstance(siblingId)).toBe(sibling);
          expect(closes).toBe(creates - 1);
          expect(parent.state._tag).toBe("Open");
          expect(finalizerCount()).toBe(baseline);
        }).pipe(
          Effect.provideService(Scope.Scope, parent),
          Effect.ensuring(Scope.close(parent, Exit.void)),
        );
        expect(closes).toBe(creates);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["replacement", "removal"] as const)(
    "hides retired instances during reconcile (%s)",
    (scenario) =>
      Effect.gen(function* () {
        let closed = 0;
        const replacementStarted = yield* Deferred.make<void>();
        const releaseReplacement = yield* Deferred.make<void>();
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: (input) =>
            Effect.gen(function* () {
              if (input.displayName === "Second") {
                yield* Deferred.succeed(replacementStarted, undefined);
                yield* Deferred.await(releaseReplacement);
              }
              const instance = yield* CodexDriver.create(input);
              yield* Effect.addFinalizer(() => Effect.sync(() => closed++));
              return instance;
            }),
        };
        const retiredId = ProviderInstanceId.make("retired");
        const siblingId = ProviderInstanceId.make("sibling");
        const nextId = scenario === "replacement" ? retiredId : ProviderInstanceId.make("new");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          config: makeCodexConfig({}),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [retiredId]: entry, [siblingId]: entry },
        });
        const sibling = yield* registry.getInstance(siblingId);
        const reconcile = yield* mutator
          .reconcile({
            [siblingId]: entry,
            [nextId]: {
              ...entry,
              displayName: "Second",
              config: makeCodexConfig({ customModels: ["replacement-model"] }),
            },
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(replacementStarted);
        expect(closed).toBe(1);
        expect(yield* registry.getInstance(retiredId)).toBeUndefined();
        expect(yield* registry.listInstances).toEqual([sibling]);
        yield* Deferred.succeed(releaseReplacement, undefined);
        yield* Fiber.join(reconcile);
        expect((yield* registry.getInstance(nextId))?.displayName).toBe("Second");
        expect(yield* registry.getInstance(siblingId)).toBe(sibling);
        expect(closed).toBe(1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([{ displayName: "Renamed" }, { accentColor: "#ff0000" }])(
    "keeps the live instance when only %o changes",
    (presentation) =>
      Effect.gen(function* () {
        let closed = 0;
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: (input) =>
            Effect.gen(function* () {
              const instance = yield* CodexDriver.create(input);
              yield* Effect.addFinalizer(() => Effect.sync(() => closed++));
              return instance;
            }),
        };
        const instanceId = ProviderInstanceId.make("account-a");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          displayName: "Account A",
          config: makeCodexConfig({}),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: entry },
        });
        const instance = yield* registry.getInstance(instanceId);
        const changes = yield* registry.subscribeChanges;
        yield* mutator.reconcile({ [instanceId]: { ...entry, ...presentation } });
        expect(closed).toBe(0);
        expect(yield* registry.getInstance(instanceId)).toBe(instance);
        yield* PubSub.take(changes);
        expect(yield* instance!.snapshot.getSnapshot).toMatchObject(presentation);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("retires the adapter only when a runtime setting changes", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("account-a");
      const entry = {
        driver: CodexDriver.driverKind,
        enabled: false,
        displayName: "Account A",
        config: makeCodexConfig({}),
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap: { [instanceId]: entry },
      });
      const retired = (yield* registry.getInstance(instanceId))!.orchestrationAdapter.retired!;
      const retiredFiber = yield* retired.pipe(Effect.forkChild({ startImmediately: true }));

      yield* mutator.reconcile({ [instanceId]: { ...entry, displayName: "Renamed" } });
      expect(retiredFiber.pollUnsafe()).toBeUndefined();

      yield* mutator.reconcile({
        [instanceId]: { ...entry, config: makeCodexConfig({ customModels: ["next"] }) },
      });
      yield* Fiber.join(retiredFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("restores the default Pi name after clearing a saved custom label", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("pi-account");
      const entry = {
        driver: PiDriver.driverKind,
        enabled: true,
        config: { ...PiDriver.defaultConfig(), binaryPath: "unused-pi" },
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [PiDriver],
        configMap: { [instanceId]: { ...entry, displayName: "My Pi account" } },
      });
      const initial = yield* registry.getInstance(instanceId);
      const before = yield* initial!.snapshot.getSnapshot;
      expect(before.displayName).toBe("My Pi account");

      yield* mutator.reconcile({ [instanceId]: entry });

      const updated = yield* registry.getInstance(instanceId);
      const after = yield* updated!.snapshot.getSnapshot;
      expect(after.displayName).toBe("Pi");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("treats an explicit in-config enabled:false as disabling despite the envelope", () =>
    Effect.gen(function* () {
      const staleId = ProviderInstanceId.make("codex_stale");
      const configMap: ProviderInstanceConfigMap = {
        [staleId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: makeCodexConfig({ enabled: false }),
        },
      };

      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap,
      });

      const instance = yield* registry.getInstance(staleId);
      expect(instance).toBeDefined();
      expect(instance!.enabled).toBe(false);
      const snapshot = yield* instance!.snapshot.getSnapshot;
      expect(snapshot.enabled).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists a blocked driver's instances as unavailable without running them", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex");
      const reason = "Example Corp's policy does not allow the Codex provider.";
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap: { [instanceId]: { driver: ProviderDriverKind.make("codex") } },
        blockedReason: (driver) => (driver === "codex" ? reason : undefined),
      });

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.availability).toBe("unavailable");
      expect(unavailable?.unavailableReason).toBe(reason);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("runs Codex and Claude readiness probes from configured tilde paths", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();

      const codexId = ProviderInstanceId.make("codex_tilde");
      const claudeId = ProviderInstanceId.make("claude_tilde");
      const configMap: ProviderInstanceConfigMap = {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          environment: [
            {
              name: "T3_CODEX_COLLAB_SCRIPT",
              value: fixtures.codexScriptPath,
              sensitive: false,
            },
          ],
          config: makeCodexConfig({ enabled: true, binaryPath: fixtures.codexBinaryPath }),
        },
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      };

      const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv | ClaudeDriverEnv>({
        drivers: [CodexDriver, ClaudeDriver],
        configMap,
      });
      const codex = yield* registry.getInstance(codexId);
      const claude = yield* registry.getInstance(claudeId);
      expect(codex).toBeDefined();
      expect(claude).toBeDefined();

      const [codexSnapshot, claudeSnapshot] = yield* Effect.all(
        [codex!.snapshot.refresh, claude!.snapshot.refresh],
        { concurrency: "unbounded" },
      );
      expect(codexSnapshot).toMatchObject({ status: "ready", installed: true, version: "0.0.0" });
      expect(claudeSnapshot).toMatchObject({
        status: "ready",
        installed: true,
        version: "2.1.219",
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("runs Claude instance probes in the server state dir, not the server cwd", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const claudeId = ProviderInstanceId.make("claude_state_dir");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            // Packaged desktop starts in $HOME, where some claude wrappers refuse to run.
            environment: [{ name: "T3_CLAUDE_REQUIRED_CWD", value: stateDir, sensitive: false }],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      expect(yield* claude!.snapshot.refresh).toMatchObject({
        status: "ready",
        version: "2.1.219",
        auth: { status: "authenticated" },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("applies the lowest maxEffortLevel across Claude's settings sources", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_source_effort_cap");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              {
                name: "T3_CLAUDE_SETTINGS_SOURCES",
                // The merged `effective` settings read as exempting Opus 5; the flag tier's
                // top-level cap still applies to it.
                value: JSON.stringify([
                  {
                    source: "userSettings",
                    settings: { modelSettings: { "claude-opus-5": { maxEffortLevel: "max" } } },
                  },
                  { source: "flagSettings", settings: { maxEffortLevel: "high" } },
                ]),
                sensitive: false,
              },
            ],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      const snapshot = yield* claude!.snapshot.refresh;
      const maxLabel = snapshot.models
        .find((model) => model.slug === "claude-opus-5")
        ?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
          descriptor.id === "effort" && descriptor.type === "select"
            ? descriptor.options.filter((option) => option.id === "max")
            : [],
        )[0]?.label;
      expect(maxLabel).toBe("Max (capped to High)");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps uncapped efforts when the CLI rejects get_settings", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_settings_unsupported");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [{ name: "T3_CLAUDE_SETTINGS_UNSUPPORTED", value: "1", sensitive: false }],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      const snapshot = yield* claude!.snapshot.refresh;
      const effortLabels = snapshot.models.flatMap((model) =>
        (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
          descriptor.id === "effort" && descriptor.type === "select"
            ? descriptor.options.map((option) => option.label)
            : [],
        ),
      );
      expect(effortLabels).toContain("Max");
      expect(effortLabels.some((label) => label.includes("capped"))).toBe(false);
      expect(snapshot.auth).toMatchObject({ status: "authenticated", email: "test@example.com" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("scopes Claude's one-probe fallback to the logged-in organization", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const accountConfigPath = path.join(fixtures.claudeHomePath, ".claude.json");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-a" } }),
      );
      const claudeId = ProviderInstanceId.make("claude_probe_recovery");
      let probeCount = 0;
      let successfulProbeCount = 0;
      let failProbe = false;
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: () => {
              probeCount++;
              if (failProbe) return Promise.reject(new Error("initialization failed"));
              successfulProbeCount++;
              return Promise.resolve({
                commands: [
                  {
                    name: successfulProbeCount === 1 ? "last-good" : "recovered",
                    description: "",
                    argumentHint: "",
                  },
                ],
                account: {
                  email:
                    successfulProbeCount === 1 ? "account-a@example.com" : "account-b@example.com",
                  subscriptionType: "pro",
                  tokenSource: "oauth",
                },
              });
            },
          }) as ReturnType<typeof ClaudeSdk.query>,
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            usageAccess: "allowed",
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);
      expect(claude).toBeDefined();

      const first = yield* claude!.snapshot.refresh;
      expect(first).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-a@example.com", workspaceId: "org-a" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      });
      expect(probeCount).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-b" } }),
      );
      yield* claude!.invalidateCaches ?? Effect.void;
      failProbe = true;
      const accountChangedFailure = yield* claude!.snapshot.refresh;

      expect(accountChangedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(accountChangedFailure.checkedAt).not.toBe(first.checkedAt);
      expect(accountChangedFailure.usageLimits).toBeUndefined();
      expect(accountChangedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      );
      const failedProbeCount = probeCount;
      expect(failedProbeCount).toBeGreaterThan(1);

      failProbe = false;
      const recovered = yield* claude!.snapshot.refresh;
      expect(recovered).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      const recoveredProbeCount = probeCount;
      expect(recoveredProbeCount).toBeGreaterThan(failedProbeCount);

      yield* TestClock.adjust("1 second");
      yield* claude!.invalidateCaches ?? Effect.void;
      failProbe = true;
      const sameAccountFailure = yield* claude!.snapshot.refresh;
      expect(sameAccountFailure).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      const sameAccountFailureProbeCount = probeCount;
      expect(sameAccountFailureProbeCount).toBeGreaterThan(recoveredProbeCount);

      const repeatedFailure = yield* claude!.snapshot.refresh;
      expect(repeatedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(repeatedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      );
      expect(probeCount).toBeGreaterThan(sameAccountFailureProbeCount);
    }).pipe(Effect.provide(layerTest)),
  );

  const makeClaudeResetRegistry = (
    claim: { result: string; usageFailsAfterClaim: boolean },
    usageAccess: "allowed" | undefined,
    organizations: {
      readonly shared: string;
      readonly ownLogin: string | undefined;
    } = { shared: "fake-org", ownLogin: "fake-org" },
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixtures = yield* makeTildeProviderFixtures();
      const marker = path.join(fixtures.claudeHomePath, "redeemed");
      let usageReads = 0;
      yield* fs.writeFileString(
        path.join(fixtures.claudeHomePath, ".credentials.json"),
        '{"claudeAiOauth":{"accessToken":"fake-token"}}',
      );
      yield* fs.writeFileString(
        path.join(fixtures.claudeHomePath, ".claude.json"),
        JSON.stringify({ oauthAccount: { organizationUuid: organizations.shared } }),
      );
      const claims: Array<string> = [];
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.endsWith("/api/oauth/profile") && organizations.ownLogin) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                account: { uuid: "fake-account", email: "test@example.com" },
                organization: { uuid: organizations.ownLogin },
              }),
            );
          }
          if (request.url.endsWith("/api/oauth/usage")) {
            usageReads += 1;
            const redeemed = yield* fs.exists(marker);
            if (redeemed && claim.usageFailsAfterClaim) {
              return HttpClientResponse.fromWeb(request, new Response("{}", { status: 500 }));
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                five_hour: { utilization: redeemed ? 0 : 100, resets_at: null },
                cedar_ember: {
                  eligible: true,
                  next_grant_id: "grant_a",
                  grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
                },
              }),
            );
          }
          if (request.url.endsWith("/reset_rate_limits")) {
            claims.push(new URL(request.url).pathname);
            yield* fs.writeFileString(marker, "redeemed");
            return HttpClientResponse.fromWeb(request, Response.json({ result: claim.result }));
          }
          return HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }));
        }).pipe(Effect.orDie),
      );
      const instanceId = ProviderInstanceId.make("claude_reset");
      const entry: ProviderInstanceConfig = {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        ...(usageAccess === undefined ? {} : { usageAccess }),
        config: makeClaudeConfig({
          enabled: true,
          binaryPath: fixtures.claudeBinaryPath,
          homePath: fixtures.claudeHomePath,
        }),
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [ClaudeDriver],
        configMap: { [instanceId]: entry },
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));
      return { registry, mutator, instanceId, entry, usageReads: () => usageReads, claims };
    });

  const requestUsage = (instance: ProviderInstance) =>
    instance.snapshot.refreshUsage!.pipe(
      Effect.provideService(UsageRefreshRequested, true),
      Effect.andThen(instance.snapshot.getSnapshot),
    );

  const redeemClaudeReset = (claim: { result: string; usageFailsAfterClaim: boolean }) =>
    Effect.gen(function* () {
      const { registry, instanceId, usageReads } = yield* makeClaudeResetRegistry(claim, "allowed");
      const instance = yield* registry.getInstance(instanceId);
      expect(instance).toBeDefined();
      yield* instance!.snapshot.refresh;
      const before = yield* requestUsage(instance!);
      expect(usageReads()).toBe(1);
      expect(before.usageLimits?.windows[0]?.usedPercent).toBe(100);
      expect(before.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
      const outcome = yield* instance!.consumeResetCredit!(undefined).pipe(Effect.result);
      expect(usageReads()).toBe(2);
      return { outcome, after: yield* instance!.snapshot.getSnapshot };
    }).pipe(
      // macOS logins live in the Keychain, where resets are never read.
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(layerTest),
    );

  it.live.skipIf(windowsHost)(
    "reads Claude's sign-in for its organization and reset credits only once usage access is allowed",
    () =>
      Effect.gen(function* () {
        const { registry, mutator, instanceId, entry, usageReads } = yield* makeClaudeResetRegistry(
          { result: "reset", usageFailsAfterClaim: false },
          undefined,
        );
        const instance = yield* registry.getInstance(instanceId);
        const before = yield* instance!.snapshot.refresh;
        expect(before.usageLimits?.needsUsageAccess).toBe(true);
        expect(before.usageLimits?.resetCredits).toBeUndefined();
        expect(before.auth.workspaceId).toBeUndefined();

        const limitsOnly = yield* requestUsage(instance!);
        expect(limitsOnly.usageLimits?.needsUsageAccess).toBe(true);
        expect(limitsOnly.auth.workspaceId).toBeUndefined();
        expect(usageReads()).toBe(0);

        yield* mutator.reconcile({ [instanceId]: { ...entry, usageAccess: "allowed" } });
        // Granting access keeps the running instance, so its sessions survive.
        expect(yield* registry.getInstance(instanceId)).toBe(instance);
        const checked = yield* instance!.snapshot.refresh;
        expect(checked.auth.workspaceId).toBe("fake-org");
        expect(usageReads()).toBe(0);
        const after = yield* requestUsage(instance!);
        expect(after.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
        expect(usageReads()).toBe(1);

        yield* mutator.reconcile({ [instanceId]: entry });
        const revoked = yield* instance!.snapshot.refresh;
        expect(revoked.usageLimits?.needsUsageAccess).toBe(true);
        expect(revoked.usageLimits?.resetCredits).toBeUndefined();
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)("refreshes Claude usage after redeeming a reset", () =>
    Effect.gen(function* () {
      const { outcome, after } = yield* redeemClaudeReset({
        result: "reset",
        usageFailsAfterClaim: false,
      });
      expect(outcome).toMatchObject({ _tag: "Success", success: "reset" });
      expect(after.usageLimits?.windows[0]?.usedPercent).toBe(0);
    }),
  );

  it.live.skipIf(windowsHost)(
    "claims a Claude reset for the organization its own login names, never the shared config's",
    () =>
      Effect.gen(function* () {
        const redeemWith = Effect.fnUntraced(function* (ownLogin: string | undefined) {
          const { registry, instanceId, claims } = yield* makeClaudeResetRegistry(
            { result: "reset", usageFailsAfterClaim: false },
            "allowed",
            { shared: "someone-elses-org", ownLogin },
          );
          const instance = yield* registry.getInstance(instanceId);
          yield* instance!.snapshot.refresh;
          yield* requestUsage(instance!);
          const outcome = yield* instance!.consumeResetCredit!(undefined);
          return { outcome, claims };
        });

        expect(yield* redeemWith("own-org")).toEqual({
          outcome: "reset",
          claims: ["/api/organizations/own-org/reset_rate_limits"],
        });
        expect(yield* redeemWith(undefined)).toEqual({ outcome: "noCredit", claims: [] });
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "reports Claude's answer when a claim changed nothing and the re-probe fails",
    () =>
      Effect.gen(function* () {
        const { outcome } = yield* redeemClaudeReset({
          result: "already_used",
          usageFailsAfterClaim: true,
        });
        expect(outcome).toMatchObject({ _tag: "Success", success: "alreadyRedeemed" });
      }),
  );

  const makeSharedConfigLogins = Effect.fnUntraced(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtures = yield* makeTildeProviderFixtures();
    const storageDir = path.join(fixtures.claudeHomePath, "personal");
    yield* fs.makeDirectory(storageDir);
    for (const [directory, accessToken] of [
      [fixtures.claudeHomePath, "work-token"],
      [storageDir, "personal-token"],
    ] as const) {
      yield* fs.writeFileString(
        path.join(directory, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken, expiresAt: 4_102_444_800_000 } }),
      );
    }
    yield* fs.writeFileString(
      path.join(fixtures.claudeHomePath, ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          accountUuid: "personal-account",
          emailAddress: "personal@example.com",
          organizationUuid: "personal-org",
        },
      }),
    );
    const profiles: Record<string, string> = {
      "work-token": "work",
      "personal-token": "personal",
    };
    const requests: Array<string> = [];
    const client = HttpClient.make((request) => {
      const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
      const pathname = new URL(request.url).pathname;
      requests.push(`${pathname} ${token}`);
      const name = profiles[token];
      if (pathname === "/api/oauth/profile" && name) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              account: { uuid: `${name}-account`, email: `${name}@example.com` },
              organization: { uuid: `${name}-org` },
            }),
          ),
        );
      }
      if (pathname === "/api/oauth/usage" && name) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              seven_day: {
                utilization: name === "work" ? 30 : 48,
                resets_at: "2100-01-01T00:00:00.000Z",
              },
              cedar_ember:
                name === "personal"
                  ? {
                      eligible: true,
                      next_grant_id: "grant_personal",
                      grants: [{ id: "grant_personal", resets_left: 1, usable_now: true }],
                    }
                  : { eligible: false },
            }),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" })),
      );
    });
    const instance = ({ separate }: { readonly separate: boolean }): ProviderInstanceConfig => ({
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      usageAccess: "allowed",
      ...(separate
        ? {
            environment: [
              { name: "CLAUDE_SECURESTORAGE_CONFIG_DIR", value: storageDir, sensitive: false },
            ],
          }
        : {}),
      config: makeClaudeConfig({
        enabled: true,
        binaryPath: fixtures.claudeBinaryPath,
        homePath: fixtures.claudeHomePath,
      }),
    });
    const keychain = Effect.fnUntraced(function* (found: boolean) {
      const tokens = new Map<string, string>();
      for (const [itemDir, accessToken] of [
        [fixtures.claudeHomePath, "work-token"],
        [storageDir, "personal-token"],
      ] as const) {
        const item = yield* claudeKeychainItem({ storageDir: itemDir, user: undefined });
        tokens.set(
          item.service,
          JSON.stringify({ claudeAiOauth: { accessToken, expiresAt: 4_102_444_800_000 } }),
        );
      }
      return ({ args }: { readonly args: ReadonlyArray<string> }) =>
        Effect.succeed(
          found && tokens.has(args.at(-1) ?? "")
            ? { code: 0, stdout: tokens.get(args.at(-1) ?? "") ?? "", timedOut: false }
            : { code: 44, stdout: "", timedOut: false },
        );
    });
    const usageRequests = () =>
      requests.filter((request) => request.startsWith("/api/oauth/usage"));
    return { client, requests, usageRequests, instance, keychain, storageDir };
  });

  it.live.skipIf(windowsHost)(
    "reads each Claude login's usage only when Limits asks, with that login's own token",
    () =>
      Effect.gen(function* () {
        const logins = yield* makeSharedConfigLogins();
        const workId = ProviderInstanceId.make("claude_work");
        const personalId = ProviderInstanceId.make("claude_personal");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: {
            [workId]: logins.instance({ separate: false }),
            [personalId]: logins.instance({ separate: true }),
          },
        }).pipe(Effect.provideService(HttpClient.HttpClient, logins.client));
        const work = (yield* registry.getInstance(workId))!;
        const personal = (yield* registry.getInstance(personalId))!;
        const weekly = (snapshot: ServerProvider) =>
          snapshot.usageLimits?.windows.map((window) => window.usedPercent);

        for (const instance of [work, personal]) {
          yield* instance.snapshot.refresh;
          yield* instance.snapshot.refreshUsage!;
        }
        expect(logins.usageRequests()).toEqual([]);

        expect(weekly(yield* requestUsage(work))).toEqual([30]);
        expect(weekly(yield* requestUsage(personal))).toEqual([48]);
        expect(logins.usageRequests()).toEqual([
          "/api/oauth/usage work-token",
          "/api/oauth/usage personal-token",
        ]);

        yield* requestUsage(work);
        expect(weekly(yield* personal.snapshot.refresh)).toEqual([48]);
        expect(logins.usageRequests()).toHaveLength(2);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "reports each Claude login sharing a config dir as the account its own token names",
    () =>
      Effect.gen(function* () {
        const logins = yield* makeSharedConfigLogins();
        const work = ProviderInstanceId.make("claude_work");
        const personal = ProviderInstanceId.make("claude_personal");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: {
            [work]: logins.instance({ separate: false }),
            [personal]: logins.instance({ separate: true }),
          },
        }).pipe(Effect.provideService(HttpClient.HttpClient, logins.client));

        const workSnapshot = yield* (yield* registry.getInstance(work))!.snapshot.refresh;
        const personalSnapshot = yield* (yield* registry.getInstance(personal))!.snapshot.refresh;

        expect([workSnapshot.auth.email, workSnapshot.auth.workspaceId]).toEqual([
          "work@example.com",
          "work-org",
        ]);
        expect([personalSnapshot.auth.email, personalSnapshot.auth.workspaceId]).toEqual([
          "personal@example.com",
          "personal-org",
        ]);
        expect(personalSnapshot.usageLimits?.credentialFingerprint).toBeDefined();
        expect(workSnapshot.usageLimits?.credentialFingerprint).not.toBe(
          personalSnapshot.usageLimits?.credentialFingerprint,
        );
        expect(logins.usageRequests()).toEqual([]);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "reads both macOS Claude logins sharing a config dir from their own Keychain items",
    () =>
      Effect.gen(function* () {
        const logins = yield* makeSharedConfigLogins();
        const work = ProviderInstanceId.make("claude_work");
        const personal = ProviderInstanceId.make("claude_personal");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: {
            [work]: logins.instance({ separate: false }),
            [personal]: logins.instance({ separate: true }),
          },
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, logins.client),
          Effect.provideService(ClaudeKeychain, yield* logins.keychain(true)),
        );
        const workSnapshot = yield* (yield* registry.getInstance(work))!.snapshot.refresh;
        const personalSnapshot = yield* (yield* registry.getInstance(personal))!.snapshot.refresh;
        expect([workSnapshot.auth.email, personalSnapshot.auth.email]).toEqual([
          "work@example.com",
          "personal@example.com",
        ]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "reports the CLI's account, without a fingerprint, for a default login it cannot read",
    () =>
      Effect.gen(function* () {
        const logins = yield* makeSharedConfigLogins();
        const work = ProviderInstanceId.make("claude_work");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: { [work]: logins.instance({ separate: false }) },
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, logins.client),
          Effect.provideService(ClaudeKeychain, yield* logins.keychain(false)),
        );
        const snapshot = yield* (yield* registry.getInstance(work))!.snapshot.refresh;

        expect([snapshot.auth.email, snapshot.usageLimits?.credentialFingerprint]).toEqual([
          "test@example.com",
          undefined,
        ]);
        expect(logins.requests.filter((request) => request.includes("-token"))).toEqual([]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "names a Claude instance signed in through an environment token by that token, not the saved login",
    () =>
      Effect.gen(function* () {
        const logins = yield* makeSharedConfigLogins();
        const team = ProviderInstanceId.make("claude_team");
        const base = logins.instance({ separate: false });
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: {
            [team]: {
              ...base,
              environment: [
                { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "team-token", sensitive: false },
              ],
            },
          },
        }).pipe(Effect.provideService(HttpClient.HttpClient, logins.client));
        const instance = (yield* registry.getInstance(team))!;
        const refreshed = yield* instance.snapshot.refresh;
        yield* instance.snapshot.refreshUsage!;
        const afterUsage = yield* instance.snapshot.getSnapshot;
        expect([refreshed.auth.email, afterUsage.auth.email]).toEqual([
          "test@example.com",
          "test@example.com",
        ]);
        expect(afterUsage.usageLimits?.credentialFingerprint).toBeUndefined();
        expect(
          logins.requests.filter((request) => request.startsWith("/api/oauth/profile")),
        ).toEqual([]);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "does not probe or label a re-signed-in Claude login until its new token is confirmed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const logins = yield* makeSharedConfigLogins();
        const confirm = yield* makeClaudeLoginIdentity({
          key: `file\0${logins.storageDir}`,
          readToken: readClaudeLoginToken(logins.storageDir).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          ),
          accountConfigPath: path.join(logins.storageDir, ".claude.json"),
        });
        expect(
          (yield* confirm("2.1.330").pipe(
            Effect.provideService(HttpClient.HttpClient, logins.client),
          ))?.identity.email,
        ).toBe("personal@example.com");
        yield* fs.writeFileString(
          path.join(logins.storageDir, ".credentials.json"),
          JSON.stringify({
            claudeAiOauth: { accessToken: "other-account-token", expiresAt: 4_102_444_800_000 },
          }),
        );

        const personal = ProviderInstanceId.make("claude_personal");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: { [personal]: logins.instance({ separate: true }) },
        }).pipe(Effect.provideService(HttpClient.HttpClient, logins.client));
        const instance = (yield* registry.getInstance(personal))!;
        yield* instance.snapshot.refresh;
        const snapshot = yield* requestUsage(instance);

        expect(snapshot.auth.email).toBe("personal@example.com");
        expect(snapshot.usageLimits?.windows).toEqual([]);
        expect(logins.usageRequests()).toEqual([]);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "keeps reading a Claude login on request after one failed capability probe",
    () =>
      Effect.gen(function* () {
        const logins = yield* makeSharedConfigLogins();
        let failProbe = false;
        const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
          () =>
            ({
              initializationResult: () =>
                failProbe
                  ? Promise.reject(new Error("initialization failed"))
                  : Promise.resolve({
                      commands: [],
                      account: {
                        email: "personal@example.com",
                        subscriptionType: "max",
                        tokenSource: "claude.ai",
                      },
                    }),
            }) as unknown as ReturnType<typeof ClaudeSdk.query>,
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
        const personal = ProviderInstanceId.make("claude_personal");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: { [personal]: logins.instance({ separate: true }) },
        }).pipe(Effect.provideService(HttpClient.HttpClient, logins.client));
        const instance = (yield* registry.getInstance(personal))!;
        yield* instance.snapshot.refresh;
        failProbe = true;
        yield* instance.invalidateCaches ?? Effect.void;
        yield* instance.snapshot.refresh;

        const snapshot = yield* requestUsage(instance);
        expect(logins.usageRequests()).toEqual(["/api/oauth/usage personal-token"]);
        expect(snapshot.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([48]);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "renews a new login's expired sign-in once, and a known one only before a read the cache decides to make",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const logins = yield* makeSharedConfigLogins();
        const credentials = path.join(logins.storageDir, ".credentials.json");
        const writeToken = (accessToken: string, expiresAt: number) =>
          fs.writeFileString(
            credentials,
            JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } }),
          );
        yield* writeToken("expired-token", 1_000);
        let renews: { readonly started: () => void; readonly done: Promise<void> } | undefined;
        let probes = 0;
        const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
          () =>
            ({
              initializationResult: async () => {
                probes += 1;
                if (renews) {
                  renews.started();
                  await renews.done;
                }
                return {
                  commands: [],
                  account: {
                    email: "personal@example.com",
                    subscriptionType: "max",
                    tokenSource: "claude.ai",
                  },
                };
              },
            }) as unknown as ReturnType<typeof ClaudeSdk.query>,
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
        const personal = ProviderInstanceId.make("claude_personal");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: { [personal]: logins.instance({ separate: true }) },
        }).pipe(Effect.provideService(HttpClient.HttpClient, logins.client));
        const instance = (yield* registry.getInstance(personal))!;
        yield* instance.snapshot.refresh;
        const probesBefore = probes;

        const unconfirmed = yield* requestUsage(instance);
        yield* requestUsage(instance);
        expect(probes).toBe(probesBefore + 1);
        expect(logins.usageRequests()).toEqual([]);
        expect(unconfirmed.usageLimits?.unavailable?.message).toMatch(/needs refreshing/);

        yield* writeToken("personal-token", 4_102_444_800_000);
        yield* instance.snapshot.refresh;
        yield* writeToken("personal-token", 1_000);
        const probesConfirmed = probes;
        const started = Promise.withResolvers<void>();
        const done = Promise.withResolvers<void>();
        renews = { started: () => started.resolve(), done: done.promise };
        const reading = yield* requestUsage(instance).pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* writeToken("personal-token", 4_102_444_800_000);
        done.resolve();
        const renewed = yield* Fiber.join(reading);
        expect(probes).toBe(probesConfirmed + 1);
        expect(logins.usageRequests()).toEqual(["/api/oauth/usage personal-token"]);
        expect(renewed.auth.email).toBe("personal@example.com");
        expect(renewed.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([48]);

        renews = undefined;
        yield* writeToken("personal-token", 1_000);
        const expiredWithReading = yield* requestUsage(instance);
        expect(expiredWithReading.usageLimits?.windows.map((window) => window.usedPercent)).toEqual(
          [48],
        );
        expect(probes).toBe(probesConfirmed + 1);
        expect(logins.usageRequests()).toHaveLength(1);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  const restartedLogin = Effect.fnUntraced(function* ({
    remembered,
    fresh,
    ownAccount,
  }: {
    readonly remembered: { readonly accountUuid: string; readonly organizationUuid: string };
    readonly fresh: boolean;
    readonly ownAccount?: { readonly accountUuid: string; readonly organizationUuid: string };
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const logins = yield* makeSharedConfigLogins();
    const credentials = path.join(logins.storageDir, ".credentials.json");
    const writeToken = (expiresAt: number) =>
      fs.writeFileString(
        credentials,
        JSON.stringify({ claudeAiOauth: { accessToken: "personal-token", expiresAt } }),
      );
    yield* writeToken(1_000);
    if (ownAccount) {
      yield* fs.writeFileString(
        path.join(logins.storageDir, ".claude.json"),
        JSON.stringify({ oauthAccount: ownAccount }),
      );
    }
    const cacheDir = path.join((yield* ServerConfig.ServerConfig).stateDir, "claude-usage");
    const rememberedFingerprint = yield* claudeAccountFingerprint(remembered);
    const loginFile = path.join(
      cacheDir,
      "logins",
      `${yield* sha256Hex(`file\0${logins.storageDir}`)}.json`,
    );
    yield* fs.makeDirectory(path.dirname(loginFile), { recursive: true });
    yield* fs.writeFileString(
      loginFile,
      JSON.stringify({
        credentialFingerprint: rememberedFingerprint,
        email: "remembered@example.com",
      }),
    );
    if (fresh) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      yield* fs.writeFileString(
        path.join(cacheDir, `${rememberedFingerprint}.json`),
        JSON.stringify({
          windows: [
            {
              window: { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 33 },
              readAt: now,
            },
          ],
          updatedAt: now,
          endpointReadAt: now,
          lastRequestAt: now,
        }),
      );
    }
    let probes = 0;
    let renewal: { readonly started: () => void; readonly done: Promise<void> } | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: async () => {
            probes += 1;
            if (renewal) {
              renewal.started();
              await renewal.done;
            }
            return {
              commands: [],
              account: {
                email: "personal@example.com",
                subscriptionType: "max",
                tokenSource: "claude.ai",
              },
            };
          },
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const personal = ProviderInstanceId.make("claude_personal");
    const { registry } = yield* makeProviderInstanceRegistry({
      drivers: [ClaudeDriver],
      configMap: { [personal]: logins.instance({ separate: true }) },
    }).pipe(Effect.provideService(HttpClient.HttpClient, logins.client));
    const instance = (yield* registry.getInstance(personal))!;
    yield* instance.snapshot.refresh;
    const probesBefore = probes;
    const renewDuring = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      const started = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      renewal = { started: () => started.resolve(), done: done.promise };
      const running = yield* effect.pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      yield* writeToken(4_102_444_800_000);
      done.resolve();
      return yield* Fiber.join(running);
    });
    return {
      logins,
      instance,
      renewDuring,
      probes: () => probes - probesBefore,
      remembered: fs.readFileString(loginFile),
      storedFor: (fingerprint: string) => fs.exists(path.join(cacheDir, `${fingerprint}.json`)),
    };
  });

  it.live.skipIf(windowsHost)(
    "after a restart, shows an expired login's remembered account without the CLI while its reading is current",
    () =>
      Effect.gen(function* () {
        const personal = { accountUuid: "personal-account", organizationUuid: "personal-org" };
        const skipped = yield* restartedLogin({ remembered: personal, fresh: true });
        const shown = yield* requestUsage(skipped.instance);
        expect(skipped.probes()).toBe(0);
        expect(skipped.logins.usageRequests()).toEqual([]);
        expect(shown.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([33]);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "after a restart, renews an expired login through the CLI when the cache decides to read its remembered account",
    () =>
      Effect.gen(function* () {
        const personal = { accountUuid: "personal-account", organizationUuid: "personal-org" };
        const read = yield* restartedLogin({ remembered: personal, fresh: false });
        const renewed = yield* read.renewDuring(requestUsage(read.instance));
        expect(read.probes()).toBe(1);
        expect(read.logins.usageRequests()).toEqual(["/api/oauth/usage personal-token"]);
        expect(renewed.auth.email).toBe("personal@example.com");
        expect(renewed.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([48]);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "tries a failed renewal of an expired sign-in once, not on every look",
    () =>
      Effect.gen(function* () {
        const personal = { accountUuid: "personal-account", organizationUuid: "personal-org" };
        const login = yield* restartedLogin({ remembered: personal, fresh: false });
        yield* requestUsage(login.instance);
        const again = yield* requestUsage(login.instance);
        expect(login.probes()).toBe(1);
        expect(login.logins.usageRequests()).toEqual([]);
        expect(again.usageLimits?.unavailable?.message).toMatch(/needs refreshing/);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "distrusts a remembered account that the login folder's own account file contradicts",
    () =>
      Effect.gen(function* () {
        const work = { accountUuid: "work-account", organizationUuid: "work-org" };
        const login = yield* restartedLogin({
          remembered: work,
          fresh: true,
          ownAccount: { accountUuid: "personal-account", organizationUuid: "personal-org" },
        });
        const snapshot = yield* requestUsage(login.instance);
        yield* requestUsage(login.instance);
        expect(login.probes()).toBe(1);
        expect(snapshot.usageLimits?.windows).toEqual([]);
        expect(snapshot.usageLimits?.credentialFingerprint).not.toBe(
          yield* claudeAccountFingerprint(work),
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "records under the account a renewed sign-in confirms when it is not the remembered one",
    () =>
      Effect.gen(function* () {
        const work = { accountUuid: "work-account", organizationUuid: "work-org" };
        const login = yield* restartedLogin({ remembered: work, fresh: false });
        const snapshot = yield* login.renewDuring(requestUsage(login.instance));
        const personalFingerprint = yield* claudeAccountFingerprint({
          accountUuid: "personal-account",
          organizationUuid: "personal-org",
        });
        expect(login.probes()).toBe(1);
        expect(login.logins.usageRequests()).toEqual(["/api/oauth/usage personal-token"]);
        expect([snapshot.auth.email, snapshot.usageLimits?.credentialFingerprint]).toEqual([
          "personal@example.com",
          personalFingerprint,
        ]);
        expect(snapshot.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([48]);
        expect(JSON.parse(yield* login.remembered).credentialFingerprint).toBe(personalFingerprint);
        expect(yield* login.storedFor(yield* claudeAccountFingerprint(work))).toBe(false);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "never claims one account's reset with another account's token after a switch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const logins = yield* makeSharedConfigLogins();
        const personal = ProviderInstanceId.make("claude_personal");
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: { [personal]: logins.instance({ separate: true }) },
        }).pipe(Effect.provideService(HttpClient.HttpClient, logins.client));
        const instance = (yield* registry.getInstance(personal))!;
        yield* instance.snapshot.refresh;
        const before = yield* requestUsage(instance);
        expect(before.usageLimits?.resetCredits?.nextCreditId).toBe("grant_personal");

        yield* fs.writeFileString(
          path.join(logins.storageDir, ".credentials.json"),
          JSON.stringify({
            claudeAiOauth: { accessToken: "work-token", expiresAt: 4_102_444_800_000 },
          }),
        );
        expect(yield* instance.consumeResetCredit!(undefined)).toBe("noCredit");
        expect(logins.requests.filter((request) => request.includes("reset_rate_limits"))).toEqual(
          [],
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "shows a saved Claude reading only while the login's own token confirms its account",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const logins = yield* makeSharedConfigLogins();
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const fingerprint = yield* claudeAccountFingerprint({
          accountUuid: "personal-account",
          organizationUuid: "personal-org",
        });
        const file = path.join(stateDir, "claude-usage", `${fingerprint}.json`);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(
          file,
          JSON.stringify({
            windows: [
              {
                window: {
                  id: "seven_day",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 48,
                  resetsAt: "2100-01-01T00:00:00.000Z",
                },
                readAt: DateTime.toEpochMillis(yield* DateTime.now),
              },
            ],
          }),
        );
        const personal = ProviderInstanceId.make("claude_personal");
        const shownWith = Effect.fnUntraced(function* (tokenFound: boolean) {
          const { registry } = yield* makeProviderInstanceRegistry({
            drivers: [ClaudeDriver],
            configMap: { [personal]: logins.instance({ separate: true }) },
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, logins.client),
            Effect.provideService(ClaudeKeychain, yield* logins.keychain(tokenFound)),
          );
          const snapshot = yield* (yield* registry.getInstance(personal))!.snapshot.refresh;
          return snapshot.usageLimits?.windows.map((window) => window.usedPercent);
        });
        expect(yield* shownWith(true)).toEqual([48]);
        expect(yield* shownWith(false)).toEqual([]);
        expect(logins.usageRequests()).toEqual([]);
      }).pipe(Effect.provideService(HostProcess.Platform, "darwin"), Effect.provide(layerTest)),
  );

  const makeClaudeCacheFixture = Effect.fnUntraced(function* (state: "ready" | "signed-out") {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtures = yield* makeTildeProviderFixtures();
    const recovered = path.join(fixtures.claudeHomePath, "recovered");
    const probeLog = path.join(fixtures.claudeHomePath, "probes.log");
    const instanceId = ProviderInstanceId.make("claude_cache");
    const { registry } = yield* makeProviderInstanceRegistry({
      drivers: [ClaudeDriver],
      configMap: {
        [instanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          environment: [
            { name: "T3_CLAUDE_PROBE_LOG", value: probeLog, sensitive: false },
            ...(state === "ready"
              ? []
              : [
                  {
                    name: "T3_CLAUDE_LOGIN_MARKER",
                    value: recovered,
                    sensitive: false,
                  },
                ]),
          ],
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      },
    });
    const instance = yield* registry.getInstance(instanceId);
    expect(instance).toBeDefined();
    return {
      refresh: instance!.snapshot.refresh,
      recover: fs.writeFileString(recovered, ""),
      probeLog: fs.readFileString(probeLog),
    };
  });

  it.effect.skipIf(windowsHost)(
    "shows Claude signed in on the first refresh after signing back in",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeClaudeCacheFixture("signed-out");
        const before = yield* fixture.refresh;
        expect(before.auth.status).toBe("unauthenticated");
        expect(before.usageLimits).toBeUndefined();

        yield* fixture.recover;
        const after = yield* fixture.refresh;
        expect(after.auth.status).toBe("authenticated");
        expect(after.usageLimits?.needsUsageAccess).toBe(true);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "shadows instances whose driver is not registered in this build without failing boot",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex_main");
        const ghostId = ProviderInstanceId.make("ghost_main");

        const configMap: ProviderInstanceConfigMap = {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: makeCodexConfig({}),
          },
          [ghostId]: {
            driver: ProviderDriverKind.make("ghostDriver"),
            displayName: "A fork-only driver we don't ship",
            enabled: false,
            config: { arbitrary: "payload", preserved: true },
          },
        };

        const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv>({
          drivers: [CodexDriver],
          configMap,
        });

        const instances = yield* registry.listInstances;
        expect(instances).toHaveLength(1);
        expect(instances[0]!.instanceId).toBe(codexId);

        const unavailable = yield* registry.listUnavailable;
        expect(unavailable).toHaveLength(1);
        const ghost = unavailable[0]!;
        expect(ghost.instanceId).toBe(ghostId);
        expect(ghost.driver).toBe("ghostDriver");
        expect(ghost.availability).toBe("unavailable");
        expect(ghost.unavailableReason).toMatch(/ghostDriver/);
      }).pipe(Effect.provide(layerTest)),
  );
});

const DisabledByDefaultConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

describe("ProviderInstanceRegistry secret environment", () => {
  const driverKind = ProviderDriverKind.make("fake");
  const instanceId = ProviderInstanceId.make("fake_main");
  const secret: SecretReference = {
    provider: SecretProviderId.make("personal"),
    reference: "op://Private/OpenAI/credential",
  };

  function setup(
    initial: Record<string, string>,
    configSchema: AnyProviderDriver["configSchema"] = Schema.Unknown,
    config: unknown = {},
  ) {
    const vault = new Map(Object.entries(initial));
    const reads: Array<ReadonlyArray<string>> = [];
    const invalidated: Array<ReadonlyArray<string>> = [];
    const created: Array<ResolvedProviderInstanceEnvironment> = [];
    const configs: Array<unknown> = [];
    const driver: AnyProviderDriver = {
      driverKind,
      metadata: { displayName: "Fake" },
      configSchema,
      defaultConfig: () => ({}),
      create: (input) =>
        Effect.sync(() => {
          created.push(input.environment);
          configs.push(input.config);
          return { instanceId: input.instanceId, enabled: input.enabled } as ProviderInstance;
        }),
    };
    const gate = Deferred.makeUnsafe<void>();
    const resolver = Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) =>
        Deferred.await(gate).pipe(
          Effect.andThen(
            Effect.sync(() => {
              reads.push(references.map((reference) => reference.reference));
              return references.map((reference) => vault.get(reference.reference));
            }),
          ),
        ),
      invalidate: (references = []) =>
        Effect.sync(() => {
          invalidated.push(references.map((reference) => reference.reference));
        }),
    });
    const configMap: ProviderInstanceConfigMap = {
      [instanceId]: {
        driver: driverKind,
        config,
        environment: [
          { name: "OPENAI_API_KEY", value: secret, sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      },
    };
    const makeGated = makeProviderInstanceRegistry({ drivers: [driver], configMap }).pipe(
      Effect.provide(resolver),
    );
    // Secrets are read after startup, so wait for the change that applies them.
    const make = Effect.gen(function* () {
      const built = yield* makeGated;
      const changes = yield* built.registry.subscribeChanges;
      yield* Deferred.succeed(gate, undefined);
      yield* PubSub.take(changes);
      return built;
    });
    return { vault, reads, invalidated, created, configs, configMap, make, makeGated, gate };
  }

  it.effect("starts an instance with the secret its environment points at", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.make;

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(fixture.created).toEqual([
        [
          { name: "OPENAI_API_KEY", value: "sk-live", sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      ]);
    });
  });

  // An empty secret must not let a driver fall back to a credential the server inherited.
  it.effect.each([
    ["missing", {}],
    ["empty", { [secret.reference]: " " }],
  ] as const)("marks an instance unavailable when its secret is %s", ([, initial]) => {
    const fixture = setup(initial);
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;
      const readsAtStartup = fixture.reads.length;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      expect(fixture.created).toEqual([]);
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.unavailableReason).toContain("OPENAI_API_KEY");

      // A settings save that leaves it alone does not read the vault again.
      yield* mutator.reconcile({ ...fixture.configMap });
      expect(fixture.reads).toHaveLength(readsAtStartup);
      expect(yield* registry.listUnavailable).toHaveLength(1);
    });
  });

  it.effect("does not read the secrets of an instance its config decodes as disabled", () => {
    const fixture = setup({ [secret.reference]: "sk-live" }, DisabledByDefaultConfig);
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.makeGated;
      yield* mutator.reloadSecrets();

      expect(fixture.reads).toEqual([]);
      expect(fixture.invalidated).toEqual([]);
      expect(fixture.created).toHaveLength(1);
    });
  });

  it.effect("re-reads secrets on reload and rebuilds only when they changed", () => {
    const fixture = setup({});
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.set(secret.reference, "sk-live");
      yield* mutator.reloadSecrets();
      expect(fixture.invalidated).toEqual([[secret.reference]]);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);

      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created).toHaveLength(1);

      fixture.vault.set(secret.reference, "sk-rotated");
      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created.map((environment) => environment[0]?.value)).toEqual([
        "sk-live",
        "sk-rotated",
      ]);
    });
  });

  it.effect("reads a config field typed SettingsSecretValue and rebuilds when it rotates", () => {
    const apiKey: SecretReference = { ...secret, reference: "op://Private/Gateway/key" };
    const fixture = setup(
      { [secret.reference]: "sk-live", [apiKey.reference]: "gw-live" },
      Schema.Struct({ apiKey: SettingsSecretValue, model: Schema.String }),
      { apiKey, model: "m" },
    );
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.make;
      expect(fixture.reads.at(-1)).toEqual([secret.reference, apiKey.reference]);

      fixture.vault.set(apiKey.reference, "gw-rotated");
      yield* mutator.reloadSecrets();
      expect(fixture.configs).toEqual([
        { apiKey: "gw-live", model: "m" },
        { apiKey: "gw-rotated", model: "m" },
      ]);
    });
  });

  it.effect.each([
    { name: "Antigravity apiKey", schema: AntigravitySettings, field: "apiKey" },
    { name: "OpenCode serverPassword", schema: OpenCodeSettings, field: "serverPassword" },
  ])("hands the driver the secret its $name names", ({ schema, field }) => {
    const reference: SecretReference = { ...secret, reference: "op://Private/Provider/key" };
    const fixture = setup(
      { [secret.reference]: "sk-live", [reference.reference]: "provider-live" },
      schema,
      { enabled: true, [field]: reference },
    );
    return Effect.gen(function* () {
      yield* fixture.make;
      expect(fixture.configs).toEqual([expect.objectContaining({ [field]: "provider-live" })]);
    });
  });

  it.effect("keeps a working instance live when a reload cannot read its secret", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.delete(secret.reference);
      yield* mutator.reloadSecrets();

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
      expect(fixture.created).toHaveLength(1);
    });
  });

  it.effect("starts without waiting for secrets to be read", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.makeGated;
      const changes = yield* registry.subscribeChanges;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [pending] = yield* registry.listUnavailable;
      expect(pending?.unavailableReason).toBe("Reading secrets…");

      yield* Deferred.succeed(fixture.gate, undefined);
      yield* PubSub.take(changes);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
    });
  });
});
