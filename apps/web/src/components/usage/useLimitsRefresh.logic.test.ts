import { expect, it } from "vite-plus/test";

import { type LimitsAutoRefreshState, nextLimitsAutoRefresh } from "./useLimitsRefresh.logic";

const run = (steps: ReadonlyArray<{ readonly active: boolean; readonly connectedKey: string }>) => {
  let state: LimitsAutoRefreshState = { opened: false, refreshedKey: "" };
  return steps.map((step) => {
    const next = nextLimitsAutoRefresh({ state, ...step });
    state = next.state;
    return next.read;
  });
};

it("reads once per opening and only republishes when the connected set changes", () => {
  expect(
    run([
      { active: true, connectedKey: "a" },
      { active: true, connectedKey: "a,b" },
      { active: true, connectedKey: "a,b" },
      { active: false, connectedKey: "a,b" },
      { active: true, connectedKey: "a,b" },
    ]),
  ).toEqual([true, false, undefined, undefined, true]);
});

it("reads once the first environment connects after Limits opened", () => {
  expect(
    run([
      { active: true, connectedKey: "" },
      { active: true, connectedKey: "late" },
    ]),
  ).toEqual([undefined, true]);
});

it("only republishes a set that reconnects after every connection dropped", () => {
  expect(
    run([
      { active: true, connectedKey: "solo" },
      { active: true, connectedKey: "" },
      { active: true, connectedKey: "solo" },
    ]),
  ).toEqual([true, undefined, false]);
});
