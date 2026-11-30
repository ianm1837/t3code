import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { environmentIdsKey } from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

type RefreshResult = AsyncResult.AsyncResult<void, string>;

const state = vi.hoisted(() => ({
  refresh: (_environmentId: string): Promise<RefreshResult> => {
    throw new Error("refresh not set up");
  },
  fresh: [] as Array<boolean | undefined>,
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
            readonly input?: { readonly limitsOnly?: boolean; readonly fresh?: boolean };
          },
        ) => {
          expect(input.input?.limitsOnly).toBe(true);
          state.fresh.push(input.input?.fresh);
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
  // Only the user's refreshes reached the server, and each asked providers to read again.
  expect(state.fresh).toEqual([true, true]);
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
  const read = { limitsOnly: true, fresh: false, readUsage: true };
  const manualRead = { limitsOnly: true, fresh: true, readUsage: true };
  const republish = { limitsOnly: true, fresh: false };

  const republished = nextInput();
  const release = registry.mount(limitsAutoRefreshSetAtom(environmentIdsKey([a])));
  expect(await republished).toEqual({ environmentId: a, input: republish });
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

  const afterOpening = refreshEnvironmentLimits(registry, a, { read: true });
  gate.resolve(success);
  await afterOpening;
  expect(state.inputs.slice(3)).toEqual([{ environmentId: a, input: manualRead }]);
  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, a, { read: true });
  expect(state.inputs.slice(4)).toEqual([{ environmentId: a, input: manualRead }]);

  const c = EnvironmentId.make("mobile-limits-read-c");
  const reconnect = nextInput();
  const reconnected = registry.mount(limitsAutoRefreshSetAtom(environmentIdsKey([b, c])));
  expect(await reconnect).toEqual({ environmentId: c, input: republish });
  await refreshEnvironmentLimits(registry, c, { automatic: true });
  expect(state.inputs.slice(5)).toEqual([{ environmentId: c, input: republish }]);
  reconnected();
  opened();
});
