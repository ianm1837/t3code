import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  inputs: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
}));
vi.mock("../../state/server", async () => {
  const Effect = await import("effect/Effect");
  return {
    serverEnvironment: {
      refreshProviders: {
        label: "refresh providers",
        run: (
          _registry: unknown,
          input: { readonly environmentId: string; readonly input?: unknown },
        ) =>
          Effect.sync(() => {
            state.inputs.push({ environmentId: input.environmentId, input: input.input });
          }),
      },
    },
  };
});

import { useLimitsRefreshOnOpen } from "./usageLimitsRefresh";

type Props = Parameters<typeof useLimitsRefreshOnOpen>[0];

function setup() {
  const registry = AtomRegistry.make();
  const root = createRoot(document.createElement("div"));
  function Probe(props: Props) {
    useLimitsRefreshOnOpen(props);
    return null;
  }
  return {
    async render(props: Props) {
      await act(async () =>
        root.render(
          <RegistryContext value={registry}>
            <Probe {...props} />
          </RegistryContext>,
        ),
      );
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("reads once per opening, once something is connected, and only republishes environments that connect later", async () => {
  using hook = setup();
  state.inputs = [];
  const a = EnvironmentId.make("hook-limits-a");
  const b = EnvironmentId.make("hook-limits,b");
  const c = EnvironmentId.make("hook-limits-c");
  const d = EnvironmentId.make("hook-limits-d");
  const republish = { limitsOnly: true, fresh: false };
  const read = { limitsOnly: true, fresh: false, readUsage: true };

  await hook.render({ active: true, connectedIds: [] });
  expect(state.inputs).toEqual([]);

  await hook.render({ active: true, connectedIds: [a, b] });
  await vi.waitFor(() => expect(state.inputs).toHaveLength(2));
  await hook.render({ active: true, connectedIds: [a, b] });
  await hook.render({ active: true, connectedIds: [a, b, c] });
  await vi.waitFor(() => expect(state.inputs).toHaveLength(3));

  await hook.render({ active: false, connectedIds: [a, b, c] });
  await hook.render({ active: true, connectedIds: [a, b, c] });
  await vi.waitFor(() => expect(state.inputs).toHaveLength(6));
  await hook.render({ active: true, connectedIds: [a, b, c, d] });
  await vi.waitFor(() => expect(state.inputs).toHaveLength(7));
  expect(state.inputs).toEqual([
    { environmentId: a, input: read },
    { environmentId: b, input: read },
    { environmentId: c, input: republish },
    { environmentId: a, input: read },
    { environmentId: b, input: read },
    { environmentId: c, input: read },
    { environmentId: d, input: republish },
  ]);
});
