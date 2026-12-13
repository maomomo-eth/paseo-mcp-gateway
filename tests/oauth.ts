import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import type { Gateway } from "../src/server/mcp-server";

export const host = "mcp.example.com",
  origin = "https://" + host,
  resource = origin + "/mcp";
export function oauthClient(port: number, gateway: Gateway) {
  function send(
    url: string,
    data?: URLSearchParams | object,
    headers: Record<string, string> = {},
  ) {
    return new Promise<{
      status: number;
      body: string;
      location?: string;
      challenge?: string;
      referrerPolicy?: string | string[];
    }>((resolve, reject) => {
      const form = data instanceof URLSearchParams;
      const req = request(
        {
          host: "127.0.0.1",
          agent: false,
          path: url,
          port,
          method: data ? "POST" : "GET",
          headers: {
            Host: host,
            "X-Forwarded-Proto": "https",
            "Content-Type": form
              ? "application/x-www-form-urlencoded"
              : "application/json",
            ...headers,
          },
        },
        (res) => {
          let body = "";
          res
            .setEncoding("utf8")
            .on("data", (chunk) => (body += chunk))
            .on("end", () =>
              resolve({
                status: res.statusCode!,
                body,
                location: res.headers.location,
                challenge: res.headers["www-authenticate"],
                referrerPolicy: res.headers["referrer-policy"],
              }),
            );
        },
      );
      req.on("error", reject);
      req.end(form ? data.toString() : JSON.stringify(data));
    });
  }

  async function authorize() {
    const redirect_uri =
      "https://oauth-redirect.googleusercontent.com/r/example-app";
    const register = (uri: string) =>
      send("/register", {
        redirect_uris: [uri],
        token_endpoint_auth_method: "client_secret_post",
        grant_types: ["authorization_code", "refresh_token"],
      });
    assert.equal((await register("https://example.org/r/app")).status, 400);
    const registration = await register(redirect_uri);
    assert.equal(registration.status, 201);
    const { client_id, client_secret } = JSON.parse(registration.body);
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      client_id,
      redirect_uri,
      resource,
      state: 'example-state&next="test"',
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const auth = await send("/authorize?" + query);
    assert.equal(auth.status, 200);
    assert.equal(auth.referrerPolicy, "strict-origin");
    const ticket = auth.body.match(/name="ticket" value="([^"]+)"/)?.[1];
    assert.ok(ticket);
    const approve = (code: string, source = origin) =>
      send("/approve", new URLSearchParams({ ticket, code }), {
        Origin: source,
      });
    assert.equal((await approve("invalid")).status, 403);
    const pair = gateway.pair();
    for (const source of [
      "null",
      "https://example.org",
      "https://gemini.google.com",
    ]) {
      const denied = await approve(pair.code, source);
      assert.equal(denied.status, 403);
      assert.equal(denied.location, undefined);
    }
    const approved = await approve(pair.code);
    assert.equal(approved.status, 200);
    assert.equal(approved.location, undefined);
    assert.equal(approved.referrerPolicy, "no-referrer");
    assert.equal((await approve(pair.code)).status, 403);
    const href = approved.body.match(/http-equiv="refresh" content="0;url=([^"]+)"/)?.[1];
    assert.ok(href);
    assert.ok(approved.body.includes(`<a href="${href}" rel="noreferrer">`));
    const cb = new URL(href.replaceAll("&amp;", "&"));
    assert.equal(cb.origin + cb.pathname, redirect_uri);
    assert.equal(cb.searchParams.get("state"), query.get("state"));
    const code = cb.searchParams.get("code")!;
    const exchange = (code_verifier: string) =>
      send(
        "/token",
        new URLSearchParams({
          client_id,
          client_secret,
          redirect_uri,
          resource,
          code_verifier,
          code,
          grant_type: "authorization_code",
        }),
      );
    assert.equal((await exchange("incorrect")).status, 400);
    const response = await exchange(verifier);
    assert.equal(response.status, 200);
    assert.equal((await exchange(verifier)).status, 400);
    const { access_token, refresh_token } = JSON.parse(response.body);

    return { access_token, refresh_token, client_id, client_secret };
  }
  return { send, authorize };
}
