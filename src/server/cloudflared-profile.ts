import { isIP } from "node:net";
import {
  relayPasswords,
  type CloudflaredSettings,
  type Config,
  type RelayPasswords,
} from "../shared/types";
import { Denied } from "./sandbox";
import type { Socks5ProxyConfig } from "./socks5-bridge";

export type CloudflaredPayload = {
  token: string;
  protocol: CloudflaredSettings["protocol"];
  edgeIpVersion: CloudflaredSettings["edgeIpVersion"];
  socks?: Socks5ProxyConfig;
};

const tokenFormat = /^[A-Za-z0-9+/_=-]{16,4096}$/;

export function validateCloudflared({ server, cloudflared }: Config) {
  const host = cloudflared.socks.host;
  if (host.includes(":") && isIP(host) !== 6) {
    throw new Denied("请分开填写主机和端口");
  }
  if (server.cloudflared && cloudflared.socks.enabled && !host) {
    throw new Denied("缺少 SOCKS5 主机");
  }
}

export function updateCloudflaredSecrets(
  next: CloudflaredSettings,
  prev: CloudflaredSettings,
  enabled: boolean,
  old: RelayPasswords,
  input: RelayPasswords,
  strict = true,
): Pick<RelayPasswords, "cloudflaredToken" | "cloudflaredSocks"> {
  const supplied = relayPasswords.parse(input);
  const rawToken = supplied.cloudflaredToken?.trim();
  if (rawToken && !tokenFormat.test(rawToken)) {
    throw new Denied("Cloudflared Token 格式无效，请只填写纯 Token 字符串");
  }
  const token = supplied.clearCloudflaredToken
    ? rawToken || undefined
    : rawToken || old.cloudflaredToken;
  if (strict && enabled && !token) {
    throw new Denied("启用 Cloudflared 时需要填写 Tunnel Token");
  }

  const socksMoved =
    next.socks.host !== prev.socks.host ||
    next.socks.port !== prev.socks.port ||
    next.socks.username !== prev.socks.username;
  let socksPassword: string | undefined;
  if (next.socks.username) {
    if (socksMoved && old.cloudflaredSocks && !supplied.cloudflaredSocks) {
      throw new Denied("SOCKS5 连接地址或身份变更，请重新输入代理密码");
    }
    socksPassword = supplied.cloudflaredSocks || old.cloudflaredSocks;
    if (
      Buffer.byteLength(next.socks.username) > 255 ||
      Buffer.byteLength(socksPassword ?? "") > 255
    ) {
      throw new Denied("认证字段超过 255 字节");
    }
  }

  next.hasToken = !!token;
  next.socks.hasPassword = !!socksPassword;
  return {
    cloudflaredToken: token,
    cloudflaredSocks: socksPassword,
  };
}

export function cloudflaredPayload(
  { server, cloudflared: c }: Config,
  passwords: RelayPasswords,
): CloudflaredPayload | undefined {
  if (!server.cloudflared || !passwords.cloudflaredToken) return undefined;
  return {
    token: passwords.cloudflaredToken,
    protocol: c.protocol,
    edgeIpVersion: c.edgeIpVersion,
    socks: c.socks.enabled
      ? {
          host: c.socks.host,
          port: c.socks.port,
          username: c.socks.username || undefined,
          password: c.socks.username
            ? (passwords.cloudflaredSocks ?? "")
            : undefined,
        }
      : undefined,
  };
}
