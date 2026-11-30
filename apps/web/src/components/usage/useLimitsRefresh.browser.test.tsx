import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  inputs: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  presentations: new Map<string, unknown>(),
  presentationsAtom: Symbol("presentationsAtom"),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === state.presentationsAtom
        ? state.presentations
        : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest),
  };
});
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

import { useLimitsRefresh } from "./useLimitsRefresh";

const environment = (phase: string) => ({
  entry: { target: { label: "machine" } },
  connection: { phase },
  serverConfig: { providers: [] },
});

function Probe(props: {
  readonly active: boolean;
  readonly onRefresh?: (refresh: () => Promise<void>) => void;
}) {
  const refresh = useLimitsRefresh({
    active: props.active,
    selectedEnvironmentIds: null,
    onSettled: () => {},
  });
  props.onRefresh?.(refresh);
  return null;
}

const read = { limitsOnly: true, fresh: false, readUsage: true };
const manualRead = { limitsOnly: true, fresh: true, readUsage: true };
const republish = { limitsOnly: true, fresh: false };

it("reads once per opening and on refresh, and only republishes for environments that connect later", async () => {
  state.inputs = [];
  const registry = AtomRegistry.make();
  const a = EnvironmentId.make("web-limits-a");
  const b = EnvironmentId.make("web-limits-b");
  let refresh = async () => {};
  const ui = (active: boolean) => (
    <RegistryContext value={registry}>
      <Probe active={active} onRefresh={(next) => (refresh = next)} />
    </RegistryContext>
  );
  const sent = async (count: number) => {
    await vi.waitFor(() => expect(state.inputs.length).toBeGreaterThanOrEqual(count));
    return state.inputs.splice(0);
  };

  state.presentations = new Map([
    [a, environment("connected")],
    [b, environment("connecting")],
  ]);
  await using screen = await render(ui(true));
  expect(await sent(1)).toEqual([{ environmentId: a, input: read }]);

  state.presentations = new Map([
    [a, environment("connected")],
    [b, environment("connected")],
  ]);
  await screen.rerender(ui(true));
  expect(await sent(1)).toEqual([{ environmentId: b, input: republish }]);
  await screen.rerender(ui(true));

  await screen.rerender(ui(false));
  await screen.rerender(ui(true));
  expect(await sent(2)).toEqual([
    { environmentId: a, input: read },
    { environmentId: b, input: read },
  ]);

  await refresh();
  expect(state.inputs.splice(0)).toEqual([
    { environmentId: a, input: manualRead },
    { environmentId: b, input: manualRead },
  ]);
});

it("reads once the first environment connects after Limits opened", async () => {
  state.inputs = [];
  const registry = AtomRegistry.make();
  const late = EnvironmentId.make("web-limits-late");
  const ui = () => (
    <RegistryContext value={registry}>
      <Probe active />
    </RegistryContext>
  );

  state.presentations = new Map([[late, environment("connecting")]]);
  await using screen = await render(ui());
  expect(state.inputs).toEqual([]);
  state.presentations = new Map([[late, environment("connected")]]);
  await screen.rerender(ui());
  await vi.waitFor(() => expect(state.inputs).toEqual([{ environmentId: late, input: read }]));
});

it("only republishes an environment set that reconnects after every connection dropped", async () => {
  state.inputs = [];
  const registry = AtomRegistry.make();
  const solo = EnvironmentId.make("web-limits-solo");
  const opened = Date.parse("2026-09-03T12:00:00.000Z");
  using now = vi.spyOn(Date, "now").mockReturnValue(opened);
  const ui = () => (
    <RegistryContext value={registry}>
      <Probe active />
    </RegistryContext>
  );

  state.presentations = new Map([[solo, environment("connected")]]);
  await using screen = await render(ui());
  await vi.waitFor(() => expect(state.inputs).toHaveLength(1));
  state.presentations = new Map([[solo, environment("connecting")]]);
  await screen.rerender(ui());
  now.mockReturnValue(opened + 6 * 60_000);
  state.presentations = new Map([[solo, environment("connected")]]);
  await screen.rerender(ui());
  await vi.waitFor(() => expect(state.inputs).toHaveLength(2));
  expect(state.inputs).toEqual([
    { environmentId: solo, input: read },
    { environmentId: solo, input: republish },
  ]);
});
