export const PROC_NET_TCP_TABLES = ["/proc/net/tcp", "/proc/net/tcp6"] as const;

export interface TcpConnectionEnd {
  readonly address: string;
  readonly port: number;
}

const ESTABLISHED_STATE = "01";

const procAddresses = ({ address, port }: TcpConnectionEnd) => {
  const v4 = address
    .replace(/^::ffff:/i, "")
    .split(".")
    .map(Number)
    .reverse()
    .map((octet) => octet.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  const hexPort = port.toString(16).padStart(4, "0").toUpperCase();
  return [`${v4}:${hexPort}`, `0000000000000000FFFF0000${v4}:${hexPort}`];
};

export const procNetTcpConnectionOwner = ({
  tables,
  client,
  listener,
}: {
  readonly tables: ReadonlyArray<string>;
  readonly client: TcpConnectionEnd;
  readonly listener: TcpConnectionEnd;
}): number | undefined => {
  const clientEnds = procAddresses(client);
  const listenerEnds = procAddresses(listener);
  for (const line of tables.flatMap((table) => table.split("\n").slice(1))) {
    const [, local, remote, state, , , , uid] = line.trim().split(/\s+/);
    if (
      local !== undefined &&
      remote !== undefined &&
      state === ESTABLISHED_STATE &&
      uid !== undefined &&
      /^\d+$/.test(uid) &&
      clientEnds.includes(local.toUpperCase()) &&
      listenerEnds.includes(remote.toUpperCase())
    ) {
      return Number(uid);
    }
  }
  return undefined;
};
