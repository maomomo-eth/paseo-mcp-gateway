import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { Sandbox } from "../src/server/sandbox";
import { storageUsage } from "../src/server/storage-usage";
import { Tasks } from "../src/server/tasks";
import { workspaceId } from "../src/server/workspaces";
import { configSchema } from "../src/shared/types";

function fixture(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gateway-usage-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "main repo");
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: root, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
  });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a"), "abc", "utf8");
  git("add", "a");
  git("-c", "user.name=Example", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
  const config = configSchema.parse({
    server: {},
    worktreeRoot: path.join(dir, "managed"),
    globalRules: { denyGlobs: ["private/**"] },
    projects: [{
      id: "p", name: "Example", rootPath: root, denyGlobs: ["local/**"],
      permissions: { fsRead: true, gitRead: true, allowWorktreeAccess: true },
    }],
  });
  const box = new Sandbox(() => config, path.join(dir, "data"));
  const tasks = new Tasks(box);
  const tools = new Map<string, (input: unknown) => unknown>();
  tasks.register((name, _, shape, fn) => {
    const schema = z.strictObject(shape);
    tools.set(name, input => fn(schema.parse(input), new AbortController().signal));
  });
  function task(workspaceId?: string, closed = false) {
    const { taskId } = tools.get("task_create")!({
      projectId: "p", goal: "example", workspaceId,
    }) as { taskId: string };
    if (closed) tools.get("task_close")!({ projectId: "p", taskId });
  }
  const id = (location: string) => workspaceId("p", root, location);
  return { dir, root, git, config, box, tasks, task, id };
}

test("按登记统计主树、分支和无任务的分离工作树，不计 .git 或返回路径", async t => {
  const { dir, root, git, box, tasks, task, id } = fixture(t);
  const linked = path.join(dir, "linked");
  const detached = path.join(dir, "detached");
  git("worktree", "add", "-q", "-b", "feature/a", linked);
  git("worktree", "add", "-q", "--detach", detached);
  fs.mkdirSync(path.join(linked, "sub"));
  fs.writeFileSync(path.join(linked, "sub", "b"), "测试", "utf8");
  fs.writeFileSync(path.join(root, ".git", "extra"), "ignored", "utf8");
  task();
  task(id(root), true);
  task(id(linked), true);
  task(id(linked));
  task(id(linked));
  const rows = await storageUsage(box, tasks);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.find(r => r.main), {
    projectId: "p", workspaceId: id(root), main: true, branch: "main",
    bytes: 3, partial: false, openTasks: 1, closedTasks: 1,
  });
  assert.deepEqual(rows.find(r => r.workspaceId === id(linked)), {
    projectId: "p", workspaceId: id(linked), main: false, branch: "feature/a",
    bytes: 9, partial: false, openTasks: 2, closedTasks: 1,
  });
  assert.deepEqual(rows.find(r => r.workspaceId === id(detached)), {
    projectId: "p", workspaceId: id(detached), main: false, branch: null,
    bytes: 3, partial: false, openTasks: 0, closedTasks: 0,
  });
});

test("跳过黑名单、软硬链接，损坏或指向路径的 HEAD 不泄露内容", async t => {
  const { dir, root, box, tasks } = fixture(t);
  for (const sub of ["private", "local", "node_modules"]) {
    fs.mkdirSync(path.join(root, sub));
    fs.writeFileSync(path.join(root, sub, "b"), "excluded", "utf8");
  }
  const outside = path.join(dir, "outside");
  fs.writeFileSync(outside, "excluded", "utf8");
  fs.linkSync(outside, path.join(root, "hard"));
  fs.symlinkSync(outside, path.join(root, "soft"));
  fs.symlinkSync(dir, path.join(root, "cycle"), "dir");
  const head = path.join(root, ".git", "HEAD");
  fs.writeFileSync(head, "ref: refs/heads/" + outside + "\n", "utf8");
  const [row] = await storageUsage(box, tasks);
  assert.equal(row.bytes, 3);
  assert.equal(row.partial, true);
  assert.equal(row.branch, null);
  fs.unlinkSync(head);
  fs.writeFileSync(outside, "ref: refs/heads/external\n", "utf8");
  fs.symlinkSync(outside, head);
  assert.equal((await storageUsage(box, tasks))[0].branch, null);
});

test("仅展示有读取授权的仓库，附加树还须授权、双向登记且不与其他项目重叠", async t => {
  const { dir, root, git, box, tasks, config, id } = fixture(t);
  const linked = path.join(dir, "linked");
  git("worktree", "add", "-q", "-b", "feature", linked);
  const project = config.projects[0];
  const ids = async () => (await storageUsage(box, tasks)).map(row => row.workspaceId);
  project.permissions.fsRead = false;
  assert.deepEqual(await ids(), []);
  project.permissions.fsRead = true;
  project.permissions.gitRead = false;
  assert.deepEqual(await ids(), []);
  project.permissions.gitRead = true;
  project.permissions.allowWorktreeAccess = false;
  assert.deepEqual(await ids(), [id(root)]);
  project.permissions.allowWorktreeAccess = true;
  config.projects.push({ ...project, id: "other", rootPath: linked });
  assert.deepEqual(await ids(), [id(root)]);
  config.projects.pop();
  assert.deepEqual(await ids(), [id(root), id(linked)]);
  fs.writeFileSync(path.join(linked, ".git"), "gitdir: invalid\n", "utf8");
  assert.deepEqual(await ids(), [id(root)]);
});

test("异步扫描过程中撤销授权后不返回统计", async t => {
  const { box, tasks, config } = fixture(t);
  const result = storageUsage(box, tasks);
  config.projects[0].permissions.fsRead = false;
  assert.deepEqual(await result, []);
});

test("扫描后续项目时撤销前一个项目的读取权限，返回前重新过滤", async t => {
  const { dir, git, box, tasks, config } = fixture(t);
  const second = path.join(dir, "second");
  git("init", "-q", "-b", "main", second);
  fs.writeFileSync(path.join(second, "b"), "hello", "utf8");
  const first = config.projects[0];
  config.projects.push({
    ...first, id: "other", rootPath: second, permissions: { ...first.permissions },
  });
  const validate = box.validatePath.bind(box);
  t.mock.method(box, "validatePath", (...args: Parameters<typeof validate>) => {
    if (args[0] === "other") first.permissions.fsRead = false;
    return validate(...args);
  });
  const rows = await storageUsage(box, tasks);
  assert.deepEqual(rows.map(row => [row.projectId, row.bytes]), [["other", 5]]);
});

test("耗时超出预算时仍保留工作树和任务数，标记不完整", async t => {
  const { box, tasks, task } = fixture(t);
  task();
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const result = storageUsage(box, tasks);
  now = 60_000;
  const [row] = await result;
  assert.equal(row.partial, true);
  assert.equal(row.bytes, 0);
  assert.equal(row.openTasks, 1);
});
