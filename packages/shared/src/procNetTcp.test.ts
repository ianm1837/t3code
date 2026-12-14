import { describe, expect, it } from "vite-plus/test";

import { procNetTcpConnectionOwner } from "./procNetTcp.ts";

const TCP_HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const TCP6_HEADER =
  "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const row = ({ local, remote, uid }: { local: string; remote: string; uid: number }) =>
  `   0: ${local} ${remote} 01 00000000:00000000 00:00000000 00000000  ${uid}        0 4242 1 0000000000000000 20 4 30 10 -1`;

const ipv6Loopback = "00000000000000000000000001000000";
const ipv4MappedLoopback = "0000000000000000FFFF00000100007F";

describe("procNetTcpConnectionOwner", () => {
  it.each<{
    readonly name: string;
    readonly table: string;
    readonly address: string;
    readonly owner: number | undefined;
  }>([
    {
      name: "an IPv4 connection in tcp",
      table: `${TCP_HEADER}\n${row({ local: "0100007F:C738", remote: "0100007F:0EBD", uid: 0 })}`,
      address: "127.0.0.1",
      owner: 0,
    },
    {
      name: "an IPv6 loopback connection in tcp6",
      table: `${TCP6_HEADER}\n${row({ local: `${ipv6Loopback}:C738`, remote: `${ipv6Loopback}:0EBD`, uid: 0 })}`,
      address: "::1",
      owner: 0,
    },
    {
      name: "an IPv4-mapped connection in tcp6",
      table: `${TCP6_HEADER}\n${row({ local: `${ipv4MappedLoopback}:C738`, remote: `${ipv4MappedLoopback}:0EBD`, uid: 1000 })}`,
      address: "::ffff:127.0.0.1",
      owner: 1000,
    },
    {
      name: "an IPv4 address against an IPv6 loopback row",
      table: `${TCP6_HEADER}\n${row({ local: `${ipv6Loopback}:C738`, remote: `${ipv6Loopback}:0EBD`, uid: 0 })}`,
      address: "127.0.0.1",
      owner: undefined,
    },
    {
      name: "another port",
      table: `${TCP6_HEADER}\n${row({ local: `${ipv6Loopback}:C739`, remote: `${ipv6Loopback}:0EBD`, uid: 0 })}`,
      address: "::1",
      owner: undefined,
    },
  ])("reads the owner of $name", ({ table, address, owner }) => {
    expect(
      procNetTcpConnectionOwner({
        tables: [table],
        client: { address, port: 0xc738 },
        listener: { address, port: 0x0ebd },
      }),
    ).toBe(owner);
  });
});
