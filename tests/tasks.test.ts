import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import type { Register } from "../src/server/mcp-server";
import { Denied, Sandbox } from "../src/server/sandbox";
import { Tasks } from "../src/server/tasks";
import { workspaceId } from "../src/server/workspaces";
import { closeTask, configSchema, taskBoard } from "../src/shared/types";

function setup(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tasks-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "project");
  const other = path.join(dir, "other");
  fs.mkdirSync(root);
  fs.mkdirSync(other);
  const config = configSchema.parse({
    server: {},
    projects: [
      {
        id: "p", name: "example", rootPath: root,
        permissions: { fsRead: true, fsWrite: true, gitRead: true, allowWorktreeAccess: true },
      },
      { id: "q", name: "other", rootPath: other, permissions: { fsRead: true } },
    ],
  });
  const box = new Sandbox(() => config, path.join(dir, "data"));
  const tasks = new Tasks(box);
  const tools = new Map<string, (args: unknown) => unknown>();
  const add: Register = (name, _, shape, fn) => {
    const schema = z.strictObject(shape);
    z.toJSONSchema(schema, { io: "input", target: "draft-7" });
    tools.set(name, (args) => fn(schema.parse(args), new AbortController().signal));
  };
  tasks.register(add);
  const call = (tool: string, args: Record<string, unknown> = {}) =>
    tools.get(tool)!({ projectId: "p", ...args });
  type View = ReturnType<Tasks["board"]>[number];
  const create = (goal: string, workspaceId?: string) =>
    call("task_create", { goal, workspaceId }) as View;
  const file = path.join(box.dataDir, "tasks.json");
  return { box, tasks, call, create, root, other, file, dir, config };
}

function setupLinked(t: TestContext) {
  const base = setup(t);
  const { dir, root, config, create } = base;
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: root, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, ".gitignore"), "*.local\n", "utf8");
  git("add", ".gitignore");
  git("-c", "user.name=Example", "-c", "user.email=test@example.com", "commit", "-qm", "base");
  const linked = path.join(dir, "linked worktree");
  git("worktree", "add", "-q", "-b", "feature", linked);
  const permissions = config.projects[0].permissions;
  permissions.gitWrite = permissions.fsDelete = true;
  const id = workspaceId("p", root, linked);
  const { projectId, taskId, updatedAt, status } = create("关联工作树", id);
  const input = closeTask.input.parse({ projectId, taskId, updatedAt, status, workspaceId: id, cleanup: true });
  return { ...base, linked, input, git, permissions };
}

test("面板关闭并清理只移除关联工作树，保留分支和授权历史", async (t) => {
  const { tasks, box, input, linked, root, git, permissions, create } = setupLinked(t);
  tasks.claim("p", linked, input.taskId);
  assert.equal(taskBoard.output.parse(tasks.panelBoard())[0].linkedPath, linked);
  const pending = tasks.closeFromPanel(input);
  assert.throws(() => create("并发创建", input.workspaceId), /清理/);
  await assert.rejects(tasks.closeFromPanel(input), /写入或验证/);
  assert.deepEqual(await pending, { cleaned: true });
  assert.ok(!fs.existsSync(linked));
  assert.ok(fs.existsSync(root));
  assert.equal(git("rev-parse", "feature"), git("rev-parse", "HEAD"));
  const [closed] = taskBoard.output.parse(new Tasks(box).panelBoard());
  assert.equal(closed.status, "closed");
  assert.equal(closed.leaseUntil, 0);
  assert.equal(closed.workspaceCleaned, true);
  assert.equal(closed.linkedPath, undefined);
  await assert.rejects(tasks.closeFromPanel(input), Denied);
  permissions.allowWorktreeAccess = false;
  assert.deepEqual(tasks.panelBoard(), []);
});

test("面板可仅关闭再清理；拒绝误删主工作区、共享工作树和过期请求", async (t) => {
  const { tasks, root, create, linked, input, call } = setupLinked(t);
  const main = create("主工作区", workspaceId("p", root, root));
  await assert.rejects(tasks.closeFromPanel({ ...main, cleanup: true }), /主工作区/);
  assert.equal(taskBoard.output.parse(tasks.panelBoard())[0].linkedPath, undefined);
  await assert.rejects(tasks.closeFromPanel({ ...input, updatedAt: 0 }), /重新确认/);
  const other = create("共用", input.workspaceId);
  await assert.rejects(tasks.closeFromPanel(input), /其他进行中的任务/);
  await tasks.closeFromPanel({ ...input, cleanup: false });
  assert.ok(fs.existsSync(linked));
  call("task_close", { taskId: other.taskId });
  const closed = tasks.board().find(t => t.taskId === input.taskId)!;
  await tasks.closeFromPanel({ ...closed, cleanup: true });
  assert.equal(tasks.board().filter(t => t.workspaceCleaned).length, 2);
});

