import { EnvironmentId } from "@t3tools/contracts";
import { environmentIdsKey, refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

type RefreshResult = AsyncResult.AsyncResult<void, string>;

const state = vi.hoisted(() => ({
  refresh: (_environmentId: string): Promise<RefreshResult> => {
    throw new Error("refresh not set up");
  },
  inputs: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  waiters: [] as Array<
    (entry: { readonly environmentId: string; readonly input: unknown }) => void
  >,
}));
vi.mock("../../state/server", async () => {
  const Effect = await import("effect/Effect");
  return {
    serverEnvironment: {
      refreshProviders: {
        label: "refresh providers",
        run: (
          _registry: unknown,
          input: {
            readonly environmentId: string;
            readonly input?: unknown;
          },
        ) => {
          const entry = { environmentId: input.environmentId, input: input.input };
          state.inputs.push(entry);
          state.waiters.shift()?.(entry);
          return Effect.promise(() => state.refresh(input.environmentId)).pipe(
            Effect.flatMap((result) =>
              result._tag === "Failure" ? Effect.failCause(result.cause) : Effect.void,
            ),
          );
        },
      },
    },
  };
});

import {
  limitsAutoRefreshSetAtom,
  limitsReadOnOpenAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
} from "./usageLimitsRefresh";

const success: RefreshResult = AsyncResult.success(undefined);
const failure: RefreshResult = AsyncResult.failure(Cause.fail("offline"));

function setup(refresh: (environmentId: string) => Promise<RefreshResult>) {
  state.refresh = refresh;
  const registry = AtomRegistry.make();
  return {
    registry,
    failures: (ids: readonly EnvironmentId[]) => {
      const atom = limitsRefreshFailuresAtom(environmentIdsKey(ids));
      registry.mount(atom);
      return registry.get(atom);
    },
  };
}

it("keeps a newer environment failure when an older refresh finishes", async () => {
  const a = EnvironmentId.make("mobile-limits-a");
  const b = EnvironmentId.make("mobile-limits-b");
  const pending = Promise.withResolvers<RefreshResult>();
  const { registry, failures } = setup((environmentId) =>
    environmentId === a ? pending.promise : Promise.resolve(failure),
  );
  failures([a, b]);
  const first = refreshEnvironmentLimits(registry, a);
  await refreshEnvironmentLimits(registry, b, { automatic: true });
  expect(failures([a, b])).toEqual([b]);
  pending.resolve(success);
  await first;
  expect(failures([a, b])).toEqual([b]);
});

it("does not let an older refresh clear a newer failure for the same environment", async () => {
  const a = EnvironmentId.make("mobile-limits-race-a");
  const b = EnvironmentId.make("mobile-limits-race-b");
  const aFirst = Promise.withResolvers<RefreshResult>();
  const bFirst = Promise.withResolvers<RefreshResult>();
  let aCalls = 0;
  const { registry, failures } = setup((environmentId) =>
    environmentId === b
      ? bFirst.promise
      : ++aCalls === 1
        ? aFirst.promise
        : Promise.resolve(failure),
  );
  failures([a, b]);
  const older = Promise.all([
    refreshEnvironmentLimits(registry, a, { automatic: true }),
    refreshEnvironmentLimits(registry, b, { automatic: true }),
  ]);
  aFirst.resolve(success);
  await refreshUsageLimits({ environmentId: a, refresh: () => aFirst.promise });
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  bFirst.resolve(success);
  await older;
  expect(failures([a, b])).toEqual([a]);
});

it("skips an automatic refresh inside the throttle window without touching the outcome", async () => {
  const a = EnvironmentId.make("mobile-limits-throttle");
  const { registry, failures } = setup(() => Promise.resolve(failure));
  failures([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, a, { automatic: true });
  expect(failures([a])).toEqual([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([]);
});

it("keeps an environment id containing a comma as one environment", async () => {
  const id = EnvironmentId.make("lab,west");
  const requested: string[] = [];
  const firstRequest = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<RefreshResult>();
  const { registry, failures } = setup((environmentId) => {
    requested.push(environmentId);
    firstRequest.resolve();
    return pending.promise;
  });
  registry.mount(limitsAutoRefreshSetAtom(environmentIdsKey([id])));
  await firstRequest.promise;
  expect(requested).toEqual(["lab,west"]);

  pending.resolve(failure);
  await refreshEnvironmentLimits(registry, id);
  expect(failures([id])).toEqual([id]);
});

it("reads usage only from a manual refresh or once per opening, never from a reconnect", async () => {
  const a = EnvironmentId.make("mobile-limits-read-a");
  const b = EnvironmentId.make("mobile-limits-read-b");
  const { registry } = setup(() => Promise.resolve(success));
  state.inputs = [];
  const nextInput = () =>
    new Promise<{ readonly environmentId: string; readonly input: unknown }>((resolve) =>
      state.waiters.push(resolve),
    );
  const read = { limitsOnly: true, readUsage: true };

  const republished = nextInput();
  const release = registry.mount(limitsAutoRefreshSetAtom(environmentIdsKey([a])));
  expect(await republished).toEqual({ environmentId: a, input: { limitsOnly: true } });
  release();

  const gate = Promise.withResolvers<RefreshResult>();
  state.refresh = () => gate.promise;
  const opening = [nextInput(), nextInput()];
  const opened = registry.mount(limitsReadOnOpenAtom(JSON.stringify([1, "hook", [a, b]])));
  expect(
    (await Promise.all(opening)).toSorted((left, right) =>
      left.environmentId.localeCompare(right.environmentId),
    ),
  ).toEqual([
    { environmentId: a, input: read },
    { environmentId: b, input: read },
  ]);

  const joined = refreshEnvironmentLimits(registry, a, { read: true });
  gate.resolve(success);
  await joined;
  expect(state.inputs).toHaveLength(3);
  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, a, { read: true });
  expect(state.inputs.slice(3)).toEqual([{ environmentId: a, input: read }]);

  const c = EnvironmentId.make("mobile-limits-read-c");
  const reconnect = nextInput();
  const reconnected = registry.mount(limitsAutoRefreshSetAtom(environmentIdsKey([b, c])));
  expect(await reconnect).toEqual({ environmentId: c, input: { limitsOnly: true } });
  await refreshEnvironmentLimits(registry, c, { automatic: true });
  expect(state.inputs.slice(4)).toEqual([{ environmentId: c, input: { limitsOnly: true } }]);
  reconnected();
  opened();
});
