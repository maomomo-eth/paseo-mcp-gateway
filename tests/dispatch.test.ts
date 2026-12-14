import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { configSchema } from "../src/shared/types";
import type { Register } from "../src/server/mcp-server";
import { Bridge, type PaseoHostAdapter } from "../src/server/paseo-bridge";
import { Denied, Sandbox } from "../src/server/sandbox";
import { Tasks } from "../src/server/tasks";
import { agentTools } from "../src/server/tools/agent-tools";
import { workspaceId } from "../src/server/workspaces";

function setup(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = configSchema.parse({
    server: {}, webFirst: false,
    projects: ["a", "b"].map((id) => ({
      id, name: id, rootPath: path.join(dir, id),
      allowedProviders: ["mock"],
      permissions: { fsRead: true, allowAgentOrchestration: true, allowWorktreeAccess: true },
    })),
  });
  for (const p of config.projects) fs.mkdirSync(p.rootPath);
  const root = config.projects[0].rootPath;
  const box = new Sandbox(() => config, path.join(dir, "data"));
  fs.mkdirSync(box.dataDir);
  const tasks = new Tasks(box);
  const calls: { cwd: string; prompt: string }[] = [];
  const sent: string[] = [];
  const state = {
    busy: false, session: "test" as string | undefined, workspace: root,
    before: async () => {}, refresh: async () => {},
  };
  const host: PaseoHostAdapter = {
    list: async () => [], listAgents: async () => [], listWorkspaces: async () => [],
    output: async () => "",
    async spawn(root, task, check) {
      await state.before();
      const cwd = task.workspaceId ? state.workspace : root;
      check?.(task.workspaceId ? {
        workspaceId: "host", projectRootPath: root, cwd, kind: "directory", status: "done",
      } : undefined);
      return String(calls.push({ cwd, prompt: task.prompt }));
    },
    async describe(agentId) {
      await state.refresh();
      const agent = calls[Number(agentId) - 1];
      return agent ? {
        agentId, cwd: agent.cwd, provider: "mock", model: null,
        modeId: null, status: state.busy ? "running" : "idle",
      } : null;
    },
    async send(_, prompt) { sent.push(prompt); },
  };
  const restart = () => new Bridge(box, host, () => state.session, tasks);
  const bridge = restart();
  const tools = new Map<string, (args: unknown) => unknown>();
  const add: Register = (name, _, shape, fn) => {
    const schema = z.strictObject(shape);
    tools.set(name, (args) => fn(schema.parse(args), new AbortController().signal));
  };
  tasks.register(add);
  agentTools(add, bridge);
  const call = async (name: string, args: object) => tools.get(name)!(args);
  const create = (workspaceId?: string) => (tools.get("task_create")!({
    projectId: "a", goal: "目标", summary: "摘要", workspaceId,
  }) as { taskId: string }).taskId;
  const spawn = (operationId: string, projectId = "a", timeoutMs = 2000) =>
    bridge.spawn(projectId, { provider: "mock", prompt: operationId, operationId, timeoutMs });
  return { root, dir, box, config, state, calls, sent, bridge, restart, call, create, spawn };
}

test("创建与追加的并发重试和重启去重，不保存提示词", async (t) => {
  const { box, create, call, calls, sent, restart } = setup(t);
  const taskId = create();
  const args = {
    taskId, projectId: "a", provider: "mock", prompt: "启动正文", operationId: "first",
  };
  const spawn = () => call("paseo_spawn_agent", args);
  const [first, second] = await Promise.all([spawn(), spawn()]);
  assert.deepEqual(first, second);
  const send = { agentId: "1", taskId, operationId: "next", prompt: "追加正文" };
  await Promise.all([1, 2].map(() => call("paseo_send_prompt", send)));
  const bridge = restart();
  assert.deepEqual(await bridge.spawn("a", args), first);
  await bridge.send("1", send.prompt, undefined, send);
  assert.equal(calls.length, 1);
  assert.deepEqual(sent, [send.prompt]);
  await assert.rejects(bridge.spawn("a", { ...args, prompt: "其他" }), Denied);
  await assert.rejects(bridge.send("1", "其他", undefined, send), Denied);
  await assert.rejects(bridge.send("1", "其他", undefined, { taskId: create() }), Denied);
  assert.doesNotMatch(fs.readFileSync(path.join(box.dataDir, "agents.json"), "utf8"), /正文/);
  await call("task_close", { projectId: "a", taskId });
  await assert.rejects(bridge.send("1", "next"), Denied);
});