test("从已关闭任务确认删除整个工作树，一并关闭列出的任务并保留分支和其他工作树", async (t) => {
  const { tasks, input, linked, root, dir, git, create, box } = setupLinked(t);
  const sibling = path.join(dir, "sibling");
  git("worktree", "add", "-q", "-b", "sibling", sibling);
  const untouched = create("其他工作树", workspaceId("p", root, sibling));
  await tasks.closeFromPanel({ ...input, cleanup: false });
  const closed = tasks.board().find(t => t.taskId === input.taskId)!;
  const other = create("共用工作树", input.workspaceId);
  git("-C", linked, "-c", "user.name=Example", "-c", "user.email=test@example.com",
    "commit", "-qm", "work", "--allow-empty");
  const head = git("rev-parse", "feature");
  fs.appendFileSync(path.join(linked, ".gitignore"), "extra\n");
  for (const file of ["staged", "untracked", "ignored.local"])
    fs.writeFileSync(path.join(linked, file), "changed");
  git("-C", linked, "add", "staged");
  const request = closeTask.input.parse({
    ...input, status: closed.status, updatedAt: closed.updatedAt,
    deletion: { discardChanges: true, otherOpenTasks: [
      { taskId: other.taskId, updatedAt: other.updatedAt },
    ] },
  });
  assert.deepEqual(await tasks.closeFromPanel(request), { cleaned: true });
  assert.ok(!fs.existsSync(linked));
  assert.equal(git("rev-parse", "feature"), head);
  assert.equal(git("status", "--porcelain"), "");
  assert.ok(fs.existsSync(path.join(sibling, ".gitignore")));
  const board = new Tasks(box).panelBoard();
  assert.equal(board.length, 3);
  assert.equal(board.find(t => t.taskId === untouched.taskId)?.status, "open");
  for (const task of board.filter(t => t.workspaceId === input.workspaceId)) {
    assert.equal(task.status, "closed");
    assert.equal(task.leaseUntil, 0);
    assert.equal(task.workspaceCleaned, true);
  }
});

test("删除确认不会覆盖新增或已变化的共享任务，也不能绕过权限、检查和工作树锁", async (t) => {
  const { tasks, input, linked, git, create, permissions, root } = setupLinked(t);
  const deletion = { discardChanges: true, otherOpenTasks: [] } as const;
  const request = closeTask.input.parse({ ...input, deletion });
  const main = create("主工作区", workspaceId("p", root, root));
  await assert.rejects(tasks.closeFromPanel({ ...main, cleanup: true, deletion: request.deletion }), /主工作区/);
  permissions.fsDelete = false;
  await assert.rejects(tasks.closeFromPanel(request), Denied);
  permissions.fsDelete = true;
  await assert.rejects(tasks.closeFromPanel(request, () => true), /运行中的检查/);
  git("worktree", "lock", linked);
  await assert.rejects(tasks.closeFromPanel(request), /锁定/);
  git("worktree", "unlock", linked);
  const other = create("新增任务", input.workspaceId);
  await assert.rejects(tasks.closeFromPanel(request), /关联任务已变化/);
  request.deletion!.otherOpenTasks.push({ taskId: other.taskId, updatedAt: 0 });
  await assert.rejects(tasks.closeFromPanel(request), /关联任务已变化/);
  assert.ok(tasks.board().every(t => t.status === "open"));
  assert.ok(fs.existsSync(linked));
});

test("删除工作树时保护嵌套的其他工作树", async (t) => {
  const { tasks, input, linked, git } = setupLinked(t);
  const nested = path.join(linked, "nested");
  git("worktree", "add", "-q", "-b", "nested", nested);
  await assert.rejects(tasks.closeFromPanel({
    ...input, deletion: { discardChanges: true, otherOpenTasks: [] },
  }), /目录中还有其他工作树/);
  assert.ok(fs.existsSync(path.join(nested, ".gitignore")));
});

