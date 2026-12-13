import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { oauthClient, origin, resource } from "./oauth";
import { createServer } from "node:net";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Gateway } from "../src/server/mcp-server";
import { Store } from "../src/server/config-store";
import { GeminiOAuth } from "../src/server/gemini-oauth";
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

test("OAuth 元数据一致性、密钥有效期上限与并发停止保护", async (t) => {
  const root = fs.mkdtempSync(path.resolve(".integration-"));
  const store = new Store(root);
  const port = await freePort();
  const config = {
    ...store.config,
    server: { ...store.config.server, proxyPort: port, publicOrigin: origin },
  };
  store.save(store.validate(config));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  await t.test("拒绝不一致的认证方法与损坏会话，并按密钥期限裁剪 expires_in", async () => {
    const oauth = new GeminiOAuth(origin, store);
    const redirect = [
      "https://oauth-redirect",
      "googleusercontent",
      "com/r/project",
    ].join(".");
    assert.throws(() =>
      oauth.clientsStore.registerClient!({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "private_key_jwt",
      }),
    );
    assert.throws(() =>
      oauth.clientsStore.registerClient!({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "client_secret_basic",
        client_secret: randomBytes(24).toString("hex"),
      }),
    );
    assert.throws(() =>
      oauth.clientsStore.registerClient!({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "client_secret_post",
      }),
    );
    assert.throws(() =>
      oauth.clientsStore.registerClient!({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        client_secret: randomBytes(24).toString("hex"),
      }),
    );
    const shortExpiry = Math.floor(Date.now() / 1000) + 5;
    const client = await oauth.clientsStore.registerClient!({
      redirect_uris: [redirect],
      token_endpoint_auth_method: "client_secret_post",
      client_secret: randomBytes(24).toString("hex"),
      client_secret_expires_at: shortExpiry,
    });
    const issued = (
      oauth as unknown as {
        issue(c: typeof client, until: number): { expires_in: number };
      }
    ).issue(client, Math.floor(Date.now() / 1000) + 86400);
    assert.ok(issued.expires_in > 0 && issued.expires_in <= 5);
    assert.equal(
      store.getSession()?.client.token_endpoint_auth_method,
      "client_secret_post",
    );

    // 破坏 config.json 中已保存会话（client_secret_post 缺少 client_secret），重启后应拒绝恢复。
    const file = path.join(root, "config.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    delete raw.oauthSession.client.client_secret;
    fs.writeFileSync(file, JSON.stringify(raw, null, 2), "utf8");
    const reopened = new Store(root);
    assert.equal(reopened.getSession(), undefined);
  });

  await t.test("stop() 与并发 update() 交错后不残留监听且拒绝后续更新", async () => {
    const gwPort1 = await freePort();
    let gwPort2 = await freePort();
    while (gwPort2 === gwPort1) gwPort2 = await freePort();
    const gwStore = new Store(root);
    const gw = new Gateway(gwStore, new MockAdapter());
    const cfg1 = {
      ...gwStore.config,
      server: {
        ...gwStore.config.server,
        enabled: true,
        proxyPort: gwPort1,
        publicOrigin: origin,
      },
    };
    const cfg2 = {
      ...cfg1,
      server: { ...cfg1.server, proxyPort: gwPort2 },
    };
    // 先建立真实监听，再在第二次换端口 listen() 真正进入后触发 stop()，验证两个端口均不会残留占用。
    const internal = gw as unknown as {
      listen(port: number): Promise<unknown>;
    };
    const origListen = internal.listen.bind(gw);
    let listenCalls = 0;
    let enteredSecondListen!: () => void;
    let failSecondListen!: (err: unknown) => void;
    const secondListenEntered = new Promise<void>((resolve, reject) => {
      enteredSecondListen = resolve;
      failSecondListen = reject;
    });
    let releaseSecondListen!: () => void;
    const secondListenReleased = new Promise<void>((resolve) => {
      releaseSecondListen = resolve;
    });
    internal.listen = async (targetPort: number) => {
      listenCalls++;
      try {
        const server = await origListen(targetPort);
        if (listenCalls === 2) {
          enteredSecondListen();
          await secondListenReleased;
        }
        return server;
      } catch (err) {
        if (listenCalls === 2) failSecondListen(err);
        throw err;
      }
    };
    assert.equal((await gw.update(cfg1)).running, true);
    const updating = gw.update(cfg2);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        secondListenEntered,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("等待第二次监听超时")),
            5000,
          );
        }),
      ]);
      const stopping = gw.stop();
      releaseSecondListen();
      await Promise.allSettled([updating, stopping]);
    } finally {
      if (timer) clearTimeout(timer);
      releaseSecondListen();
      await Promise.allSettled([updating, gw.stop()]);
    }
    assert.equal(listenCalls, 2);
    assert.equal(gw.state().running, false);
    await assert.rejects(() => gw.update(cfg2), /已停止/);
    for (const checkPort of [gwPort1, gwPort2]) {
      const probe = createServer().listen(checkPort, "127.0.0.1");
      await once(probe, "listening");
      probe.close();
      await once(probe, "close");
    }
  });
});
