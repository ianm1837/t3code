import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled partial readings", () => {
  function claude(
    instanceId: string,
    windows: NonNullable<ServerProvider["usageLimits"]>["windows"],
    readAt = checkedAt,
  ): ServerProvider {
    return {
      ...managedChatGpt(instanceId, instanceId),
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: { checkedAt: readAt, windows },
    };
  }
  const weekly = (id: string, usedPercent: number) => ({
    id,
    label: id,
    kind: "weekly" as const,
    usedPercent,
    resetsAt: "2026-11-01T16:00:00.000Z",
  });
  const desk = (providers: ServerProvider[]) =>
    new Map([
      [
        EnvironmentId.make("desk"),
        { entry: { target: { label: "Desk" } }, serverConfig: { providers } },
      ],
    ]);

  it("marks accounts without a reading and says how many accounts the headline covers", async () => {
    const presentations = desk([
      claude("Work", [weekly("seven_day", 10), weekly("seven_day_fable", 0)]),
      claude("Personal", [weekly("seven_day", 20), weekly("seven_day_fable", 0)]),
      claude("Spare", [weekly("seven_day", 30)]),
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText(/No reading/)).toBeVisible();
    await expect.element(screen.getByText("Across 2 of 3 accounts")).toBeVisible();
  });

  it("shows how old a reading is and flags one older than a day", async () => {
    const presentations = desk([
      claude("Work", [weekly("seven_day", 10)], "2026-10-21T16:00:00.000Z"),
      claude("Personal", [weekly("seven_day", 20)]),
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByRole("button", { name: /^Personal: 80% left, [^,]+$/ }))
      .toBeInTheDocument();
    await screen.getByRole("button", { name: /^Work: 90% left, .*, read 4d 0h ago$/ }).click();
    await expect.element(screen.getByText("As of")).toBeVisible();
    await expect.element(screen.getByText("4d 0h ago")).toBeVisible();
  });
});