test("面板显式授权不需要会话，拒绝重复派发和目录漂移", async (t) => {
  const { create, calls, root, bridge, config, state, spawn } = setup(t);
  const taskId = create();
  state.session = undefined;
  config.webFirst = true;
  await assert.rejects(spawn("normal"), Denied);
  await assert.rejects(bridge.delegate("a", taskId, ""), Denied);
  await assert.rejects(bridge.delegate("b", taskId, "mock"), Denied);
  const delegate = () => bridge.delegate("a", taskId, "mock");
  await Promise.all([delegate(), delegate()]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, root);
  assert.match(calls[0].prompt, /摘要/);
  calls[0].cwd = path.join(root, "other");
  fs.mkdirSync(calls[0].cwd);
  await assert.rejects(delegate(), Denied);
  config.projects[0].permissions.allowAgentOrchestration = false;
  await assert.rejects(delegate(), Denied);
});

test("MCP 工作树 ID 与宿主工作区 ID 分离，实际目录必须相同", async (t) => {
  const { root, dir, create, state, calls, bridge, config } = setup(t);
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: root, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
  });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Example", "-c", "user.email=test@example.com",
    "commit", "--allow-empty", "-qm", "base");
  const linked = path.join(dir, "linked");
  git("worktree", "add", "-q", "--detach", linked);
  const worktreeId = workspaceId("a", root, linked);
  const taskId = create(worktreeId);
  const args = { taskId, provider: "mock", prompt: "run", workspaceId: "host" };
  await assert.rejects(bridge.spawn("a", args), Denied);
  assert.equal(calls.length, 0);
  state.workspace = linked;
  const { agentId } = await bridge.spawn("a", { ...args, worktreeId });
  assert.equal(calls[0].cwd, linked);
  calls[0].cwd = root;
  await assert.rejects(bridge.send(agentId, "next"), Denied);
  calls[0].cwd = linked;
  config.projects[0].permissions.allowWorktreeAccess = false;
  await assert.rejects(bridge.send(agentId, "next"), Denied);
});

test("排队有上限，超时、取消和网页优先模式切换不会产生延迟写入", async (t) => {
  const { state, calls, spawn, bridge, config } = setup(t);
  state.busy = true;
  config.maxConcurrentAgents = 1;
  await spawn("first");
  await assert.rejects(spawn("timeout", "a", 20), /超时/);
  const controller = new AbortController();
  const queued = Array.from({ length: 8 }, (_, i) => bridge.spawn("a", {
    provider: "mock", prompt: "wait", operationId: "op" + i,
  }, controller.signal));
  const done = Promise.allSettled(queued);
  await assert.rejects(spawn("overflow"), /队列已满/);
  controller.abort();
  assert.ok((await done).every((r) => r.status === "rejected"));
  state.busy = false;
  state.before = async () => { config.webFirst = true; };
  await assert.rejects(spawn("web"), /网页优先/);
  assert.equal(calls.length, 1);
});

test("项目轮流入场，宿主刷新期间撤权后不能追加", async (t) => {
  const { calls, sent, state, spawn, config, bridge } = setup(t);
  await Promise.all([spawn("one"), spawn("two"), spawn("three"), spawn("other", "b")]);
  assert.deepEqual(calls.map((c) => c.prompt), ["one", "other", "two", "three"]);
  state.refresh = async () => { config.webFirst = true; };
  await assert.rejects(bridge.send("1", "next"), /网页优先/);
  assert.equal(sent.length, 0);
});

test("宿主准备阶段超时释放名额，迟到的创建回调仍被拒绝", async (t) => {
  const { calls, state, spawn, config } = setup(t);
  config.maxConcurrentAgents = 1;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let finish!: () => void;
  state.before = () => new Promise<void>((resolve) => {
    finish = resolve;
    t.mock.timers.tick(26);
  });
  await assert.rejects(spawn("late", "a", 25), /超时/);
  state.before = async () => {};
  await spawn("next", "b");
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map((c) => c.prompt), ["next"]);
});
