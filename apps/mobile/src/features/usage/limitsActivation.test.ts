import { expect, it } from "vite-plus/test";

import { type LimitsActivation, nextLimitsActivation } from "./limitsActivation";

it("starts one read per opening, once something is connected, and keeps it while more connect", () => {
  let activation: LimitsActivation = { active: false, count: 0, key: "" };
  const step = (active: boolean, connectedIds: readonly string[]) => {
    activation = nextLimitsActivation({ activation, active, connectedIds, hookId: "hook" });
    return activation.key;
  };

  expect(step(true, [])).toBe("");
  const firstRead = step(true, ["a", "b"]);
  expect(firstRead).toBe(JSON.stringify([1, "hook", ["a", "b"]]));
  expect(step(true, ["a", "b", "c"])).toBe(firstRead);
  expect(step(false, ["a", "b", "c"])).toBe("");
  expect(step(true, ["a", "b", "c"])).toBe(JSON.stringify([2, "hook", ["a", "b", "c"]]));
  expect(step(true, ["a", "b", "c", "d"])).toBe(JSON.stringify([2, "hook", ["a", "b", "c"]]));
});
