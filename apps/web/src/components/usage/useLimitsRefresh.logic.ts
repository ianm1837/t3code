export interface LimitsAutoRefreshState {
  readonly opened: boolean;
  readonly refreshedKey: string;
}

export function nextLimitsAutoRefresh({
  state,
  active,
  connectedKey,
}: {
  readonly state: LimitsAutoRefreshState;
  readonly active: boolean;
  readonly connectedKey: string;
}): { readonly state: LimitsAutoRefreshState; readonly read: boolean | undefined } {
  const opened = active && state.opened;
  const refreshedKey = connectedKey === "" ? "" : state.refreshedKey;
  if (!active || connectedKey === "") return { state: { opened, refreshedKey }, read: undefined };
  const opening = !opened;
  return {
    state: { opened: true, refreshedKey: connectedKey },
    read: opening || refreshedKey !== connectedKey ? opening : undefined,
  };
}
