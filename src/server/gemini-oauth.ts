import express, { type RequestHandler, type Response } from "express";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  OAuthClientInformationFull as Client,
  OAuthTokenRevocationRequest,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import {
  authMethodSchema,
  clientSecretSchema,
  token,
  type Store,
} from "./config-store";
import { favicon, iconPng } from "./gateway-icon";

export type AuthFailureReason =
  | "token_missing"
  | "token_expired"
  | "token_revoked"
  | "token_rotated"
  | "session_mismatch"
  | "token_invalid";

export type SessionChangeReason = "revoked" | "rotated";

export interface AuthDiagnostics {
  total401: number;
  byReason: Record<AuthFailureReason, number>;
  last?: { reason: AuthFailureReason; at: string };
}

type Grant = {
  clientId: string;
  params: AuthorizationParams;
  expiresAt: number;
};
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const sameHash = (a: string | undefined, b: string) =>
  !!a && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const googleRedirect =
  /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/[a-zA-Z0-9._~-]+$/;
const now = () => Math.floor(Date.now() / 1000);
const geminiOrigin = "https://gemini.google.com";

function put<T extends { expiresAt: number }>(map: Map<string, T>, value: T) {
  for (const [key, entry] of map) if (entry.expiresAt <= now()) map.delete(key);
  if (map.size >= 100) throw new TooManyRequestsError("Please retry later");
  const key = token();
  map.set(key, value);
  return key;
}

