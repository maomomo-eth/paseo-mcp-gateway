import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { createPaseoApi } from "@getpaseo/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Gateway } from "../src/server/mcp-server";
import { Store } from "../src/server/config-store";
import { Bridge, MockAdapter, PaseoAdapter } from "../src/server/paseo-bridge";
import { Sandbox } from "../src/server/sandbox";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { createServer, request } from "node:http";
import { oauthClient, host, origin, resource } from "./oauth";

test("真实 HTTP、MCP 和 Git 集成", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gateway-integration-")));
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
      webFirst: false,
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
  const adapter = new MockAdapter();
  const gateway = new Gateway(store, adapter);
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
  await t.test("MCP 声明公网图标，PNG 和 favicon 无需令牌即可读取", async () => {
    const info = client.getServerVersion();
    assert.equal(info?.title, "Paseo MCP Gateway");
    assert.deepEqual(info.icons, [
      { src: origin + "/icon.png", mimeType: "image/png", sizes: ["256x256"] },
    ]);
    const icon = await fetch(new URL("/icon.png", url));
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/png");
    const png = Buffer.from(await icon.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), 256);
    assert.equal(png.readUInt32BE(20), 256);
    const favicon = await fetch(new URL("/favicon.ico", url));
    assert.equal(favicon.status, 200);
    assert.equal(favicon.headers.get("content-type"), "image/x-icon");
    const ico = Buffer.from(await favicon.arrayBuffer());
    assert.equal(ico.subarray(0, 6).toString("hex"), "000001000100");
    assert.equal(ico.readUInt32LE(14), png.length);
    assert.deepEqual(ico.subarray(ico.readUInt32LE(18)), png);
  });
  await t.test("Gemini 网页可跨域读取图标，不允许其他来源或携带凭据", async () => {
    const Origin = "https://gemini.google.com";
    for (const path of ["/icon.png", "/favicon.ico"]) {
      const target = new URL(path, url);
      const preflight = await fetch(target, {
        method: "OPTIONS",
        headers: { Origin, "Access-Control-Request-Method": "GET" },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), Origin);
      assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, HEAD");
      const image = await fetch(target, { headers: { Origin } });
      assert.equal(image.status, 200);
      assert.equal(image.headers.get("access-control-allow-origin"), Origin);
      assert.equal(image.headers.has("access-control-allow-credentials"), false);
      const denied = await fetch(target, {
        headers: { Origin: "https://example.org" },
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.has("access-control-allow-origin"), false);
    }
  });
  const { tools } = await client.listTools();
  assert.equal(new Set(tools.map(t => t.name)).size, tools.length);
  for (const name of [
    "patch_preview",
    "fs_read_batch",
    "git_branch_list",
    "git_review",
    "context_pack",
    "git_worktree_list",
    "paseo_list_workspaces",
    "paseo_list_agents",
  ]) {
    const hints = tools.find((tool) => tool.name === name)?.annotations;
    assert.equal(hints?.readOnlyHint, true);
    assert.equal(hints.destructiveHint, false);
  }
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
  await t.test("十文件一次写入及增量续读", async () => {
    const operations = Array.from({ length: 10 }, (_, i) =>
      ({ action: "write", path: "batch-" + i, content: "hello" }));
    await call("fs_batch_edit", { ...pid, operations });
    const target = { ...pid, files: [{ path: "batch-0", length: 2 }] };
    const [first] = await call("context_pack", { targets: [target] });
    assert.equal(first.files[0].nextOffset, 2);
    const [second] = await call("context_pack", { targets: [{ ...pid, files: [
      { path: "batch-0", offset: 2 },
      { path: "batch-1", knownHash: first.files[0].sha256 },
    ] }] });
    assert.equal(second.files[0].content, "llo");
    assert.equal(second.files[1].unchanged, true);
    for (const op of operations) {
      assert.equal(fs.readFileSync(path.join(root, op.path), "utf8"), op.content);
      fs.unlinkSync(path.join(root, op.path));
    }
  });
  await t.test("网页优先：三项目六个隔离任务无需 Agent", async () => {
    const original = store.config;
    const projects = Array.from({ length: 3 }, (_, i) => {
      const id = "parallel-" + i;
      const rootPath = path.join(dir, id);
      fs.mkdirSync(rootPath);
      const local = (...args: string[]) =>
        execFileSync("git", args, { cwd: rootPath, encoding: "utf8" });
      local("init", "-b", "main");
      local("-c", "user.name=test", "-c", "user.email=test@example.com",
        "commit", "--allow-empty", "-m", "test");
      return { id, rootPath, name: id,
        permissions: { fsRead: true, fsWrite: true, gitRead: true, gitWrite: true,
          allowWorktreeAccess: true } };
    });
    await gateway.update({ ...original, projects, webFirst: true, worktreeRoot: path.join(dir, "managed") });
    try {
      const scopes = await Promise.all(projects.map(async ({ id: projectId }) => {
        const wt = await call("git_worktree_create", { projectId, branchName: "isolated" });
        return [{ projectId, workspaceId: undefined }, { projectId, workspaceId: wt.workspaceId }];
      }));
      const jobs = await Promise.all(scopes.flat().map(async (target, i) => {
        const { taskId } = await call("task_create", { ...target, goal: "test " + i });
        const key = { projectId: target.projectId, taskId };
        await call("fs_write_file", { ...key, path: "file", content: String(i) });
        return key;
      }));
      const packs = await call("context_pack", {
        targets: scopes.flat().map(s => ({ ...s, files: [{ path: "file" }] })),
      });
      assert.deepEqual(packs.map((p: { files: {content:string}[] }) => p.files[0].content),
        ["0", "1", "2", "3", "4", "5"]);
      await call("fs_write_file", { projectId: jobs[0].projectId, path: "file", content: "stale" }, true);
      await call("project_run_check", { ...jobs[0], check: "test" }, true);
      assert.equal((await adapter.listAgents()).length, 0);
      for (const job of jobs) await call("task_close", job);
    } finally {
      await gateway.update(original);
    }
  });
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
    await call("git_commit", { ...pid, message: "second" }, true);
    await call("git_commit", { ...pid, message: "second", files: ["x"] });
    assert.equal(git("diff", "--cached", "--name-only").trim(), ".env");
    await call("git_push", pid, true);
    await call(
      "git_branch",
      { ...pid, action: "checkout", branchName: "--help" },
      true,
    );
  });
  await t.test("工作树列表、外部 Agent 和目录隔离", async () => {
    const linked = path.join(dir, "linked repo");
    git("worktree", "add", "--quiet", "--detach", linked);
    git("worktree", "lock", "--reason", "private reason", linked);
    const { worktrees } = await call("git_worktree_list", pid);
    const head = git("rev-parse", "HEAD").trim();
    assert.match(worktrees[0].workspaceId, /^wt_/);
    assert.notEqual(worktrees[0].workspaceId, worktrees[1].workspaceId);
    assert.deepEqual(worktrees, [
      {
        workspaceId: worktrees[0].workspaceId,
        path: root,
        head,
        branch: "dev",
        main: true,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        workspaceId: worktrees[1].workspaceId,
        path: linked,
        head,
        branch: null,
        main: false,
        detached: true,
        bare: false,
        locked: true,
        prunable: false,
      },
    ]);
    const loc = { ...pid, workspaceId: worktrees[1].workspaceId, path: "x" };
    await call("fs_read_file", loc, true);
    const original = store.config;
    await gateway.update({
      ...original, webFirst: true,
      projects: original.projects.map(p => ({
        ...p, permissions: { ...p.permissions, allowWorktreeAccess: true },
      })),
    });
    try {
      const hidden = ["paseo_spawn_agent", "paseo_send_prompt"];
      assert.ok(!(await client.listTools()).tools.some(t => hidden.includes(t.name)));
      await call("paseo_spawn_agent", { ...pid, provider: "mock", prompt: "test" }, true);
      await call("fs_write_file", { ...loc, content: "isolated" });
      assert.equal((await call("fs_read_file", loc)).content, "isolated");
      assert.equal((await call("fs_read_file", { ...pid, path: "x" })).content, "v2");
      assert.match((await call("git_review", { ...pid, workspaceId: loc.workspaceId })).unstaged.diff, /isolated/);
    } finally {
      await gateway.update(original);
    }
    const outside = root + "-other";
    fs.mkdirSync(outside);
    const link = path.join(root, "linked");
    fs.symlinkSync(outside, link, "dir");
    const denied = path.join(linked, "node_modules");
    fs.mkdirSync(denied);
    const external = (cwd: string) =>
      adapter.spawn(cwd, { provider: "mock", prompt: "external" });
    const agentId = await external(linked);
    for (const cwd of [
      outside,
      link,
      denied,
      store.dir,
      path.join(root, ".git"),
      root + "/../repo",
    ]) {
      const id = await external(cwd);
      await call("paseo_get_agent_status", { agentId: id }, true);
      await call("paseo_wait_agent", { agentId: id }, true);
    }
    const agents = await call("paseo_list_agents", {});
    assert.equal(agents.length, 1);
    assert.deepEqual(agents[0], {
      ...pid,
      agentId,
      cwd: linked,
      provider: "mock",
      model: "echo",
      modeId: null,
      managedByGateway: false,
      status: agents[0].status,
    });
    const workspaces = await call("paseo_list_workspaces", pid);
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0].cwd, linked);
    assert.equal(
      (await call("paseo_get_agent_status", { agentId })).managedByGateway,
      false,
    );
    const result = await call("paseo_wait_agent", { agentId });
    assert.equal(result.output, "Mock: external");
    assert.equal(result.managedByGateway, false);
    await call("paseo_send_prompt", { agentId, prompt: "next" }, true);
    const reuse = {
      ...pid,
      provider: "mock",
      prompt: "independent",
      workspaceId: workspaces[0].workspaceId,
    };
    await call("paseo_spawn_agent", { ...reuse, workspaceId: " " }, true);
    assert.match(
      await call(
        "paseo_spawn_agent",
        { ...reuse, workspaceId: "w".repeat(201) },
        true,
      ),
      /参数无效：workspaceId/,
    );
    assert.match(
      await call(
        "paseo_spawn_agent",
        { ...reuse, workspaceId: "w".repeat(200) },
        true,
      ),
      /工作区不存在或未授权/,
    );
    await call("paseo_spawn_agent", { ...reuse, workspaceId: "missing" }, true);
    await assert.rejects(
      adapter.spawn(linked, {
        provider: "mock",
        prompt: "standalone",
        workspaceId: "missing",
      }),
      /工作区不存在或未授权/,
    );
    await call("paseo_spawn_agent", { ...reuse, worktree: true }, true);
    const spawned = await call("paseo_spawn_agent", reuse);
    assert.notEqual(spawned.agentId, agentId);
    assert.equal((await adapter.describe(spawned.agentId))?.cwd, linked);
    assert.deepEqual(await call("paseo_list_workspaces", pid), workspaces);
    assert.equal((await call("paseo_wait_agent", spawned)).managedByGateway, true);
    const initial = store.config;
    store.save(
      store.validate({
        ...initial,
        projects: [
          ...initial.projects,
          {
            id: "separate",
            name: "separate",
            rootPath: linked,
            permissions: {},
          },
        ],
      }),
    );
    assert.equal((await call("git_worktree_list", pid)).worktrees.length, 1);
    assert.deepEqual(await call("paseo_list_agents", pid), []);
    assert.deepEqual(await call("paseo_list_workspaces", {}), []);
    await call("paseo_spawn_agent", reuse, true);
    await call("paseo_get_agent_status", { agentId }, true);
    store.save(
      store.validate({
        ...initial,
        projects: [{ ...initial.projects[0], permissions: {} }],
      }),
    );
    try {
      await call("git_worktree_list", pid, true);
      await call("git_worktree_list", {}, true);
      for (const name of ["paseo_list_workspaces", "paseo_list_agents"]) {
        await call(name, pid, true);
        await call(name, { projectId: "unknown" }, true);
        assert.deepEqual(await call(name, {}), []);
      }
      await call("paseo_get_agent_status", { agentId }, true);
    } finally {
      store.save(initial);
    }
  });
  await t.test("Agent 所有权、并发、等待、模式白名单与追加任务", async () => {
    const providers = await call("paseo_list_providers", {});
    assert.deepEqual(providers[0].modes, ["auto-review", "full-access"]);
    const a = { ...pid, prompt: "private prompt", provider: "mock" };
    await call("paseo_spawn_agent", { ...a, provider: "other" }, true);
    // allowedModes 留空时默认禁止显式覆盖 modeId，防止越权提权。
    await call("paseo_spawn_agent", { ...a, modeId: "auto-review" }, true);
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
    // 仅放行 mock/auto-review 与 mock/nonexistent（用于验证适配器侧模式校验），拒绝 full-access。
    const withModes = store.validate({
      ...store.config,
      projects: store.config.projects.map((p) => ({
        ...p,
        allowedModes: ["mock/auto-review", "mock/nonexistent"],
      })),
    });
    store.save(withModes);
    await call("paseo_spawn_agent", { ...a, modeId: "full-access" }, true);
    const invalidModeErr = await call(
      "paseo_spawn_agent",
      { ...a, modeId: "nonexistent" },
      true,
    );
    assert.match(invalidModeErr, /模式不可用/);
    const { agentId: reviewed } = await call("paseo_spawn_agent", {
      ...a,
      modeId: "auto-review",
    });
    assert.equal(
      (await call("paseo_wait_agent", { agentId: reviewed })).output,
      "Mock: private prompt",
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
  await t.test("项目列表与实际授权一致，空白名单按项继承全局规则", async () => {
    const globalRules = {
      allowedProviders: ["mock/echo"],
      allowedModes: ["mock/auto-review"],
      defaultModes: ["mock/auto-review"],
      denyGlobs: ["restricted/**"],
    };
    const project = {
      ...store.config.projects[0],
      allowedProviders: [],
      allowedModes: [],
      denyGlobs: ["local/**"],
    };
    store.save(
      store.validate({ ...store.config, globalRules, projects: [project] }),
    );
    const [listed] = await call("list_allowed_projects", {});
    assert.deepEqual(listed.allowedProviders, globalRules.allowedProviders);
    assert.deepEqual(listed.allowedModes, globalRules.allowedModes);
    assert.deepEqual(listed.defaultModes, globalRules.defaultModes);
    assert.ok(!("denyGlobs" in listed));
    for (const path of ["restricted/x", "local/x", ".env"]) {
      await call("fs_write_file", { ...pid, path, content: "x" }, true);
    }
    const task = {
      ...pid,
      provider: "mock",
      prompt: "test",
    };
    await call("paseo_spawn_agent", task, true);
    const { agentId } = await call("paseo_spawn_agent", {
      ...task,
      model: "echo",
    });
    await call("paseo_wait_agent", { agentId });
    store.save(
      store.validate({
        ...store.config,
        projects: [{ ...project, allowedModes: ["mock/other"] }],
      }),
    );
    const [overridden] = await call("list_allowed_projects", {});
    assert.deepEqual(overridden.allowedProviders, globalRules.allowedProviders);
    assert.deepEqual(overridden.allowedModes, ["mock/other"]);
    await call("paseo_spawn_agent", { ...task, model: "echo" }, true);
    await call("paseo_send_prompt", { agentId, prompt: "next" }, true);
    assert.deepEqual(new Store(store.dir).config.globalRules, globalRules);
    assert.throws(() =>
      store.validate({ server: {}, globalRules: { denyGlobs: ["["] } }),
    );
  });
});

test("默认模式按 Provider 匹配、项目覆盖、请求优先，未授权时拒绝创建", async (t) => {
  const dir = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  fs.mkdirSync(root);
  const store = new Store(path.join(dir, "private"));
  const configure = (defaultModes: string[]) =>
    store.save(
      store.validate({
        server: {},
        globalRules: {
          allowedModes: ["auto", "codex/auto-review"],
          defaultModes: ["auto", "codex/auto-review"],
        },
        projects: [{
          id: "test",
          name: "test",
          rootPath: root,
          permissions: { allowAgentOrchestration: true },
          defaultModes,
        }],
      }),
    );
  const received: (string | undefined)[] = [];
  let changeDuringSpawn = false;
  const bridge = new Bridge(new Sandbox(() => store.config, store.dir), {
    list: async () => [],
    send: async () => {},
    describe: async () => null,
    listAgents: async () => [],
    listWorkspaces: async () => [],
    output: async () => "",
    spawn: async (_root, task, beforeCreate) => {
      if (changeDuringSpawn) configure(["auto"]);
      beforeCreate?.();
      return String(received.push(task.modeId));
    },
  });
  const task = { provider: "codex", prompt: "test" };
  configure([]);
  await bridge.spawn("test", task);
  await bridge.spawn("test", { ...task, provider: "other" });
  await bridge.spawn("test", { ...task, modeId: "auto" });
  configure(["codex/auto"]);
  await bridge.spawn("test", task);
  await bridge.spawn("test", { ...task, provider: "other" });
  configure(["codex/unknown"]);
  await assert.rejects(bridge.spawn("test", task), /未授权使用指定模式/);
  configure([]);
  changeDuringSpawn = true;
  await assert.rejects(bridge.spawn("test", task), /默认 Agent 模式已变更/);
  assert.deepEqual(received, ["auto-review", "auto", "auto", "auto", undefined]);
  assert.throws(() => configure(["codex/auto", "codex/auto-review"]));
  assert.throws(() => configure(["auto", "auto-review"]));
  assert.throws(() => configure(["codex/"]));
});

test("宿主分页、重启恢复、并发复核与历史 Agent 只读降级", async (t) => {
  const dir = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  const other = path.join(dir, "other");
  fs.mkdirSync(root);
  fs.mkdirSync(other);
  const store = new Store(path.join(dir, "private"));
  const project = {
    id: "test",
    name: "test",
    rootPath: root,
    permissions: { allowAgentOrchestration: true },
    allowedModes: ["review"],
  };
  store.save(
    store.validate({ server: {}, projects: [project], maxConcurrentAgents: 1 }),
  );
  const agent = {
    id: "a",
    cwd: root,
    provider: "mock",
    model: "echo",
    currentModeId: "review",
    status: "running",
    pendingPermissions: [],
    title: "private prompt",
  };
  const workspace = {
    id: "w",
    workspaceDirectory: root,
    projectRootPath: root,
    workspaceKind: "directory",
    status: "done",
    metadata: { other },
  };
  const page = <T>(cursor: string | undefined, first: T, last: T) => ({
    entries: [cursor ? last : first],
    pageInfo: { hasMore: !cursor, nextCursor: cursor ? null : "next" },
  });
  let reads = 0,
    sends = 0;
  const api = {
    providers: {
      listAvailable: async () => ({
        providers: [{ provider: "mock", available: true }],
      }),
      listModels: async () => ({ models: [{ id: "echo" }] }),
      listModes: async () => ({ modes: [{ id: "review" }] }),
    },
    workspaces: {
      list: async ({ page: p }: { page: { cursor?: string } }) =>
        page(p.cursor, { ...workspace, projectRootPath: other }, workspace),
    },
    agents: {
      create: async () => ({ id: agent.id }),
      list: async ({ page: p }: { page: { cursor?: string } }) =>
        page(p.cursor, { agent: { ...agent, id: "b", cwd: other } }, { agent }),
      ref: (id: string) => ({
        refresh: async () => ({
          agent: id === "a" ? agent : { ...agent, id, cwd: other },
        }),
        send: async () => {
          sends++;
        },
        timeline: {
          refetch: async () => {
            reads++;
            return {
              entries: [
                { item: { type: "assistant_message", text: "result" } },
              ],
            };
          },
        },
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];
  const restart = () =>
    new Bridge(
      new Sandbox(() => store.config, store.dir),
      new PaseoAdapter(() => api),
    );
  const task = {
    provider: "mock",
    model: "echo",
    modeId: "review",
    prompt: "private prompt",
  };
  const { agentId } = await restart().spawn("test", task);
  const file = path.join(store.dir, "agents.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, "utf8").includes(task.prompt));
  const bridge = restart();
  assert.equal(bridge.projectOf(agentId), "test");
  assert.deepEqual(await bridge.listWorkspaces(), [
    {
      workspaceId: "w",
      projectId: "test",
      cwd: root,
      kind: "directory",
      status: "done",
    },
  ]);
  assert.deepEqual(await bridge.listAgents("test"), [
    {
      agentId,
      projectId: "test",
      cwd: root,
      provider: "mock",
      model: "echo",
      modeId: "review",
      status: "running",
      managedByGateway: true,
    },
  ]);
  await assert.rejects(bridge.status("b"), /未授权/);
  assert.equal(reads, 0);
  await assert.rejects(bridge.spawn("test", task), /并发已满/);
  assert.equal((await bridge.status(agentId)).managedByGateway, true);
  await bridge.send(agentId, "next");
  agent.status = "idle";
  const signal = new AbortController().signal;
  assert.deepEqual(await bridge.wait(agentId, 1000, signal), {
    output: "result",
    status: "idle",
    managedByGateway: true,
    timedOut: false,
  });
  agent.cwd = other;
  await assert.rejects(bridge.send(agentId, "next"), /未授权/);
  await assert.rejects(bridge.status(agentId), /未授权/);
  agent.cwd = root;
  store.config.projects[0].allowedModes = [];
  await assert.rejects(bridge.send(agentId, "next"), /未授权/);
  await assert.rejects(bridge.status(agentId), /未授权/);
  assert.deepEqual(await bridge.listAgents(), []);
  for (const data of [
    "{",
    JSON.stringify([[agentId, { projectId: "test" }]]),
  ]) {
    fs.writeFileSync(file, data, "utf8");
    const legacy = restart();
    assert.equal((await legacy.status(agentId)).managedByGateway, false);
    assert.equal(
      (await legacy.wait(agentId, 1000, signal)).managedByGateway,
      false,
    );
    assert.equal((await legacy.listAgents())[0].managedByGateway, false);
    await assert.rejects(legacy.send(agentId, "next"), /非本网关创建/);
  }
  assert.equal(sends, 1);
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

test("Paseo SDK 按工作区创建独立 Agent，拒绝跨项目和模式查询期间的目录变更", async (t) => {
  const dir = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  const cwd = path.join(root, "sub");
  const other = path.join(dir, "other");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(other);
  const store = new Store(path.join(dir, "private"));
  store.save(store.validate({
    server: {},
    projects: [root, other].map((rootPath) => ({
      id: path.basename(rootPath),
      name: path.basename(rootPath),
      rootPath,
      permissions: { allowAgentOrchestration: true },
      allowedModes: ["review"],
    })),
  }));
  const workspace = { id: "w", workspaceDirectory: cwd, projectRootPath: root };
  let current: typeof workspace | null = null;
  let move = false;
  let revokeDuringRefresh = false;
  const requests: unknown[] = [];
  const api = createPaseoApi({
    getLastServerInfoMessage: () => null,
    findWorkspace: async (id: string) => {
      assert.equal(id, workspace.id);
      if (revokeDuringRefresh) {
        store.save(
          store.validate({
            server: {},
            projects: store.config.projects.map((p) =>
              p.id === "repo" ? { ...p, permissions: {} } : p,
            ),
          }),
        );
      }
      return current;
    },
    listAvailableProviders: async () => ({
      providers: [{ provider: "mock", available: true }],
    }),
    listProviderModels: async () => ({ models: [{ id: "echo" }] }),
    listProviderModes: async (_: string, opts?: { cwd: string }) => {
      if (opts) {
        assert.equal(opts.cwd, cwd);
        if (move) current = { ...workspace, workspaceDirectory: root };
      }
      return { modes: [{ id: "review" }] };
    },
    createAgent: async (input: unknown) => {
      requests.push(input);
      return { id: "new-" + requests.length };
    },
    fetchAgent: async () => null,
  } as unknown as Parameters<typeof createPaseoApi>[0]);
  const bridge = new Bridge(
    new Sandbox(() => store.config, store.dir),
    new PaseoAdapter(() => api),
  );
  const task = {
    provider: "mock",
    prompt: "check",
    modeId: "review",
    workspaceId: workspace.id,
  };
  for (current of [
    null,
    { ...workspace, id: "different" },
    { ...workspace, projectRootPath: other },
    { ...workspace, workspaceDirectory: other },
  ]) {
    await assert.rejects(bridge.spawn("repo", task), /工作区不存在或未授权/);
  }
  current = workspace;
  move = true;
  await assert.rejects(bridge.spawn("repo", task), /工作区目录已变更/);
  assert.deepEqual(requests, []);
  current = workspace;
  move = false;
  assert.deepEqual(await bridge.spawn("repo", task), { agentId: "new-1" });
  const withoutMode = {
    provider: task.provider,
    prompt: task.prompt,
    workspaceId: task.workspaceId,
  };
  assert.deepEqual(await bridge.spawn("repo", withoutMode), {
    agentId: "new-2",
  });
  revokeDuringRefresh = true;
  await assert.rejects(bridge.spawn("repo", withoutMode), /未授权/);
  assert.deepEqual(requests, [
    {
      workspaceId: workspace.id,
      config: { provider: "mock", model: "echo", modeId: "review", cwd },
      initialPrompt: task.prompt,
    },
    {
      workspaceId: workspace.id,
      config: { provider: "mock", model: "echo", cwd },
      initialPrompt: task.prompt,
    },
  ]);
});

test("空公网配置不抛错且 /register 拒绝日志去重不回显原值", async (t) => {
  const dir = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const gwEmpty = new Gateway(store, new MockAdapter());
  const makeServer = (
    gwEmpty as unknown as {
      makeServer(
        track: (
          id: string | number,
          signal: AbortSignal,
        ) => { signal: AbortSignal; cleanup: () => void },
      ): unknown;
    }
  ).makeServer;
  assert.doesNotThrow(() =>
    makeServer((_id, signal) => ({ signal, cleanup() {} })),
  );

  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = probe.address();
  assert.ok(addr && typeof addr !== "string");
  probe.close();
  await once(probe, "close");

  store.save(
    store.validate({
      server: {
        ...store.config.server,
        proxyPort: addr.port,
        publicOrigin: origin,
      },
    }),
  );
  const gateway = new Gateway(store, new MockAdapter());
  t.after(() => gateway.stop());
  await gateway.start();

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.warn = origWarn;
  });

  const { send } = oauthClient(addr.port, gateway);
  for (let i = 0; i < 3; i++) {
    const res = await send(
      "/register",
      { redirect_uris: ["https://evil.example.org/cb"] },
      { Origin: "https://evil.example.org" },
    );
    assert.equal(res.status, 403);
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Origin/);
  assert.doesNotMatch(warnings[0], /evil\.example\.org/);
});

test("PaseoAdapter 项目级模式查询失败拒绝与异步撤权竞态防护", async (t) => {
  const dir = fs.mkdtempSync(path.resolve(".integration-"));
  const root = path.join(dir, "repo");
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, "private"));
  const saveModes = (allowedModes: string[]) =>
    store.save(
      store.validate({
        server: store.config.server,
        projects: [
          {
            id: "test",
            name: "test",
            rootPath: root,
            allowedProviders: ["codex"],
            allowedModes,
            permissions: { allowAgentOrchestration: true },
          },
        ],
      }),
    );
  saveModes(["codex/auto-review"]);

  let failProjectModes = true;
  let errorPayloadDuringModes = false;
  let revokeDuringModes = false;
  let replaceSessionDuringModes = false;
  let abortController: AbortController | undefined;
  let sessionToken: string | undefined = "session-1";
  let created = 0;
  let sent = 0;
  const fakePaseo = {
    providers: {
      listAvailable: async () => ({
        providers: [{ provider: "codex", available: true }],
      }),
      listModels: async () => ({
        models: [{ id: "gpt-6.3-astra", isSelectable: true }],
      }),
      listModes: async (_provider: string, opts?: { cwd?: string }) => {
        if (opts?.cwd) {
          if (failProjectModes) throw new Error("project listModes failed");
          if (errorPayloadDuringModes)
            return { error: "mode probe failed", modes: [{ id: "auto-review" }] };
          if (revokeDuringModes) saveModes([]);
          if (replaceSessionDuringModes) sessionToken = "session-2";
          if (abortController) abortController.abort();
        }
        return { modes: [{ id: "auto-review" }] };
      },
    },
    agents: {
      create: async () => {
        created++;
        return { id: "agent-1" };
      },
      ref: () => ({
        refresh: async () => ({
          agent: {
            id: "agent-1",
            cwd: root,
            provider: "codex",
            model: "gpt-6.3-astra",
            currentModeId: "auto-review",
            status: "idle",
            pendingPermissions: [],
          },
        }),
        send: async () => {
          sent++;
        },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];

  const box = new Sandbox(() => store.config, store.dir);
  const bridge = new Bridge(
    box,
    new PaseoAdapter(() => fakePaseo),
    () => sessionToken,
  );
  const task = {
    provider: "codex",
    model: "gpt-6.3-astra",
    modeId: "auto-review",
    prompt: "check",
  };

  // 1. 项目级 listModes(provider, { cwd }) 抛错时，即使全局列表包含该模式，也必须直接拒绝。
  await assert.rejects(() => bridge.spawn("test", task), /模式不可用/);
  assert.equal(created, 0);

  // 2. 项目级 listModes 返回对象含 error 字段时（即便同时带 modes），也必须直接拒绝。
  failProjectModes = false;
  errorPayloadDuringModes = true;
  await assert.rejects(() => bridge.spawn("test", task), /模式不可用/);
  assert.equal(created, 0);
  errorPayloadDuringModes = false;

  // 3. 异步查询项目模式期间请求被取消（AbortSignal），create() 前二次校验必须阻断创建。
  abortController = new AbortController();
  await assert.rejects(
    () => bridge.spawn("test", task, abortController!.signal),
    /请求已取消/,
  );
  assert.equal(created, 0);
  abortController = undefined;

  // 4. 异步查询项目模式期间旧会话被撤销并替换为新会话，旧请求仍必须失效。
  replaceSessionDuringModes = true;
  await assert.rejects(() => bridge.spawn("test", task), /授权已失效/);
  assert.equal(created, 0);
  replaceSessionDuringModes = false;

  // 5. 异步查询项目模式期间撤销白名单，create() 前二次校验必须阻断创建。
  revokeDuringModes = true;
  await assert.rejects(() => bridge.spawn("test", task), /未授权使用指定模式/);
  assert.equal(created, 0);
  revokeDuringModes = false;

  // 6. 正常创建后，若 send() 异步检查期间发生会话替换或取消，也不得写入宿主。
  saveModes(["codex/auto-review"]);
  const { agentId } = await bridge.spawn("test", task);
  assert.equal(created, 1);
  const sendAbort = new AbortController();
  sendAbort.abort();
  await assert.rejects(
    () => bridge.send(agentId, "follow-up", sendAbort.signal),
    /请求已取消/,
  );
  assert.equal(sent, 0);
  const pendingSend = bridge.send(agentId, "follow-up");
  sessionToken = "session-3";
  await assert.rejects(() => pendingSend, /授权已失效/);
  assert.equal(sent, 0);
});

test("跨 HTTP 请求的 MCP notifications/cancelled、批次隔离与 OAuth 刷新/撤销取消链路", async (t) => {
  const root = fs.mkdtempSync(path.resolve(".integration-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const store = new Store(path.join(root, "private"));
  const portProbe = createServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const addr = portProbe.address();
  assert.ok(addr && typeof addr !== "string");
  portProbe.close();
  await once(portProbe, "close");

  store.save(
    store.validate({
      server: {
        ...store.config.server,
        proxyPort: addr.port,
        publicOrigin: origin,
      },
      projects: [
        {
          id: "test",
          name: "test",
          rootPath: repo,
          allowedProviders: ["mock"],
          allowedModes: ["auto-review"],
          permissions: { allowAgentOrchestration: true },
        },
      ],
      webFirst: false,
    }),
  );

  const defer = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  let spawnEntered = defer();
  let spawnReleased = defer();
  let spawnFinished = defer();
  let listGate:
    | {
        entered: ReturnType<typeof defer>;
        released: ReturnType<typeof defer>;
        finished: ReturnType<typeof defer>;
      }
    | undefined;
  let listCompleted = 0;
  let hostWrites = 0;
  let beforeCreateError: unknown;
  const resetSpawnGates = () => {
    spawnEntered = defer();
    spawnReleased = defer();
    spawnFinished = defer();
    beforeCreateError = undefined;
  };
  class SlowMockAdapter extends MockAdapter {
    override async list() {
      const gate = listGate;
      if (gate) {
        gate.entered.resolve();
        await gate.released.promise;
        listCompleted++;
        gate.finished.resolve();
      }
      return super.list();
    }
    override async spawn(
      cwd: string,
      task: Parameters<MockAdapter["spawn"]>[1],
      beforeCreate?: () => void,
    ) {
      spawnEntered.resolve();
      await spawnReleased.promise;
      try {
        beforeCreate?.();
      } catch (err) {
        beforeCreateError = err;
        throw err;
      } finally {
        spawnFinished.resolve();
      }
      hostWrites++;
      return super.spawn(cwd, task, beforeCreate);
    }
  }
  const gateway = new Gateway(store, new SlowMockAdapter());
  t.after(async () => {
    spawnReleased.resolve();
    listGate?.released.resolve();
    await gateway.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await gateway.start();

  const { send, authorize } = oauthClient(addr.port, gateway);
  const auth1 = await authorize();
  const postMcp = (
    payload: object,
    token = auth1.access_token,
    accept = "application/json, text/event-stream",
  ) =>
    send("/mcp", payload, {
      Authorization: "Bearer " + token,
      Accept: accept,
    });
  const spawnCallPayload = (id: string | number) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "paseo_spawn_agent",
      arguments: {
        projectId: "test",
        provider: "mock",
        modeId: "auto-review",
        prompt: "slow task",
      },
    },
  });
  const waitWithTimeout = async <T>(p: Promise<T>, label: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(label + "超时")), 5000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const sameId = {
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "paseo_list_providers", arguments: {} },
  };
  const pending = [];
  const gates = [];
  for (let i = 0; i < 2; i++) {
    listGate = { entered: defer(), released: defer(), finished: defer() };
    gates.push(listGate);
    pending.push(postMcp(sameId));
    await waitWithTimeout(listGate.entered.promise, "同号请求");
  }
  await postMcp({
    jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 },
  });
  for (const gate of gates) gate.released.resolve();
  for (const result of await waitWithTimeout(Promise.all(pending), "同号收尾"))
    assert.match(result.body, /"id":7/);
  listGate = undefined;
  listCompleted = 0;

  // 1. 不合规 Accept 头（HTTP 406）的取消通知不得提前取消目标请求；合规取消通知应取消目标且零写入。
  const req1 = postMcp(spawnCallPayload("req-cancel-1"));
  await waitWithTimeout(
    Promise.race([
      spawnEntered.promise,
      req1.then((res) => {
        throw new Error(`tools/call 提前结束: HTTP ${res.status} ${res.body}`);
      }),
    ]),
    "等待进入 spawn #1",
  );
  const badCancel = await postMcp(
    {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "req-cancel-1", reason: "invalid accept" },
    },
    auth1.access_token,
    "text/plain",
  );
  assert.equal(badCancel.status, 406);
  const goodCancel = await postMcp({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: "req-cancel-1", reason: "user cancelled" },
  });
  assert.ok(goodCancel.status >= 200 && goodCancel.status < 300);
  spawnReleased.resolve();
  await waitWithTimeout(
    Promise.all([req1.catch(() => undefined), spawnFinished.promise]),
    "等待取消后收尾 #1",
  );
  assert.match(String(beforeCreateError), /请求已取消/);
  assert.equal(hostWrites, 0);

  // 2. 同一 HTTP 批次中仅取消第一个调用，不得误杀同批次第二个调用；
  //    同时验证不合规 Accept、带 id 的取消请求和非法 reason 类型均不会触发取消，且批次 HTTP 响应在限时内正常结束。
  resetSpawnGates();
  listGate = { entered: defer(), released: defer(), finished: defer() };
  const batchReq = postMcp([
    spawnCallPayload("req-batch-1"),
    {
      jsonrpc: "2.0",
      id: "req-batch-2",
      method: "tools/call",
      params: { name: "paseo_list_providers", arguments: {} },
    },
  ]);
  await waitWithTimeout(
    Promise.all([spawnEntered.promise, listGate.entered.promise]),
    "等待批次两个调用同时进入",
  );
  const badAcceptCancel = await postMcp(
    {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "req-batch-2", reason: "invalid accept" },
    },
    auth1.access_token,
    "text/plain",
  );
  assert.equal(badAcceptCancel.status, 406);
  const badIdCancel = await postMcp({
    jsonrpc: "2.0",
    id: "cancel-with-id",
    method: "notifications/cancelled",
    params: { requestId: "req-batch-2", reason: "must not be request" },
  });
  assert.match(badIdCancel.body, /-32601/);
  const badReasonCancel = await postMcp({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: "req-batch-2", reason: 123 },
  });
  assert.ok(badReasonCancel.status >= 200 && badReasonCancel.status < 500);
  const batchCancel = await postMcp({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: "req-batch-1", reason: "cancel first only" },
  });
  assert.ok(batchCancel.status >= 200 && batchCancel.status < 300);
  spawnReleased.resolve();
  listGate.released.resolve();
  const [, , batchRes] = await waitWithTimeout(
    Promise.all([spawnFinished.promise, listGate.finished.promise, batchReq]),
    "等待批次两个调用与 HTTP 响应收尾",
  );
  assert.equal(batchRes.status, 200);
  assert.match(batchRes.body, /"id":"req-batch-2"/);
  assert.match(batchRes.body, /auto-review/);
  assert.match(String(beforeCreateError), /请求已取消/);
  assert.equal(hostWrites, 0);
  assert.equal(listCompleted, 1);
  listGate = undefined;

  // 2b. 同一 POST 内同时发送两个工具调用与取消通知，未取消的第二个调用结果不能丢失且 HTTP 正常收尾。
  resetSpawnGates();
  listGate = { entered: defer(), released: defer(), finished: defer() };
  const samePostBatchReq = postMcp([
    spawnCallPayload("req-same-1"),
    {
      jsonrpc: "2.0",
      id: "req-same-2",
      method: "tools/call",
      params: { name: "paseo_list_providers", arguments: {} },
    },
    {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "req-same-1", reason: "same post cancel" },
    },
  ]);
  await waitWithTimeout(listGate.entered.promise, "等待同 POST 第二个调用进入");
  spawnReleased.resolve();
  listGate.released.resolve();
  const [, samePostRes] = await waitWithTimeout(
    Promise.all([listGate.finished.promise, samePostBatchReq]),
    "等待同 POST 批次收尾",
  );
  assert.equal(samePostRes.status, 200);
  assert.match(samePostRes.body, /"id":"req-same-2"/);
  assert.doesNotMatch(samePostRes.body, /"id":"req-same-1"/);
  assert.equal(hostWrites, 0);
  listGate = undefined;

  // 2c. 同一 POST 内取消非工具请求（ping）并保留工具调用，HTTP 应在限时内正常收尾且只返回工具调用结果。
  const nonToolBatchRes = await waitWithTimeout(
    postMcp([
      { jsonrpc: "2.0", id: "ping-1", method: "ping" },
      {
        jsonrpc: "2.0",
        id: "req-after-ping",
        method: "tools/call",
        params: { name: "paseo_list_providers", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: "ping-1", reason: "cancel ping" },
      },
    ]),
    "等待非工具请求取消后的批次收尾",
  );
  assert.equal(nonToolBatchRes.status, 200);
  assert.match(nonToolBatchRes.body, /"id":"req-after-ping"/);
  assert.doesNotMatch(nonToolBatchRes.body, /"id":"ping-1"/);

  // 2d. 请求 ID 为 0 或空字符串 "" 时，跨 POST 取消后不得返回该请求的响应且零宿主写入。
  for (const falsyId of [0, ""] as const) {
    resetSpawnGates();
    const falsyReq = postMcp(spawnCallPayload(falsyId));
    await waitWithTimeout(spawnEntered.promise, `等待进入 falsy id (${String(falsyId)})`);
    const falsyCancel = await postMcp({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: falsyId, reason: "cancel falsy id" },
    });
    assert.ok(falsyCancel.status >= 200 && falsyCancel.status < 300);
    spawnReleased.resolve();
    const [falsyRes] = await waitWithTimeout(
      Promise.all([falsyReq, spawnFinished.promise]),
      `等待 falsy id (${String(falsyId)}) 取消收尾`,
    );
    assert.equal(falsyRes.status, 200);
    assert.doesNotMatch(
      falsyRes.body,
      new RegExp(`"id":${JSON.stringify(falsyId)}`),
    );
    assert.match(String(beforeCreateError), /请求已取消/);
    assert.equal(hostWrites, 0);
  }

  // 3. OAuth /token 刷新替换旧会话时，必须联动取消旧会话的在途请求。
  resetSpawnGates();
  const reqRefresh = postMcp(spawnCallPayload("req-refresh-1"));
  await waitWithTimeout(spawnEntered.promise, "等待进入 spawn #3");
  const refreshed = await send(
    "/token",
    new URLSearchParams({
      client_id: auth1.client_id,
      client_secret: auth1.client_secret,
      grant_type: "refresh_token",
      refresh_token: auth1.refresh_token,
      resource,
    }),
  );
  assert.equal(refreshed.status, 200);
  const refreshedToken = JSON.parse(refreshed.body).access_token as string;
  spawnReleased.resolve();
  await waitWithTimeout(
    Promise.all([reqRefresh.catch(() => undefined), spawnFinished.promise]),
    "等待刷新后旧请求收尾",
  );
  assert.match(String(beforeCreateError), /请求已取消|授权已失效/);
  assert.equal(hostWrites, 0);

  // 4. OAuth /revoke 撤销新令牌时，必须联动取消该会话的在途请求。
  resetSpawnGates();
  const reqRevoke = postMcp(spawnCallPayload("req-revoke-1"), refreshedToken);
  await waitWithTimeout(spawnEntered.promise, "等待进入 spawn #4");
  const revoked = await send(
    "/revoke",
    new URLSearchParams({
      client_id: auth1.client_id,
      client_secret: auth1.client_secret,
      token: refreshedToken,
    }),
  );
  assert.equal(revoked.status, 200);
  spawnReleased.resolve();
  await waitWithTimeout(
    Promise.all([reqRevoke.catch(() => undefined), spawnFinished.promise]),
    "等待撤销后旧请求收尾",
  );
  assert.match(String(beforeCreateError), /请求已取消|授权已失效/);
  assert.equal(hostWrites, 0);
});
