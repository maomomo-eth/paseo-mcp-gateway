import { test } from "node:test";
import assert from "node:assert/strict";
import { oauthClient, origin, resource } from "./oauth";
import { createServer } from "node:net";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Gateway } from "../src/server/mcp-server";
import { Store } from "../src/server/config-store";
import { MockAdapter } from "../src/server/paseo-bridge";
import { serializeBackup } from "../src/client/backup";

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address !== "string");
  probe.close();
  await once(probe, "close");
  return address.port;
}
test("Gemini 网页版 OAuth 与反代隔离", async (t) => {
  const root = fs.mkdtempSync(path.resolve(".integration-"));
  const store = new Store(root);
  let gateway = new Gateway(store, new MockAdapter());
  t.after(async () => {
    await gateway.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await gateway.start();
  assert.throws(() => gateway.pair());
  const port = await freePort();
  const config = {
    ...store.config,
    server: { ...store.config.server, proxyPort: port, publicOrigin: origin },
  };
  assert.equal((await gateway.update(config)).running, true);
  const { send, authorize } = oauthClient(port, gateway);
  await t.test("发现、主机校验和凭证隔离", async () => {
    for (const route of [
      "/admin/config",
      "/admin/logs",
      "/admin/reset-token",
    ]) {
      assert.equal(
        (await send(route, undefined, { Authorization: "Bearer obsolete" }))
          .status,
        404,
      );
    }
    assert.equal((await send("/admin/reset-token", {})).status, 404);
    assert.equal(
      (await send("/mcp", undefined, { Host: "other.example.com" })).status,
      403,
    );
    const denied = await send("/mcp", undefined, {
      Authorization: "Bearer obsolete",
    });
    assert.equal(denied.status, 401);
    assert.ok(
      denied.challenge?.includes(
        origin + "/.well-known/oauth-protected-resource/mcp",
      ),
    );
    assert.equal(
      JSON.parse((await send("/.well-known/oauth-protected-resource/mcp")).body)
        .resource,
      resource,
    );
    assert.equal(
      JSON.parse((await send("/.well-known/oauth-authorization-server")).body)
        .registration_endpoint,
      origin + "/register",
    );
  });
  await t.test("Gemini 批量注册只保留正式回调地址", async () => {
    const redirects = ["r", "a"].flatMap((route) =>
      ["-sandbox", "-test", ""].map(
        (suffix) =>
          `https://oauth-redirect${suffix}.googleusercontent.com/${route}/user_bound_custom-mcp-example`,
      ),
    );
    const register = (redirect_uris: string[]) =>
      send("/register", {
        redirect_uris,
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "client_secret_post",
      });
    const result = await register(redirects);
    assert.equal(result.status, 201);
    const client = JSON.parse(result.body);
    assert.deepEqual(client.redirect_uris, [redirects[2], redirects[5]]);
    const query = new URLSearchParams({
      client_id: client.client_id,
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: "a".repeat(43),
    });
    for (const [index, uri] of redirects.entries()) {
      query.set("redirect_uri", uri);
      const response = await send("/authorize?" + query);
      assert.equal(response.status, index === 2 || index === 5 ? 200 : 400);
      assert.equal(response.location, undefined);
    }
    assert.equal((await register(redirects.slice(0, 2))).status, 400);
    for (const bad of [
      redirects[0].replace(".com/", ".com.example.org/"),
      redirects[1] + "?next=other",
      redirects[2].replace("/r/", "/other/"),
    ]) {
      assert.equal((await register([redirects[2], bad])).status, 400);
    }
  });
  const { access_token, refresh_token, client_id, client_secret } =
    await authorize();
  const restart = async () => {
    await gateway.stop();
    gateway = new Gateway(new Store(root), new MockAdapter());
    await gateway.start();
    assert.equal(gateway.state().running, true);
  };
  const list = (access: string) =>
    send(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      {
        Authorization: "Bearer " + access,
        Accept: "application/json, text/event-stream",
      },
    );
  assert.match((await list(access_token)).body, /list_allowed_projects/);
  await t.test(
    "重启时只恢复已完成的配对，管理 RPC 和备份不泄露会话",
    async () => {
      const pair = gateway.pair();
      await gateway.update({ ...config, maxConcurrentAgents: 4 });
      const raw = fs.readFileSync(path.join(root, "config.json"), "utf8");
      for (const secret of [access_token, refresh_token, pair.code])
        assert.ok(!raw.includes(secret));
      await restart();
      assert.equal((await list(access_token)).status, 200);
      const state = gateway.state();
      const backup = serializeBackup(state.config);
      assert.equal(JSON.parse(backup).maxConcurrentAgents, 4);
      for (const value of [JSON.stringify(state), backup]) {
        for (const key of [
          client_id,
          client_secret,
          "oauthSession",
          "accessHash",
          "refreshHash",
        ])
          assert.ok(!value.includes(key));
      }
    },
  );
  const refresh = () =>
    send(
      "/token",
      new URLSearchParams({
        client_id,
        client_secret,
        grant_type: "refresh_token",
        refresh_token,
        resource,
      }),
    );
  const refreshed = await refresh();
  assert.equal(refreshed.status, 200);
  await restart();
  assert.equal((await refresh()).status, 400);
  assert.equal((await list(access_token)).status, 401);
  const latest = JSON.parse(refreshed.body).access_token;
  assert.equal((await list(latest)).status, 200);
  gateway.revoke();
  await restart();
  assert.equal((await list(latest)).status, 401);
  assert.equal((await refresh()).status, 400);
  await t.test("更换公网入口再切回，不能恢复旧配对", async () => {
    const next = await oauthClient(port, gateway).authorize();
    await gateway.update({
      ...config,
      server: { ...config.server, publicOrigin: "https://other.example.org" },
    });
    await gateway.update(config);
    await restart();
    assert.equal((await list(next.access_token)).status, 401);
  });
  assert.equal(
    (
      await gateway.update({
        ...config,
        server: { ...config.server, publicOrigin: "" },
      })
    ).running,
    false,
  );
  assert.throws(() => gateway.pair());
});
