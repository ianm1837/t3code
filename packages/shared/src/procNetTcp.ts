export const PROC_NET_TCP_TABLES = ["/proc/net/tcp", "/proc/net/tcp6"] as const;

export interface TcpConnectionEnd {
  readonly address: string;
  readonly port: number;
}

const ESTABLISHED_STATE = "01";
const IPV4_ADDRESS = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/u;

const canonicalAddress = (address: string): string | undefined => {
  if (IPV4_ADDRESS.test(address)) return address;
  if (!address.includes(":") || !URL.canParse(`http://[${address}]`)) return undefined;
  const hostname = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/u.exec(hostname);
  if (mapped === null) return hostname;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join(".");
};

const littleEndianWordBytes = (word: string) =>
  [6, 4, 2, 0].map((offset) => Number.parseInt(word.slice(offset, offset + 2), 16));

const decodeProcAddress = (hex: string): string | undefined => {
  if (/^[\da-f]{8}$/iu.test(hex)) return littleEndianWordBytes(hex).join(".");
  if (!/^[\da-f]{32}$/iu.test(hex)) return undefined;
  const bytes = (hex.match(/.{8}/gu) ?? []).flatMap(littleEndianWordBytes);
  const groups = Array.from({ length: 8 }, (_, index) =>
    ((bytes[index * 2]! << 8) | bytes[index * 2 + 1]!).toString(16),
  );
  return canonicalAddress(groups.join(":"));
};

const decodeProcEnd = (value: string): string | undefined => {
  const [hexAddress, hexPort] = value.split(":");
  if (hexAddress === undefined || hexPort === undefined || !/^[\da-f]{4}$/iu.test(hexPort)) {
    return undefined;
  }
  const address = decodeProcAddress(hexAddress);
  return address === undefined ? undefined : `${address}:${Number.parseInt(hexPort, 16)}`;
};

const endKey = ({ address, port }: TcpConnectionEnd) => {
  const canonical = canonicalAddress(address.toLowerCase());
  return canonical === undefined ? undefined : `${canonical}:${port}`;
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
  const clientEnd = endKey(client);
  const listenerEnd = endKey(listener);
  if (clientEnd === undefined || listenerEnd === undefined) return undefined;
  for (const line of tables.flatMap((table) => table.split("\n").slice(1))) {
    const [, local, remote, state, , , , uid] = line.trim().split(/\s+/);
    if (
      local !== undefined &&
      remote !== undefined &&
      state === ESTABLISHED_STATE &&
      uid !== undefined &&
      /^\d+$/.test(uid) &&
      decodeProcEnd(local) === clientEnd &&
      decodeProcEnd(remote) === listenerEnd
    ) {
      return Number(uid);
    }
  }
  return undefined;
};
