export interface LimitsActivation {
  readonly active: boolean;
  readonly count: number;
  readonly key: string;
}

export function nextLimitsActivation({
  activation,
  active,
  connectedIds,
  hookId,
}: {
  readonly activation: LimitsActivation;
  readonly active: boolean;
  readonly connectedIds: readonly string[];
  readonly hookId: string;
}): LimitsActivation {
  const connected = connectedIds.length > 0;
  if (activation.active === active && !(active && activation.key === "" && connected)) {
    return activation;
  }
  const count = activation.count + (active && !activation.active ? 1 : 0);
  return {
    active,
    count,
    key: active && connected ? JSON.stringify([count, hookId, connectedIds]) : "",
  };
}
