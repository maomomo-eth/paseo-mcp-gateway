import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Gateway } from "../src/server/mcp-server";
import { Store } from "../src/server/config-store";
import { MockAdapter } from "../src/server/paseo-bridge";
import { createServer, request } from "node:http";
import { oauthClient, host, origin } from "./oauth";

test("真实 HTTP、MCP 和 Git 集成", async (t) => {
  const dir = fs.mkdtempSync(path.resolve(".integration-"));
  const root = path.join(dir, "repo");
  fs.mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "local@example.invalid");
  git("config", "user.name", "gateway");
  fs.writeFileSync(path.join(root, ".env"), "sensitive", "utf8");
  const store = new Store(path.join(dir, "private"));
  const portProbe = net.createServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const address = portProbe.address();
  assert.ok(address && typeof address !== "string");
  portProbe.close();
  await once(portProbe, "close");
  store.save(
    store.validate({
      server: {
        ...store.config.server,
        proxyPort: address.port,
        publicOrigin: origin,
      },
      maxConcurrentAgents: 1,
      projects: [
        {
          id: "test",
          name: "test",
          rootPath: root,
          allowedProviders: ["mock"],
          permissions: {
            fsRead: true,
            fsWrite: true,
            fsDelete: true,
            gitRead: true,
            gitWrite: true,
            allowAgentOrchestration: true,
          },
        },
      ],
    }),
  );
  const gateway = new Gateway(store, new MockAdapter());
  const client = new Client({ name: "test", version: "1" });
  t.after(async () => {
    await client.close();
    await gateway.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await gateway.start();
  const { authorize } = oauthClient(address.port, gateway);
  const { access_token } = await authorize();
  const headers = { Authorization: "Bearer " + access_token };
  // 模拟 HTTPS 反代，让官方客户端走实际 OAuth 入口。
  const proxy = createServer((req, res) => {
    const upstream = request(
      {
        host: "127.0.0.1",
        port: address.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host, "x-forwarded-proto": "https" },
      },
      (response) => {
        res.writeHead(response.statusCode!, response.headers);
        response.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  }).listen(0, "127.0.0.1");
  t.after(() => {
    proxy.close();
    proxy.closeAllConnections();
  });
  await once(proxy, "listening");
  const addr = proxy.address();
  assert.ok(addr && typeof addr !== "string");
  const url = new URL("http://127.0.0.1:" + addr.port + "/mcp");
  assert.equal((await fetch(url)).status, 401);
  assert.equal(
    (
      await fetch(url, {
        headers: { ...headers, Origin: "https://example.org" },
      })
    ).status,
    403,
  );
  await client.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers } }),
  );
  assert.equal((await client.listTools()).tools.length, 20);
  async function call(
    name: string,
    args: Record<string, unknown>,
    fail = false,
  ) {
    const result = await client.callTool({ name, arguments: args });
    const out = (result.content as { text: string }[])[0].text;
    assert.equal(!!result.isError, fail, name + ": " + out);
    return fail ? out : JSON.parse(out);
  }
  const pid = { projectId: "test" };
  await t.test("文件、搜索、编辑、删除与黑名单", async () => {
    const a = { ...pid, path: "a.txt" };
    await call("fs_write_file", { ...a, content: "one\ntwo\ntwo" });
    await call(
      "fs_edit_file",
      { ...a, oldText: "two", newText: "three" },
      true,
    );
    await call("fs_edit_file", { ...a, oldText: "one", newText: "first" });
    assert.equal(
      (await call("fs_read_file", { ...a, endLine: 1 })).content,
      "first",
    );
    assert.equal(
      (
        await call("fs_search", {
          ...pid,
          isRegex: true,
          query: "^two$",
          glob: "**/*.txt",
        })
      ).results.length,
      2,
    );
    assert.equal((await call("fs_list_dir", pid)).entries.length, 1);
    await call(
      "fs_move_file",
      { ...pid, fromPath: "a.txt", toPath: ".env" },
      true,
    );
    await call("fs_move_file", { ...pid, fromPath: "a.txt", toPath: "b.txt" });
    await call("fs_delete_file", { ...pid, path: "b.txt" });
    await call("fs_read_file", { ...pid, path: ".env" }, true);
    await call("fs_read_file", { ...pid, path: "a", startLine: -1 }, true);
  });
  await t.test("暂存、提交、分支、差异过滤及高危权限", async () => {
    await call("fs_write_file", { ...pid, path: "x", content: "v1" });
    assert.deepEqual((await call("git_status", pid)).untracked, ["x"]);
    await call("git_add", { ...pid, files: ["x"] });
    await call("git_commit", { ...pid, message: "first", files: ["x"] });
    await call("git_branch", { ...pid, action: "create", branchName: "dev" });
    await call("git_branch", { ...pid, action: "checkout", branchName: "dev" });
    await call("fs_write_file", { ...pid, path: "x", content: "v2" });
    git("add", ".env");
    assert.equal((await call("git_diff", { ...pid, staged: true })).diff, "");
    assert.match((await call("git_diff", pid)).diff, /v2/);
    await call("git_commit", { ...pid, message: "second" });
    assert.equal(git("diff", "--cached", "--name-only").trim(), ".env");
    await call("git_push", pid, true);
    await call(
      "git_branch",
      { ...pid, action: "checkout", branchName: "--help" },
      true,
    );
  });
  await t.test("Agent 所有权、并发、等待与追加任务", async () => {
    const a = { ...pid, prompt: "private prompt", provider: "mock" };
    await call("paseo_spawn_agent", { ...a, provider: "other" }, true);
    const { agentId } = await call("paseo_spawn_agent", a);
    await call("paseo_spawn_agent", a, true);
    await call("paseo_get_agent_status", { agentId: "unknown" }, true);
    assert.equal(
      (await call("paseo_wait_agent", { agentId, timeoutMs: 10 })).timedOut,
      true,
    );
    await call("paseo_send_prompt", { agentId, prompt: "next" });
    assert.equal(
      (await call("paseo_wait_agent", { agentId })).output,
      "Mock: next",
    );
  });
  await t.test("审计日志不记录提示词及授权信息", () => {
    const text = JSON.stringify(gateway.audit.recent());
    assert.ok(
      !text.includes("private prompt") &&
        !text.includes(access_token) &&
        text.includes("git_push"),
    );
  });
});

test("迁移旧配置，不再生成本地认证信息", (t) => {
  const dir = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: {
        host: "::1",
        port: 6768,
        authToken: "obsolete",
        publicOrigin: origin,
      },
    }),
    "utf8",
  );
  const store = new Store(dir);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(store.config.server.publicOrigin, origin);
  assert.equal(saved.server.proxyPort, 6769);
  for (const key of ["authToken", "port", "host"])
    assert.ok(!(key in saved.server));
  assert.equal(fs.existsSync(path.join(dir, "admin.token")), false);
});
