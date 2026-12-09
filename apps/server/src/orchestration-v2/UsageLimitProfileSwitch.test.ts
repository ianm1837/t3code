import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type OrchestrationV2Run,
  type ServerProvider,
} from "@t3tools/contracts";

import { instancesOfTrailingFailures, pickProfileSwitchTarget } from "./UsageLimitProfileSwitch.ts";

const now = Date.parse("2026-12-08T12:00:00.000Z");
const model = "claude-opus-5-5";

const claude = (id: string, overrides: Partial<ServerProvider> = {}): ServerProvider => ({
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

const used = (usedPercent: number) => ({
  checkedAt: "2026-12-08T11:00:00.000Z",
  windows: [
    {
      id: "five_hour",
      kind: "session" as const,
      label: "Session",
      usedPercent,
      resetsAt: "2026-12-08T15:00:00.000Z",
    },
  ],
});

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: Object.fromEntries(
    ["work", "personal", "spare", "codex"].map((id) => [
      id,
      { driver: ProviderDriverKind.make(id === "codex" ? "codex" : "claudeAgent") },
    ]),
  ),
} as typeof DEFAULT_SERVER_SETTINGS;

const pick = (providers: ReadonlyArray<ServerProvider>, excluded: ReadonlyArray<string> = []) =>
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
      pick([
        claude("work", { usageLimits: used(100) }),
        claude("personal", { usageLimits: used(70) }),
        claude("spare", { usageLimits: used(20) }),
      ]),
    ).toBe("spare");
  });

  it("prefers a profile that resumes the same session over one with more room", () => {
    expect(
      pick([
        claude("work", { usageLimits: used(100) }),
        claude("personal", {
          usageLimits: used(0),
          continuation: { groupKey: "claude:home:/home/user/.claude-personal" },
        }),
        claude("spare", { usageLimits: used(90) }),
      ]),
    ).toBe("spare");
  });

  it.each([
    ["is also out", { usageLimits: used(100) }],
    ["is signed out", { auth: { status: "unauthenticated" as const } }],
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
    expect(pick([claude("work"), claude("personal", overrides)])).toBeNull();
  });

  it("never returns to a profile this thread already ran out on", () => {
    expect(pick([claude("work"), claude("personal")], ["personal"])).toBeNull();
  });
});

describe("instancesOfTrailingFailures", () => {
  it("collects the profiles of the failed runs since the last run that did not fail", () => {
    const run = (ordinal: number, instance: string, status: OrchestrationV2Run["status"]) =>
      ({
        id: RunId.make(`run:${ordinal}`),
        ordinal,
        status,
        startedAt: "2026-12-08T11:00:00.000Z",
        completedAt: null,
        providerInstanceId: ProviderInstanceId.make(instance),
      }) as unknown as OrchestrationV2Run;
    const runs = [
      run(1, "spare", "failed"),
      run(2, "spare", "completed"),
      run(3, "work", "failed"),
      run(4, "personal", "failed"),
      run(5, "spare", "queued"),
    ];
    expect([...instancesOfTrailingFailures(runs)].toSorted()).toEqual(["personal", "work"]);
  });
});