test("面板清理与巡检一致，拒绝后台检查和未合入主工作树的提交", async (t) => {
  const { tasks, input, linked, git } = setupLinked(t);
  await assert.rejects(tasks.closeFromPanel(input, root => root === linked), /运行中的检查/);
  git("-C", linked, "-c", "user.name=Example", "-c", "user.email=test@example.com",
    "commit", "-qm", "work", "--allow-empty");
  await assert.rejects(tasks.closeFromPanel(input), /尚未包含的提交/);
  assert.equal(tasks.board()[0].status, "open");
  assert.ok(fs.existsSync(linked));
});

test("清理遇到撤权、事务、锁定、忽略文件或未提交修改时保留任务和目录", async (t) => {
  const { tasks, input, linked, permissions, git } = setupLinked(t);
  const run = () => tasks.closeFromPanel(input);
  for (const key of ["gitRead", "gitWrite", "fsDelete", "allowWorktreeAccess"] as const) {
    permissions[key] = false;
    await assert.rejects(run(), Denied);
    permissions[key] = true;
  }
  const release = tasks.holdLease("p", linked);
  await assert.rejects(run(), /验证/);
  release();
  git("worktree", "lock", linked);
  await assert.rejects(run(), /锁定/);
  git("worktree", "unlock", linked);
  git("-C", linked, "update-index", "--assume-unchanged", ".gitignore");
  await assert.rejects(run(), /跳过检查/);
  git("-C", linked, "update-index", "--no-assume-unchanged", ".gitignore");
  fs.writeFileSync(path.join(linked, "example.local"), "example", "utf8");
  await assert.rejects(run(), /被忽略/);
  fs.renameSync(path.join(linked, "example.local"), path.join(linked, "file"));
  await assert.rejects(run(), /未跟踪/);
  git("-C", linked, "add", "file");
  await assert.rejects(run(), /未提交/);
  assert.equal(tasks.board()[0].status, "open");
  assert.equal(fs.readFileSync(path.join(linked, "file"), "utf8"), "example");
});

test("检查回执区分运行中、失败和已回滚写入", (t) => {
  const { tasks, create } = setup(t);
  const { taskId } = create("验证");
  tasks.record(taskId, "project_run_check", {}, true, { status: "running" });
  assert.equal(tasks.board()[0].lastCheck, "running");
  tasks.record(taskId, "apply_and_verify", { operations: [{ path: "x" }] }, true,
    { status: "failed", apply: { rolledBack: true } });
  const result = tasks.board()[0];
  assert.equal(result.lastCheck, "failed");
  assert.equal(result.stats.writes, 0);
  assert.deepEqual(result.changedFiles, []);
  const args = { operations: [{ path: "x" }] };
  const passed = { status: "passed", apply: { rolledBack: false } };
  tasks.record(taskId, "apply_and_verify", args, true, passed);
  tasks.record(taskId, "apply_and_verify", args, true, { ...passed, deduplicated: true });
  assert.equal(tasks.board()[0].stats.writes, 1);
});

test("持久任务生命周期、统计和项目隔离", (t) => {
  const { tasks, box, create, call, root, config, other } = setup(t);
  assert.throws(() => create(" "), z.ZodError);
  assert.throws(() => create("x".repeat(241)), z.ZodError);
  const task = create("修订示例");
  const { taskId } = task;
  assert.equal(task.baseline, null);
  assert.equal(tasks.resolve("p", taskId), undefined);
  assert.throws(() => tasks.resolve("p", taskId, "other"), Denied);
  assert.throws(() => tasks.resolve("q", taskId), Denied);
  assert.throws(() => call("task_close", { projectId: "q", taskId }), Denied);
  assert.throws(() => call("task_update", { taskId }), Denied);
  call("task_update", { taskId, summary: "已预检" });
  const resumed = call("task_resume", { taskId });
  assert.deepEqual(new Tasks(box).board(), [resumed]);
  assert.equal(tasks.board()[0].summary, "已预检");
  assert.deepEqual(tasks.board("q"), []);
  config.projects[0].rootPath = other;
  assert.deepEqual(tasks.board(), []);
  assert.throws(() => tasks.resolve("p", taskId), Denied);
  config.projects[0].rootPath = root;
  call("task_close", { taskId, summary: "完成" });
  assert.throws(() => call("task_resume", { taskId }), Denied);
  assert.throws(() => tasks.resolve("p", taskId), Denied);
  assert.throws(() => tasks.claim("p", root, taskId), Denied);
  const closed = new Tasks(box).board();
  assert.equal(closed[0].summary, "完成");
  assert.deepEqual(call("task_board"), {
    tasks: closed, stats: { total: 1, open: 0, closed: 1 },
  });
});

