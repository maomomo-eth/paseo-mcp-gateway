import fs from "node:fs";
import { isIP } from "node:net";
import { join, dirname } from "node:path";
import { z } from "zod";
import {
  relaySchema,
  relayPasswords,
  type Config,
  type RelayPasswords,
  type RelaySettings,
} from "../shared/types";
import { Denied } from "./sandbox";

const legacyNode = z.object({
  addr: z.string(),
  connector: z.object({
    type: z.enum(["relay", "socks5"]),
    auth: z.object({ username: z.string(), password: z.string() }).optional(),
    metadata: z.object({ "mux.version": z.number().optional() }).optional(),
  }),
  dialer: z.object({
    type: z.enum(["tcp", "tls"]),
    tls: z
      .object({
        serverName: z.string().optional(),
        caFile: z.string().optional(),
        secure: z.boolean().optional(),
      })
      .optional(),
  }),
});
const legacy = z.object({
  services: z.array(z.object({ addr: z.string() })).length(1),
  chains: z
    .array(
      z.object({
        hops: z
          .array(z.object({ nodes: z.array(legacyNode).length(1) }))
          .min(1)
          .max(2),
      }),
    )
    .length(1),
});
function split(addr: string) {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(addr);
  if (!match) throw new Denied("原连接地址无效");
  return { host: match[1] ?? match[2], port: Number(match[3]) };
}

// 只在升级旧配置时读取一次，后续启动完全使用插件数据。
export function importRelay(dir: string, shared: boolean) {
  const file = join(dir, shared ? "local-files-mcp.json" : "gost.json");
  if (!shared && !fs.existsSync(file)) return;
  try {
    const actual = shared ? fs.realpathSync(file) : file;
    const stat = fs.lstatSync(actual);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 65536 ||
      (stat.mode & 0o777) !== 0o600 ||
      (fs.statSync(dirname(actual)).mode & 0o777) !== 0o700
    )
      throw new Error();
    const old = legacy.parse(JSON.parse(fs.readFileSync(actual, "utf8")));
    const nodes = old.chains[0].hops.map((h) => h.nodes[0]);
    const relay = nodes.at(-1)!;
    const socks = nodes.length === 2 ? nodes[0] : undefined;
    if (
      relay.connector.type !== "relay" ||
      (socks && socks.connector.type !== "socks5") ||
      relay.dialer.tls?.caFile ||
      relay.dialer.tls?.secure === false
    )
      throw new Error();
    const profile = (n: typeof relay) => ({
      ...split(n.addr),
      username: n.connector.auth?.username ?? "",
    });
    return {
      relay: relaySchema.parse({
        ...profile(relay),
        transport: relay.dialer.type,
        serverName: relay.dialer.tls?.serverName ?? "",
        mux: relay.connector.metadata?.["mux.version"] ?? 1,
        socks: socks ? { ...profile(socks), enabled: true } : undefined,
      }),
      passwords: relayPasswords.parse({
        relay: relay.connector.auth?.password,
        socks: socks?.connector.auth?.password,
      }),
      remote: split(old.services[0].addr).port,
    };
  } catch {
    throw new Denied("旧 GOST 配置无法安全导入，原文件未修改");
  }
}

export function updatePasswords(
  next: RelaySettings,
  prev: RelaySettings,
  old: RelayPasswords,
  input: RelayPasswords,
) {
  const supplied = relayPasswords.parse(input);
  const changed = (
    a: typeof next.socks | RelaySettings,
    b: typeof next.socks | RelaySettings,
  ) => a.host !== b.host || a.port !== b.port || a.username !== b.username;
  const proxyChanged =
    changed(next.socks, prev.socks) ||
    next.socks.enabled !== prev.socks.enabled;
  const targetChanged =
    changed(next, prev) ||
    next.transport !== prev.transport ||
    next.serverName !== prev.serverName ||
    (next.transport === "tcp" && next.socks.enabled && proxyChanged);
  const resolve = (
    key: keyof RelayPasswords,
    username: string,
    moved: boolean,
  ) => {
    if (!username) return undefined;
    if (moved && old[key] && !supplied[key])
      throw new Denied("连接地址或身份变更，请重新输入密码");
    const value = supplied[key] || old[key];
    if (
      Buffer.byteLength(username) > 255 ||
      Buffer.byteLength(value ?? "") > 255
    )
      throw new Denied("认证字段超过 255 字节");
    return value;
  };
  const passwords = {
    relay: resolve("relay", next.username, targetChanged),
    socks: resolve(
      "socks",
      next.socks.username,
      changed(next.socks, prev.socks),
    ),
  };
  next.hasPassword = !!passwords.relay;
  next.socks.hasPassword = !!passwords.socks;
  return passwords;
}

export function validateRelay({ server, relay }: Config) {
  for (const host of [relay.host, relay.socks.host, relay.serverName]) {
    if (host.includes(":") && isIP(host) !== 6)
      throw new Denied("请分开填写主机和端口");
  }
  if (
    server.gostRelay &&
    (!relay.host || (relay.socks.enabled && !relay.socks.host))
  )
    throw new Denied("缺少 GOST 或 SOCKS5 主机");
}

export function relayPayload(
  { server, relay: r }: Config,
  passwords: RelayPasswords,
) {
  const address = (host: string, port: number) =>
    (host.includes(":") ? "[" + host + "]" : host) + ":" + port;
  const auth = (username: string, password?: string) =>
    username ? { username, password: password ?? "" } : undefined;
  const proxy = r.socks;
  const hops = [];
  if (proxy.enabled)
    hops.push({
      nodes: [
        {
          addr: address(proxy.host, proxy.port),
          connector: {
            type: "socks5",
            auth: auth(proxy.username, passwords.socks),
          },
          dialer: { type: "tcp" },
        },
      ],
    });
  hops.push({
    nodes: [
      {
        addr: address(r.host, r.port),
        connector: {
          type: "relay",
          auth: auth(r.username, passwords.relay),
          metadata: { "mux.version": r.mux },
        },
        dialer: {
          type: r.transport,
          tls:
            r.transport === "tls"
              ? { secure: true, serverName: r.serverName }
              : undefined,
        },
      },
    ],
  });
  return JSON.stringify({
    services: [
      {
        addr: "127.0.0.1:" + server.gostRemotePort,
        handler: { type: "rtcp" },
        listener: { type: "rtcp", chain: "gateway" },
        forwarder: { nodes: [{ addr: "127.0.0.1:" + server.proxyPort }] },
      },
    ],
    chains: [{ name: "gateway", hops }],
  });
}
