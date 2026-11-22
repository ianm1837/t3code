import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import type { RelayDeviceRegistrationRequest } from "@t3tools/contracts/relay";

import type { Preferences } from "../../persistence/mobile-preferences";
import { supportsAgentAwarenessPush } from "./capabilities";

export function resolveApsEnvironment(extra: unknown): "sandbox" | "production" {
  if (typeof extra !== "object" || extra === null) {
    return "production";
  }
  const apsEnvironment = "apsEnvironment" in extra ? extra.apsEnvironment : undefined;
  if (apsEnvironment === "sandbox" || apsEnvironment === "production") {
    return apsEnvironment;
  }
  return "appVariant" in extra && extra.appVariant === "development" ? "sandbox" : "production";
}

export function makeRelayDeviceRegistrationRequest(
  input: {
    readonly deviceId: string;
    readonly label: string;
    readonly appVersion?: string;
    readonly bundleId?: string;
    readonly apsEnvironment?: "sandbox" | "production";
    readonly pushToken?: string;
    readonly pushToStartToken?: string;
    readonly notificationsEnabled: boolean;
    readonly preferences: Preferences;
    readonly liveActivityEnvironmentId?: EnvironmentId | null;
  } & (
    | { readonly platform?: "ios"; readonly iosMajorVersion: number }
    | {
        readonly platform: "android";
        readonly androidApiLevel: number;
        readonly notificationPermissionGranted: boolean;
      }
  ),
): RelayDeviceRegistrationRequest {
  const pushAvailable = supportsAgentAwarenessPush();
  const liveActivitiesEnabled =
    pushAvailable &&
    input.preferences.liveActivitiesEnabled !== false &&
    (input.platform !== "android" ||
      (input.notificationPermissionGranted && Boolean(input.pushToken)));
  return {
    deviceId: input.deviceId,
    label: input.label,
    platform: input.platform ?? "ios",
    ...(input.platform === "android"
      ? { androidApiLevel: input.androidApiLevel }
      : { iosMajorVersion: input.iosMajorVersion }),
    appVersion: input.appVersion,
    ...(input.bundleId ? { bundleId: input.bundleId } : {}),
    ...(input.apsEnvironment ? { apsEnvironment: input.apsEnvironment } : {}),
    ...(input.pushToken ? { pushToken: input.pushToken } : {}),
    ...(input.pushToStartToken ? { pushToStartToken: input.pushToStartToken } : {}),
    preferences: {
      liveActivitiesEnabled,
      ...(input.platform !== "android" && input.liveActivityEnvironmentId
        ? { liveActivityEnvironmentId: input.liveActivityEnvironmentId }
        : {}),
      notificationsEnabled: pushAvailable && input.notificationsEnabled,
      ...resolveThreadAlertKinds(input.preferences.notificationsOnlyWhenNeeded === true),
    },
  };
}