// 单用户网关：公开注册不代表授权，只有 Paseo 管理端签发的配对码能批准授权。
export class GeminiOAuth implements OAuthServerProvider {
  private clients = new Map<string, Client>();
  private pending = new Map<string, Grant>();
  private codes = new Map<string, Grant>();
  private pairing?: { code: string; expiresAt: number };
  private resource: URL;
  private readonly activeRes = new AsyncLocalStorage<Response>();
  // 仅保留脱敏后的失效令牌摘要与原因，绝不保存原始令牌、Cookie 或授权头。
  private invalidatedTokens = new Map<string, "token_revoked" | "token_rotated">();
  private authStats: AuthDiagnostics = {
    total401: 0,
    byReason: {
      token_missing: 0,
      token_expired: 0,
      token_revoked: 0,
      token_rotated: 0,
      session_mismatch: 0,
      token_invalid: 0,
    },
  };
  constructor(
    readonly origin: string,
    private readonly store: Store,
    private readonly onSessionChange?: (
      previousAccessHash: string | undefined,
      reason: SessionChangeReason,
      previousClientId?: string,
    ) => void,
    private readonly onAuthFailure?: (reason: AuthFailureReason) => void,
  ) {
    this.resource = new URL("/mcp", origin);
  }
  private rememberInvalidated(
    accessHash: string | undefined,
    reason: "token_revoked" | "token_rotated",
  ) {
    if (!accessHash) return;
    if (this.invalidatedTokens.size >= 32) {
      const oldest = this.invalidatedTokens.keys().next().value;
      if (oldest) this.invalidatedTokens.delete(oldest);
    }
    this.invalidatedTokens.set(accessHash, reason);
  }
  private recordAuthFailure(reason: AuthFailureReason) {
    this.authStats.total401 += 1;
    this.authStats.byReason[reason] += 1;
    this.authStats.last = { reason, at: new Date().toISOString() };
    this.onAuthFailure?.(reason);
  }
  diagnostics(): AuthDiagnostics {
    return {
      total401: this.authStats.total401,
      byReason: { ...this.authStats.byReason },
      ...(this.authStats.last ? { last: { ...this.authStats.last } } : {}),
    };
  }
  classifyAccessFailure(access?: string): AuthFailureReason {
    if (!access) return "token_missing";
    const hashed = digest(access);
    const s = this.store.getSession();
    if (!s) {
      return this.invalidatedTokens.get(hashed) ?? "session_mismatch";
    }
    if (!sameHash(s.accessHash, hashed)) {
      return this.invalidatedTokens.get(hashed) ?? "session_mismatch";
    }
    if (s.expiresAt <= now()) {
      return "token_expired";
    }
    return "token_invalid";
  }
  restoreClient() {
    const session = this.store.getSession();
    if (session) this.clients.set(session.client.client_id, session.client);
  }
  pair() {
    this.pairing = { code: token(), expiresAt: Date.now() + 300000 };
    return this.pairing;
  }
  revoke() {
    const prevSession = this.store.getSession();
    const prev = prevSession?.accessHash;
    const prevClientId = prevSession?.client.client_id;
    this.rememberInvalidated(prev, "token_revoked");
    this.store.saveSession();
    this.clearPending();
    if (prev) this.onSessionChange?.(prev, "revoked", prevClientId);
  }
  clearPending() {
    this.pairing = undefined;
    this.pending.clear();
    this.codes.clear();
  }
  clientsStore: OAuthRegisteredClientsStore = {
    getClient: (id) => this.clients.get(id),
    registerClient: (info) => {
      if (
        !info.redirect_uris.length ||
        info.redirect_uris.length > 8 ||
        !info.redirect_uris.every(
          (uri) => googleRedirect.test(uri) && new URL(uri).href === uri,
        )
      )
        throw new InvalidClientMetadataError("Invalid Google redirect URI");
      // Gemini 批量提交正式、沙箱和测试地址；仅登记可接收授权码的正式地址。
      const redirects = info.redirect_uris.filter(
        (uri) =>
          new URL(uri).hostname === "oauth-redirect.googleusercontent.com",
      );
      if (!redirects.length)
        throw new InvalidClientMetadataError(
          "Google production redirect URI required",
        );
      if (
        info.token_endpoint_auth_method !== undefined &&
        !authMethodSchema.safeParse(info.token_endpoint_auth_method).success
      )
        throw new InvalidClientMetadataError(
          "Unsupported token_endpoint_auth_method",
        );
      if (
        info.client_secret !== undefined &&
        !clientSecretSchema.safeParse(info.client_secret).success
      )
        throw new InvalidClientMetadataError("Invalid client_secret");
      const method = info.token_endpoint_auth_method;
      if (method === "client_secret_post" && !info.client_secret)
        throw new InvalidClientMetadataError("Client secret required");
      if (method === "none" && info.client_secret)
        throw new InvalidClientMetadataError(
          "Public client must not have client_secret",
        );
      if (this.clients.size >= 100) {
        const active = this.store.getSession()?.client.client_id;
        const oldest = [...this.clients.keys()].find((k) => k !== active);
        if (oldest) this.clients.delete(oldest);
      }
      const client = {
        ...info,
        redirect_uris: redirects,
        client_id: randomUUID(),
        client_id_issued_at: now(),
      };
      this.clients.set(client.client_id, client);
      return client;
    },
  };
  private check(resource?: URL, scopes?: string[]) {
    if (
      (resource && resource.href !== this.resource.href) ||
      scopes?.some((s) => s !== "mcp")
    )
      throw new InvalidGrantError("Invalid resource or scope");
  }
  async authorize(client: Client, params: AuthorizationParams, res: Response) {
    this.check(params.resource, params.scopes);
    if (
      !client.redirect_uris.includes(params.redirectUri) ||
      !/^[\w-]{43}$/.test(params.codeChallenge)
    )
      throw new InvalidGrantError("Invalid redirect or PKCE");
    const ticket = put(this.pending, {
      clientId: client.client_id,
      params,
      expiresAt: now() + 300,
    });
    // no-referrer 会让浏览器提交表单时发送 Origin: null。只传来源，不传授权查询参数。
    res.set("Referrer-Policy", "strict-origin");
    const nonce = token();
    res.set(
      "Content-Security-Policy",
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    res.type("html").send(
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Paseo 授权</title>' +
        "<style>body{color-scheme:light dark;background:Canvas;color:CanvasText;max-width:28rem;margin:10vh auto;padding:1.5rem;font:16px/1.6 system-ui}input,button{display:block;font:inherit;padding:.7rem;border-radius:6px;margin:1rem 0;width:100%;box-sizing:border-box}button{background:#116956;color:white;border:none;cursor:pointer}</style>" +
        "<main><strong>Paseo MCP Gateway</strong><h1>授权 Gemini 访问项目</h1><p>此连接可使用网关已授权的文件、Git 和 Agent 权限，包括以后新增的授权。仅在你本人刚从 Gemini 发起连接时继续。</p>" +
        '<form action="/approve" method="post"><input type="hidden" name="ticket" value="' +
        ticket +
        '"><label>Paseo 一次性配对码<input type="password" name="code" required autocomplete="off" maxlength="43"></label><button>同意并连接</button></form></main>' +
        `<script nonce="${nonce}">
            const button = document.querySelector("button");
            button.form.addEventListener("submit", (event) => {
              if (button.disabled) return event.preventDefault();
              button.disabled = true;
              button.textContent = "正在验证配对码...";
            });
          </script></html>`,
    );
  }
  private approve: RequestHandler = (req, res) => {
    const { ticket, code } = req.body ?? {};
    const grant = this.pending.get(ticket);
    const pair = this.pairing;
    if (
      req.headers.origin !== this.origin ||
      !grant ||
      grant.expiresAt <= now() ||
      !pair ||
      pair.expiresAt <= Date.now() ||
      typeof code !== "string" ||
      !/^[\w-]{43}$/.test(code) ||
      !timingSafeEqual(Buffer.from(code), Buffer.from(pair.code))
    ) {
      res.status(403).send("授权无效或已过期，请从 Gemini 重新连接。");
      return;
    }
    const authCode = put(this.codes, { ...grant, expiresAt: now() + 60 });
    this.pending.delete(ticket);
    this.pairing = undefined;
    const callback = new URL(grant.params.redirectUri);
    callback.searchParams.set("code", authCode);
    if (grant.params.state)
      callback.searchParams.set("state", grant.params.state);
    // 结束同源表单提交再导航，避免 Chromium 对 Google 后续跳转继续应用 form-action。
    const href = callback.href
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;");
    res.set(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    res.type("html").send(
      `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="refresh" content="0;url=${href}">
      <title>返回 Gemini</title>
      <main><p>配对成功，正在返回 Gemini...</p>
      <a href="${href}" rel="noreferrer">继续前往 Gemini</a></main></html>`,
    );
  };
  private grant(client: Client, code: string) {
    const grant = this.codes.get(code);
    if (
      !grant ||
      grant.clientId !== client.client_id ||
      grant.expiresAt <= now()
    )
      throw new InvalidGrantError("Invalid authorization code");
    return grant;
  }
  async challengeForAuthorizationCode(client: Client, code: string) {
    return this.grant(client, code).params.codeChallenge;
  }
  async exchangeAuthorizationCode(
    client: Client,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL,
  ) {
    const grant = this.grant(client, code);
    this.check(resource);
    if (grant.params.redirectUri !== redirectUri)
      throw new InvalidGrantError("Invalid redirect URI");
    this.codes.delete(code);
    return this.issue(client, now() + 30 * 86400, "revoked");
  }
  private issue(
    client: Client,
    refreshUntil: number,
    reason: SessionChangeReason = "rotated",
  ) {
    const t = now();
    const secretUntil =
      client.client_secret_expires_at && client.client_secret_expires_at > 0
        ? client.client_secret_expires_at
        : Infinity;
    const limit = Math.min(refreshUntil, secretUntil);
    if (limit <= t) throw new InvalidGrantError("Invalid refresh token");
    const access = token(),
      refresh = token();
    const expiresAt = Math.min(t + 3600, limit);
    const prevSession = this.store.getSession();
    const prev = prevSession?.accessHash;
    const prevClientId = prevSession?.client.client_id;
    this.rememberInvalidated(
      prev,
      reason === "revoked" ? "token_revoked" : "token_rotated",
    );
    this.store.saveSession({
      origin: this.origin,
      port: this.store.config.server.proxyPort,
      client: {
        client_id: client.client_id,
        client_secret: client.client_secret,
        client_secret_expires_at: client.client_secret_expires_at,
        token_endpoint_auth_method: client.token_endpoint_auth_method
          ? authMethodSchema.parse(client.token_endpoint_auth_method)
          : undefined,
        redirect_uris: client.redirect_uris,
      },
      accessHash: digest(access),
      refreshHash: digest(refresh),
      expiresAt,
      refreshUntil,
    });
    if (prev) this.onSessionChange?.(prev, reason, prevClientId);
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: expiresAt - t,
      scope: "mcp",
    };
  }
  async exchangeRefreshToken(
    client: Client,
    refresh: string,
    scopes?: string[],
    resource?: URL,
  ) {
    this.check(resource, scopes);
    const s = this.store.getSession();
    if (
      !s ||
      s.client.client_id !== client.client_id ||
      !sameHash(s.refreshHash, digest(refresh)) ||
      s.refreshUntil <= now()
    )
      throw new InvalidGrantError("Invalid refresh token");
    return this.issue(client, s.refreshUntil, "rotated");
  }
  async verifyAccessToken(access: string) {
    const s = this.store.getSession();
    if (!s || !sameHash(s.accessHash, digest(access)) || s.expiresAt <= now()) {
      const reason = this.classifyAccessFailure(access);
      this.recordAuthFailure(reason);
      const res = this.activeRes.getStore();
      if (res && !res.headersSent) {
        res.set("X-Gateway-Auth-Reason", reason);
      }
      throw new InvalidTokenError(`Invalid token (${reason})`);
    }
    return {
      token: access,
      clientId: s.client.client_id,
      scopes: ["mcp"],
      resource: this.resource,
      expiresAt: s.expiresAt,
    };
  }
  async revokeToken(client: Client, request: OAuthTokenRevocationRequest) {
    const s = this.store.getSession();
    const hashed = digest(request.token);
    if (
      s &&
      client.client_id === s.client.client_id &&
      (sameHash(s.refreshHash, hashed) || sameHash(s.accessHash, hashed))
    )
      this.revoke();
  }
  app(mcp: RequestHandler) {
    const app = express();
    app.set("trust proxy", 1);
    app.disable("x-powered-by");
    const issuerUrl = new URL(this.origin);
    // 仅记录校验项，每类只提示一次，避免把外部输入或凭据写入插件日志。
    const reported = new Set<string>();
    app.use((req, res, next) => {
      res.set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      const invalid = [];
      if (req.headers.host !== issuerUrl.host) invalid.push("Host");
      if (req.headers["x-forwarded-proto"] !== "https")
        invalid.push("X-Forwarded-Proto");
      if (
        req.headers.origin &&
        req.headers.origin !== this.origin &&
        req.headers.origin !== geminiOrigin
      )
        invalid.push("Origin");
      if (invalid.length) {
        const reason = invalid.join(", ");
        if (req.path === "/register" && !reported.has(reason)) {
          reported.add(reason);
          console.warn("OAuth 注册请求被拒绝，检查反代请求头：" + reason);
        }
        res.sendStatus(403);
        return;
      }
      next();
    });
    // 仅允许 Gemini 网页跨域读取公开图标，不携带凭据。
    for (const [path, type, data] of [
      ["/icon.png", "image/png", iconPng],
      ["/favicon.ico", "image/x-icon", favicon],
    ] as const) {
      app.options(path, (_req, res) => {
        res.set({
          "Access-Control-Allow-Origin": geminiOrigin,
          "Access-Control-Allow-Methods": "GET, HEAD",
          "Access-Control-Allow-Headers": "Content-Type",
        }).sendStatus(204);
      });
      app.get(path, (_req, res) => {
        res.set("Access-Control-Allow-Origin", geminiOrigin).type(type).send(data);
      });
    }
    app.post(
      "/approve",
      express.urlencoded({ extended: false, limit: "2kb" }),
      this.approve,
    );
    app.use(
      mcpAuthRouter({
        provider: this,
        issuerUrl,
        resourceServerUrl: this.resource,
        resourceName: "Paseo MCP Gateway",
        scopesSupported: ["mcp"],
      }),
    );
    app.all(
      "/mcp",
      (req, res, next) => {
        const authHeader = req.headers.authorization;
        if (
          typeof authHeader !== "string" ||
          !/^Bearer\s+\S+$/i.test(authHeader.trim())
        ) {
          this.recordAuthFailure("token_missing");
          res.set("X-Gateway-Auth-Reason", "token_missing");
        }
        this.activeRes.run(res, () => next());
      },
      requireBearerAuth({
        verifier: this,
        expectedResource: this.resource,
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(
          this.resource,
        ),
      }),
      express.json({ limit: "5mb", inflate: false }),
      async (req, res, next) => {
        const current = this.store.getSession();
        if (
          !req.auth ||
          !current ||
          !sameHash(current.accessHash, digest(req.auth.token)) ||
          current.expiresAt <= now()
        ) {
          const reason = this.classifyAccessFailure(req.auth?.token);
          this.recordAuthFailure(reason);
          res.set("X-Gateway-Auth-Reason", reason);
          res.sendStatus(401);
          return;
        }
        await mcp(req, res, next);
      },
    );
    app.use((_req, res) => {
      res.sendStatus(404);
    });
    const fail: express.ErrorRequestHandler = (_err, _req, res, _next) => {
      if (!res.headersSent) res.sendStatus(400);
      else res.end();
    };
    app.use(fail);
    return app;
  }
}
