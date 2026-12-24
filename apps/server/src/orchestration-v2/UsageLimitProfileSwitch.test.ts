import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";

import { pickProfileSwitchTarget, selectionWithUsageLeft } from "./UsageLimitProfileSwitch.ts";

const now = Date.parse("2026-12-08T12:00:00.000Z");
const model = "claude-opus-5-5";

const claude = ({
  id,
  overrides = {},
}: {
  id: string;
  overrides?: Partial<ServerProvider>;
}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: id,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", email: `${id}@example.com` },
  checkedAt: "2026-12-08T11:00:00.000Z",
  models: [{ slug: model, name: "Opus", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  continuation: { groupKey: "claude:home:/home/user/.claude" },
  ...overrides,
});

const window = (usedPercent: number): ServerProviderUsageWindow => ({
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent,
  resetsAt: "2026-12-08T15:00:00.000Z",
});

const fableWeekly: ServerProviderUsageWindow = {
  id: "seven_day_fable",
  kind: "weekly",
  label: "Weekly · Fable",
  usedPercent: 100,
  resetsAt: "2026-12-10T12:00:00.000Z",
};

const limits = (windows: ReadonlyArray<ServerProviderUsageWindow>) => ({
  checkedAt: "2026-12-08T11:00:00.000Z",
  windows: [...windows],
});

const used = (usedPercent: number) => limits([window(usedPercent)]);

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  autoResumeLimitedThreads: true,
  providerInstances: Object.fromEntries(
    ["work", "personal", "spare", "codex"].map((id) => [
      id,
      { driver: ProviderDriverKind.make(id === "codex" ? "codex" : "claudeAgent") },
    ]),
  ),
} as typeof DEFAULT_SERVER_SETTINGS;

const pick = ({
  providers,
  excluded = [],
}: {
  providers: ReadonlyArray<ServerProvider>;
  excluded?: ReadonlyArray<string>;
}) =>
  pickProfileSwitchTarget({
    limited: providers[0]!,
    model,
    providers,
    excluded: new Set([
      providers[0]!.instanceId,
      ...excluded.map((id) => ProviderInstanceId.make(id)),
    ]),
    settings,
    projectId: null,
    now,
  })?.instanceId ?? null;

describe("pickProfileSwitchTarget", () => {
  it("picks the profile with the most usage left", () => {
    expect(
      pick({
        providers: [
          claude({ id: "work", overrides: { usageLimits: used(100) } }),
          claude({ id: "personal", overrides: { usageLimits: used(70) } }),
          claude({ id: "spare", overrides: { usageLimits: used(20) } }),
        ],
      }),
    ).toBe("spare");
  });

  it("ranks a profile without a usage reading after every profile with one", () => {
    expect(
      pick({
        providers: [
          claude({ id: "work", overrides: { usageLimits: used(100) } }),
          claude({ id: "personal" }),
          claude({ id: "spare", overrides: { usageLimits: used(90) } }),
        ],
      }),
    ).toBe("spare");
  });

  it("ignores another model's weekly allowance when judging room", () => {
    expect(
      pick({
        providers: [
          claude({ id: "work", overrides: { usageLimits: used(100) } }),
          claude({
            id: "personal",
            overrides: { usageLimits: limits([window(10), fableWeekly]) },
          }),
          claude({ id: "spare", overrides: { usageLimits: used(50) } }),
        ],
      }),
    ).toBe("personal");
  });

  it("prefers a profile that resumes the same session over one with more room", () => {
    expect(
      pick({
        providers: [
          claude({ id: "work", overrides: { usageLimits: used(100) } }),
          claude({
            id: "personal",
            overrides: {
              usageLimits: used(0),
              continuation: { groupKey: "claude:home:/home/user/.claude-personal" },
            },
          }),
          claude({ id: "spare", overrides: { usageLimits: used(90) } }),
        ],
      }),
    ).toBe("spare");
  });

  it.each([
    ["is also out", { usageLimits: used(100) }],
    ["is signed out", { auth: { status: "unauthenticated" as const } }],
    ["has an unknown sign-in", { auth: { status: "unknown" as const } }],
    [
      "is the same account",
      { auth: { status: "authenticated" as const, email: "work@example.com" } },
    ],
    ["lacks the model", { models: [] }],
    [
      "is another driver",
      { driver: ProviderDriverKind.make("codex"), instanceId: ProviderInstanceId.make("codex") },
    ],
  ])("stays put when the only other profile %s", (_name, overrides) => {
    expect(
      pick({ providers: [claude({ id: "work" }), claude({ id: "personal", overrides })] }),
    ).toBeNull();
  });

  it("never returns to a profile this thread already ran out on, or its account", () => {
    const shared = { auth: { status: "authenticated" as const, email: "shared@example.com" } };
    expect(
      pick({
        providers: [
          claude({ id: "work" }),
          claude({ id: "personal", overrides: shared }),
          claude({ id: "spare", overrides: shared }),
        ],
        excluded: ["personal"],
      }),
    ).toBeNull();
  });
});

describe("selectionWithUsageLeft", () => {
  const selection = { instanceId: ProviderInstanceId.make("work"), model };

  it.each([
    ["the pinned profile is out", used(100), true, "personal"],
    ["only another model's allowance is out", limits([window(10), fableWeekly]), true, "work"],
    ["profile switching is off", used(100), false, "work"],
  ] as const)("starts on the right profile when %s", (_name, usageLimits, autoResume, expected) => {
    expect(
      selectionWithUsageLeft({
        selection,
        providers: [
          claude({ id: "work", overrides: { usageLimits } }),
          claude({ id: "personal", overrides: { usageLimits: used(10) } }),
        ],
        settings: { ...settings, autoResumeLimitedThreads: autoResume },
        projectId: null,
        now,
      }).instanceId,
    ).toBe(expected);
  });
});
