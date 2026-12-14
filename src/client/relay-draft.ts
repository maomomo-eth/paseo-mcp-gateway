import type {
  CloudflaredSettings,
  RelayPasswords,
  RelaySettings,
} from "../shared/types";

// 修改连接目标或认证身份时清除对应未保存密码草稿，防止把旧目标密码提交到新目标。
export function clearStaleRelayPasswords(
  prev: RelaySettings,
  next: RelaySettings,
  passwords: RelayPasswords,
): { clearRelay: boolean; clearSocks: boolean } {
  const socksChanged =
    prev.socks.enabled !== next.socks.enabled ||
    prev.socks.host !== next.socks.host ||
    prev.socks.port !== next.socks.port ||
    prev.socks.username !== next.socks.username;
  const relayChanged =
    prev.host !== next.host ||
    prev.port !== next.port ||
    prev.username !== next.username ||
    prev.transport !== next.transport ||
    prev.serverName !== next.serverName ||
    (next.transport === "tcp" && socksChanged);
  const clearRelay = relayChanged && passwords.relay !== undefined;
  const clearSocks = socksChanged && passwords.socks !== undefined;
  if (clearRelay) delete passwords.relay;
  if (clearSocks) delete passwords.socks;
  return { clearRelay, clearSocks };
}

export function clearStaleCloudflaredSecrets(
  prev: CloudflaredSettings,
  next: CloudflaredSettings,
  passwords: RelayPasswords,
): { clearSocks: boolean } {
  const socksChanged =
    prev.socks.enabled !== next.socks.enabled ||
    prev.socks.host !== next.socks.host ||
    prev.socks.port !== next.socks.port ||
    prev.socks.username !== next.socks.username;
  const clearSocks = socksChanged && passwords.cloudflaredSocks !== undefined;
  if (clearSocks) delete passwords.cloudflaredSocks;
  return { clearSocks };
}