test("同根一写多读，匿名不可抢占，续约、过期和关闭释放", (t) => {
  const { root, other, tasks, call, create, box } = setup(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const a = create("任务 A").taskId;
  const b = create("任务 B").taskId;
  tasks.claim("p", root);
  tasks.claim("p", root, a);
  assert.equal(tasks.resolve("p", b), undefined);
  assert.throws(() => tasks.claim("p", root, b), /写租约/);
  assert.throws(() => tasks.claim("p", other, a), Denied);
  assert.throws(() => new Tasks(box).claim("p", root), /写租约/);
  now += 50_000;
  tasks.claim("p", root, a);
  now += 15_000;
  assert.throws(() => tasks.claim("p", root), /写租约/);
  now += 45_000;
  tasks.claim("p", root, b);
  call("task_close", { taskId: b });
  tasks.claim("p", root);
  tasks.claim("p", root, a);
});

test("工作树基线、独立租约与授权复核", (t) => {
  const { tasks, create, box, root, dir, config } = setup(t);
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: root, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Example");
  git("config", "user.email", "test@example.com");
  git("commit", "-qm", "base", "--allow-empty");
  const linked = path.join(dir, "linked");
  const head = git("rev-parse", "HEAD");
  git("worktree", "add", "-q", "--detach", linked);
  git("commit", "-qm", "next", "--allow-empty");
  const id = workspaceId("p", root, linked);
  const task = create("工作树任务", id);
  assert.equal(task.baseline, head);
  assert.equal(tasks.resolve("p", task.taskId), id);
  assert.equal(tasks.resolve("p", undefined, id), id);
  assert.throws(() => tasks.resolve("p", task.taskId, "other"), Denied);
  tasks.claim("p", root, create("主目录").taskId);
  tasks.claim("p", linked, task.taskId);
  assert.throws(() => tasks.claim("p", linked), Denied);
  config.projects[0].permissions.gitRead = false;
  assert.ok(tasks.board().every((t) => t.baseline === null));
  config.projects[0].permissions.allowWorktreeAccess = false;
  assert.throws(() => tasks.resolve("p", task.taskId), Denied);
  assert.equal(new Tasks(box).board().length, 1);
});

test("只保存去重且有限的相对路径，不落盘正文、补丁或提示词", (t) => {
  const { tasks, create, root, file, box, config } = setup(t);
  const { taskId } = create("检查变更");
  const marker = randomUUID();
  const record = (tool: string, args: Record<string, unknown>, ok = true) =>
    tasks.record(taskId, tool, { projectId: "p", ...args }, ok);
  record("fs_write_file", { path: path.join(root, "a"), content: marker });
  record("fs_move_file", { fromPath: "a", toPath: "b" });
  record("fs_batch_edit", { operations: [
    { path: "c", edits: [{ oldText: marker, newText: marker }] },
    { path: ".env" }, { path: "../outside" }, { path: "d", content: marker },
  ] });
  record("apply_patch", { patch: "--- a/e\n+++ b/e\n@@ -1 +1 @@\n-old\n+" + marker + "\n" });
  record("git_commit", { files: ["d", "f"], message: marker });
  record("fs_batch_edit", { dryRun: true, operations: [{ path: "dry" }] });
  record("fs_read_file", { path: "read", prompt: marker });
  record("fs_write_file", { path: "failed", content: marker }, false);
  record("paseo_spawn_agent", { prompt: marker });
  record("project_run_check", { output: marker }, false);
  const [view] = new Tasks(box).board();
  assert.deepEqual(view.changedFiles, ["a", "b", "c", "d", "e", "f"]);
  assert.deepEqual(view.stats, { calls: 10, failed: 2, writes: 5 });
  assert.equal(view.agentCalls, 1);
  assert.equal(view.lastCheck, "failed");
  const raw = fs.readFileSync(file, "utf8");
  for (const value of [marker, root, ".env", "outside", "prompt", "content"])
    assert.ok(!raw.includes(value));
  if (process.platform !== "win32")
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  config.projects[0].denyGlobs.push("b");
  assert.ok(!tasks.board()[0].changedFiles.includes("b"));
  record("git_add", { files: Array.from({ length: 200 }, (_, i) => "f" + i) });
  assert.equal(tasks.board()[0].changedFiles.length, 100);
});

test("损坏的任务存储不会被覆盖", (t) => {
  const { file, create, box } = setup(t);
  create("示例");
  fs.writeFileSync(file, "invalid", "utf8");
  assert.throws(() => new Tasks(box), Denied);
  assert.equal(fs.readFileSync(file, "utf8"), "invalid");
});
