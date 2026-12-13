import express, { type RequestHandler, type Response } from "express";
import { randomUUID, timingSafeEqual } from "node:crypto";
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
import { token } from "./config-store";

type Grant = {
  clientId: string;
  params: AuthorizationParams;
  expiresAt: number;
};
type Session = {
  clientId: string;
  access: string;
  refresh: string;
  expiresAt: number;
  refreshUntil: number;
};
const googleRedirect =
  /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/[a-zA-Z0-9._~-]+$/;
const now = () => Math.floor(Date.now() / 1000);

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
  private session?: Session;
  private resource: URL;
  constructor(readonly origin: string) {
    this.resource = new URL("/mcp", origin);
  }
  pair() {
    this.pairing = { code: token(), expiresAt: Date.now() + 300000 };
    return this.pairing;
  }
  revoke() {
    this.session = undefined;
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
        throw new InvalidClientMetadataError(
          "Invalid Google redirect URI",
        );
      // Gemini 批量提交正式、沙箱和测试地址；仅登记可接收授权码的正式地址。
      const redirects = info.redirect_uris.filter(
        (uri) => new URL(uri).hostname === "oauth-redirect.googleusercontent.com",
      );
      if (!redirects.length)
        throw new InvalidClientMetadataError(
          "Google production redirect URI required",
        );
      if (this.clients.size >= 100) {
        const oldest = [...this.clients.keys()].find(
          (k) => k !== this.session?.clientId,
        );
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
    res.set(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://oauth-redirect.googleusercontent.com",
    );
    res
      .type("html")
      .send(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Paseo 授权</title>' +
          "<style>body{color-scheme:light dark;background:Canvas;color:CanvasText;max-width:28rem;margin:10vh auto;padding:1.5rem;font:16px/1.6 system-ui}input,button{display:block;font:inherit;padding:.7rem;border-radius:6px;margin:1rem 0;width:100%;box-sizing:border-box}button{background:#116956;color:white;border:none;cursor:pointer}</style>" +
          "<main><strong>Paseo MCP Gateway</strong><h1>授权 Gemini 访问项目</h1><p>此连接可使用网关已授权的文件、Git 和 Agent 权限，包括以后新增的授权。仅在你本人刚从 Gemini 发起连接时继续。</p>" +
          '<form action="/approve" method="post"><input type="hidden" name="ticket" value="' +
          ticket +
          '"><label>Paseo 一次性配对码<input type="password" name="code" required autocomplete="off" maxlength="43"></label><button>同意并连接</button></form></main></html>',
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
    this.pending.delete(ticket);
    this.pairing = undefined;
    const callback = new URL(grant.params.redirectUri);
    callback.searchParams.set(
      "code",
      put(this.codes, { ...grant, expiresAt: now() + 60 }),
    );
    if (grant.params.state)
      callback.searchParams.set("state", grant.params.state);
    res.redirect(303, callback.href);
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
    return this.issue(client.client_id, now() + 30 * 86400);
  }
  private issue(clientId: string, refreshUntil: number) {
    const access = token(),
      refresh = token();
    this.session = {
      access,
      refresh,
      clientId,
      expiresAt: now() + 3600,
      refreshUntil,
    };
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: 3600,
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
    const s = this.session;
    if (
      !s ||
      s.clientId !== client.client_id ||
      s.refresh !== refresh ||
      s.refreshUntil <= now()
    )
      throw new InvalidGrantError("Invalid refresh token");
    return this.issue(s.clientId, s.refreshUntil);
  }
  async verifyAccessToken(access: string) {
    const s = this.session;
    if (!s || s.access !== access || s.expiresAt <= now())
      throw new InvalidTokenError("Invalid token");
    return {
      token: access,
      clientId: s.clientId,
      scopes: ["mcp"],
      resource: this.resource,
      expiresAt: s.expiresAt,
    };
  }
  async revokeToken(client: Client, request: OAuthTokenRevocationRequest) {
    const s = this.session;
    if (
      s &&
      client.client_id === s.clientId &&
      [s.refresh, s.access].includes(request.token)
    )
      this.revoke();
  }
  app(mcp: RequestHandler) {
    const app = express();
    app.set("trust proxy", 1);
    app.disable("x-powered-by");
    const issuerUrl = new URL(this.origin);
    app.use((req, res, next) => {
      res.set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      if (
        req.headers.host !== issuerUrl.host ||
        req.headers["x-forwarded-proto"] !== "https"
      ) {
        res.sendStatus(403);
        return;
      }
      if (
        req.headers.origin &&
        req.headers.origin !== this.origin &&
        req.headers.origin !== "https://gemini.google.com"
      ) {
        res.sendStatus(403);
        return;
      }
      next();
    });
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
      requireBearerAuth({
        verifier: this,
        expectedResource: this.resource,
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(
          this.resource,
        ),
      }),
      express.json({ limit: "5mb", inflate: false }),
      async (req, res, next) => {
        if (!req.auth || req.auth.token !== this.session?.access) {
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
