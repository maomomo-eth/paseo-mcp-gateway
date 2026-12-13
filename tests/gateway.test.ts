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
import { Bridge, MockAdapter, PaseoAdapter } from "../src/server/paseo-bridge";
import { Sandbox } from "../src/server/sandbox";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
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
  const { tools } = await client.listTools();
  assert.equal(tools.length, 23);
  for (const name of [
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
  await t.test("工作树列表、外部 Agent 和目录隔离", async () => {
    const linked = path.join(dir, "linked repo");
    git("worktree", "add", "--quiet", "--detach", linked);
    git("worktree", "lock", "--reason", "private reason", linked);
    const { worktrees } = await call("git_worktree_list", pid);
    const head = git("rev-parse", "HEAD").trim();
    assert.deepEqual(worktrees, [
      {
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
  let revokeDuringModes = false;
  let created = 0;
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
          if (revokeDuringModes) saveModes([]);
        }
        return { modes: [{ id: "auto-review" }] };
      },
    },
    agents: {
      create: async () => {
        created++;
        return { id: "agent-1" };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];

  const box = new Sandbox(() => store.config, store.dir);
  const bridge = new Bridge(box, new PaseoAdapter(() => fakePaseo));

  // 1. 项目级 listModes(provider, { cwd }) 失败时，即使全局列表包含该模式，也必须直接拒绝。
  await assert.rejects(
    () =>
      bridge.spawn("test", {
        provider: "codex",
        model: "gpt-6.3-astra",
        modeId: "auto-review",
        prompt: "check",
      }),
    /模式不可用/,
  );
  assert.equal(created, 0);

  // 2. 异步查询项目模式期间撤销白名单，create() 前二次校验必须阻断创建。
  failProjectModes = false;
  revokeDuringModes = true;
  await assert.rejects(
    () =>
      bridge.spawn("test", {
        provider: "codex",
        model: "gpt-6.3-astra",
        modeId: "auto-review",
        prompt: "check",
      }),
    /未授权使用指定模式/,
  );
  assert.equal(created, 0);
});
