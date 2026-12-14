import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  configSchema,
  relayPasswords,
  type RelayPasswords,
  type Config,
} from "../shared/types";
import {
  importRelay,
  relayPayload,
  updatePasswords,
  validateRelay,
} from "./relay-profile";
import {
  cloudflaredPayload,
  updateCloudflaredSecrets,
  validateCloudflared,
} from "./cloudflared-profile";
import { Denied, inside, matches, validateManagedRoot } from "./sandbox";
import type { Socks5ProxyConfig } from "./socks5-bridge";

// 与公开配置分开校验。只保存已配对的客户端，不保留注册请求、配对码或授权码。
export const authMethodSchema = z.enum(["none", "client_secret_post"]);
export const clientSecretSchema = z.string().min(1).max(256);
const sessionSchema = z.strictObject({
  origin: z.string(),
  port: z.int(),
  client: z
    .strictObject({
      client_id: z.uuid(),
      client_secret: clientSecretSchema.optional(),
      client_secret_expires_at: z.int().optional(),
      token_endpoint_auth_method: authMethodSchema.optional(),
      redirect_uris: z
        .array(
          z
            .string()
            .regex(
              /^https:\/\/oauth-redirect\.googleusercontent\.com\/[ra]\/[a-zA-Z0-9._~-]+$/,
            ),
        )
        .min(1)
        .max(8),
    })
    .superRefine((c, ctx) => {
      const method = c.token_endpoint_auth_method;
      if (method === "client_secret_post" && !c.client_secret) {
        ctx.addIssue({
          code: "custom",
          path: ["client_secret"],
          message: "需要客户端密钥",
        });
      }
      if (method === "none" && c.client_secret) {
        ctx.addIssue({
          code: "custom",
          path: ["client_secret"],
          message: "公开客户端不应包含密钥",
        });
      }
    }),
  accessHash: z.hash("sha256"),
  refreshHash: z.hash("sha256"),
  expiresAt: z.int(),
  refreshUntil: z.int(),
});
export type OAuthSession = z.infer<typeof sessionSchema>;

function activeSession(session: OAuthSession | undefined, { server }: Config) {
  const now = Math.floor(Date.now() / 1000);
  return session &&
    server.enabled &&
    session.origin === server.publicOrigin &&
    session.port === server.proxyPort &&
    session.refreshUntil > now &&
    (!session.client.client_secret_expires_at ||
      session.client.client_secret_expires_at > now)
    ? session
    : undefined;
}

export const token = () => randomBytes(32).toString("base64url");
export function atomic(file: string, data: unknown) {
  const temp = file + "." + token();
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  fs.renameSync(temp, file);
}
export class Store {
  readonly dir: string;
  private file: string;
  private passwords: RelayPasswords = {};
  private session?: OAuthSession;
  config: Config;
  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dir = fs.realpathSync(dir);
    this.file = path.join(this.dir, "config.json");
    const saved = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, "utf8").replace(/^\uFEFF/, ""))
      : { server: {} };
    // 旧版的本地监听和静态密钥不再进入配置或 RPC。
    delete saved.server.host;
    delete saved.server.port;
    delete saved.server.authToken;
    const { clearCloudflaredToken: _, ...loadedSecrets } =
      relayPasswords.parse(saved.relaySecrets ?? {});
    this.passwords = loadedSecrets;
    delete saved.relaySecrets;
    const restored = sessionSchema.safeParse(saved.oauthSession);
    if (restored.success) this.session = restored.data;
    delete saved.oauthSession;
    if (!saved.relay && saved.server.gostSource) {
      const shared = saved.server.gostSource === "local-files-mcp";
      const imported = importRelay(this.dir, shared);
      if (imported) {
        saved.relay = imported.relay;
        this.passwords = imported.passwords;
        if (!shared) saved.server.gostRemotePort = imported.remote;
      }
    }
    delete saved.server.gostSource;
    // 启动时保留已固定的真实根路径；不能因目录被替换为链接而自动改授权。
    this.config = this.validate(saved, false);
    this.save(this.config, {}, false);
  }
  validate(input: unknown, resolve = true) {
    const cfg = configSchema.parse(input);
    validateRelay(cfg);
    validateCloudflared(cfg);
    matches(cfg.globalRules.denyGlobs);
    if (cfg.server.proxyPort === 6768) throw new Denied("该端口已停用");
    const roots: string[] = [],
      ids = new Set<string>();
    for (const p of cfg.projects) {
      if (!path.isAbsolute(p.rootPath)) throw new Denied("项目需要绝对路径");
      const root = resolve
        ? fs.realpathSync(p.rootPath)
        : path.resolve(p.rootPath);
      if (
        (resolve &&
          (!fs.statSync(root).isDirectory() ||
            root !== path.resolve(p.rootPath))) ||
        path.parse(root).root === root ||
        inside(this.dir, root) ||
        inside(root, this.dir)
      )
        throw new Denied("目录无效或与网关数据目录重叠");
      if (
        ids.has(p.id) ||
        roots.some((r) => inside(root, r) || inside(r, root))
      )
        throw new Denied("项目 ID 重复或目录重叠");
      matches(p.denyGlobs);
      ids.add(p.id);
      roots.push(root);
      p.rootPath = root;
    }
    if (resolve && cfg.worktreeRoot) validateManagedRoot(cfg, this.dir);
    return cfg;
  }
  relayPayload() {
    return relayPayload(this.config, this.passwords);
  }
  cloudflaredPayload() {
    return cloudflaredPayload(this.config, this.passwords);
  }
  cloudflaredSocksProxy(): Socks5ProxyConfig | undefined {
    const socks = this.config.cloudflared.socks;
    if (!socks.enabled || !socks.host) return undefined;
    return {
      host: socks.host,
      port: socks.port,
      username: socks.username || undefined,
      password: socks.username
        ? (this.passwords.cloudflaredSocks ?? "")
        : undefined,
    };
  }
  save(next: Config, input: RelayPasswords = {}, strict = true) {
    const relaySecrets = updatePasswords(
      next.relay,
      this.config.relay,
      this.passwords,
      input,
    );
    const cfSecrets = updateCloudflaredSecrets(
      next.cloudflared,
      this.config.cloudflared,
      next.server.cloudflared,
      this.passwords,
      input,
      strict,
    );
    const passwords: RelayPasswords = {};
    if (relaySecrets.relay !== undefined) passwords.relay = relaySecrets.relay;
    if (relaySecrets.socks !== undefined) passwords.socks = relaySecrets.socks;
    if (cfSecrets.cloudflaredToken !== undefined)
      passwords.cloudflaredToken = cfSecrets.cloudflaredToken;
    if (cfSecrets.cloudflaredSocks !== undefined)
      passwords.cloudflaredSocks = cfSecrets.cloudflaredSocks;
    // 切换入口、停用或撤销时，与配置一起原子更新，防止重启后恢复旧授权。
    this.write(next, passwords, activeSession(this.session, next));
  }
  getSession() {
    return activeSession(this.session, this.config);
  }
  saveSession(session?: OAuthSession) {
    if (session && !activeSession(sessionSchema.parse(session), this.config))
      throw new Denied("授权已过期或入口已变化");
    this.write(this.config, this.passwords, session);
  }
  private write(
    next: Config,
    passwords: RelayPasswords,
    session?: OAuthSession,
  ) {
    atomic(this.file, {
      ...next,
      relaySecrets: passwords,
      oauthSession: session,
    });
    this.session = session;
    this.passwords = passwords;
    this.config = next;
  }
}
