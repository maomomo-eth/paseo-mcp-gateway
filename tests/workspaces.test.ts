import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import type { Register } from "../src/server/mcp-server";
import { Denied, Sandbox } from "../src/server/sandbox";
import { Tasks } from "../src/server/tasks";
import { inspectWorktreeLifecycle } from "../src/server/workspaces";
import { fsTools } from "../src/server/tools/fs-tools";
import { gitTools } from "../src/server/tools/git-tools";
import { configSchema, idSchema } from "../src/shared/types";

function fixture(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gateway-wt-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "main repo");
  fs.mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Example");
  git("config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(root, "a"), "original", "utf8");
  git("add", "a");
  git("commit", "-qm", "initial");
  const config = configSchema.parse({
    server: {},
    globalRules: { denyGlobs: ["private/**"] },
    projects: [{
      id: "p",
      name: "example",
      rootPath: root,
      permissions: { fsRead: true, fsWrite: true, gitRead: true, gitWrite: true },
    }],
  });
  const permissions = config.projects[0].permissions;
  permissions.allowWorktreeAccess = true;
  const box = new Sandbox(() => config, path.join(dir, "data"));
  const tools = new Map<string, (input: unknown) => unknown>();
  const register: Register = (name, _, shape, fn) => {
    const schema = z.strictObject(shape);
    tools.set(name, (args) => fn(schema.parse(args), new AbortController().signal));
  };
  gitTools(register, box);
  fsTools(register, box);
  async function call(name: string, args = {}, id?: string): Promise<any> {
    return box.inWorkspace("p", id, () => tools.get(name)!({ projectId: "p", ...args }));
  }
  const create = (branchName = "feature/a") =>
    call("git_worktree_create", { branchName, fromRef: "main" });
  return { dir, root, git, config, permissions, box, call, create };
}

test("生命周期巡检区分人工候选、锁定、未合入提交和无分支工作树", async (t) => {
  const { box, create, git } = fixture(t);
  const { workspaceId, path: dir } = await create();
  const tasks = new Tasks(box);
  const inspect = async () => (await inspectWorktreeLifecycle(box, "p", tasks, {
    workspaceIds: [workspaceId],
  })).worktrees[0];
  const report = await inspectWorktreeLifecycle(box, "p", tasks);
  assert.equal(report.summary.total, 2);
  assert.equal(report.summary.manualCandidates, 1);
  assert.equal(report.worktrees.find(w => w.main)?.cleanupAdvice, "keep_main");
  assert.equal((await inspect()).cleanupAdvice, "safe_to_clean_manually");
  const release = tasks.holdLease("p", dir);
  assert.deepEqual((await inspect()).cleanupBlockers, ["active_write"]);
  release();
  git("worktree", "lock", dir);
  assert.deepEqual((await inspect()).cleanupBlockers, ["locked"]);
  git("worktree", "unlock", dir);
  fs.writeFileSync(path.join(dir, "a"), "changed", "utf8");
  git("-C", dir, "commit", "-qam", "only on feature");
  const ahead = await inspect();
  assert.equal(ahead.dirty.hasUncommitted, false);
  assert.equal(ahead.aheadOfMain, 1);
  assert.equal(ahead.cleanupAdvice, "manual_review");
  assert.deepEqual(ahead.cleanupBlockers, ["unmerged"]);
  git("-C", dir, "switch", "--detach", "-q", "main");
  assert.deepEqual((await inspect()).cleanupBlockers, ["detached"]);
});

test("生命周期巡检不展示受限路径，忽略文件和跳过检查的索引均阻止清理", async (t) => {
  const { box, create, root, git, permissions } = fixture(t);
  const { workspaceId, path: dir } = await create();
  const tasks = new Tasks(box);
  const inspect = () => inspectWorktreeLifecycle(box, "p", tasks, { workspaceIds: [workspaceId] });
  git("-C", dir, "update-index", "--assume-unchanged", "a");
  assert.deepEqual((await inspect()).worktrees[0].cleanupBlockers, ["skipped_index"]);
  git("-C", dir, "update-index", "--no-assume-unchanged", "a");
  fs.appendFileSync(path.join(root, ".git/info/exclude"), "\nlocal-only.txt\n", "utf8");
  fs.writeFileSync(path.join(dir, "local-only.txt"), "ignored", "utf8");
  const ignored = await inspect();
  assert.equal(ignored.summary.manualCandidates, 0);
  assert.deepEqual(ignored.worktrees[0].cleanupBlockers, ["local_files"]);
  fs.mkdirSync(path.join(dir, "private"));
  fs.writeFileSync(path.join(dir, "private", "hidden.txt"), "hidden", "utf8");
  fs.writeFileSync(path.join(dir, "visible file"), "file", "utf8");
  git("-C", dir, "add", "visible file");
  const state = await inspect();
  assert.equal(state.worktrees[0].dirty.staged, 1);
  assert.equal(state.worktrees[0].dirty.untracked, 0);
  assert.equal(state.worktrees[0].cleanupAdvice, "has_uncommitted_changes");
  assert.doesNotMatch(JSON.stringify(state), /local-only|hidden|private/);
  permissions.allowWorktreeAccess = false;
  assert.deepEqual((await inspect()).worktrees, []);
});

test("无需 Agent 创建工作树，ID 稳定且并行文件和 Git 操作相互隔离", async (t) => {
  const { box, create, call, root } = fixture(t);
  const one = await create();
  const two = await create("feature/b");
  const { worktrees } = await call("git_worktree_list");
  assert.equal(worktrees.length, 3);
  assert.equal(new Set(worktrees.map((w: typeof one) => w.workspaceId)).size, 3);
  for (const w of worktrees) {
    assert.ok(idSchema.safeParse(w.workspaceId).success);
    assert.equal(box.inWorkspace("p", w.workspaceId, () =>
      box.project("p", "fsRead").rootPath), w.path);
  }
  await Promise.all([one, two].map(async ({ workspaceId, branch, path: cwd }) => {
    await call("fs_write_file", { path: "a", content: branch }, workspaceId);
    const status = await call("git_status", {}, workspaceId);
    assert.deepEqual(status.unstaged, ["a"]);
    assert.equal(status.branch, branch);
    await call("git_commit", { files: ["a"], message: "change" }, workspaceId);
    const listed = await call("git_worktree_list", {}, workspaceId);
    assert.equal(listed.worktrees.find((w: typeof one) => w.path === cwd).workspaceId, workspaceId);
    const review = await call("git_review", { baseRef: "main" }, workspaceId);
    assert.ok(review.committed.diff.includes(branch));
    assert.equal(review.unstaged.diff, "");
  }));
  assert.equal(box.project("p", "fsRead").rootPath, root);
  assert.equal((await call("fs_read_file", { path: "a" })).content, "original");
});

test("只读权限、额外开关及作用域内动态撤权", async (t) => {
  const { box, permissions, create, call, root } = fixture(t);
  permissions.allowWorktreeAccess = false;
  await assert.rejects(create(), /allowWorktreeAccess/);
  permissions.allowWorktreeAccess = true;
  const { workspaceId: id } = await create();
  permissions.gitWrite = false;
  await assert.rejects(create("other"), /gitWrite/);
  assert.ok((await call("git_branch_list", {}, id)).branches.includes("* feature/a"));
  await assert.rejects(call("git_branch_list", { action: "checkout" }, id), z.ZodError);
  await assert.rejects(call("git_worktree_create", { branchName: "x", path: root }), z.ZodError);
  await assert.rejects(call("git_status", {}, root), Denied);
  await box.inWorkspace("p", id, async () => {
    permissions.allowAgentOrchestration = true;
    assert.throws(() => box.project("p", "allowAgentOrchestration"), Denied);
    for (const name of ["../a", ".git", ".env", "private/a", path.join(root, "a")])
      assert.throws(() => box.validatePath("p", name, "fsRead"), Denied);
    permissions.fsRead = false;
    await Promise.resolve();
    assert.throws(() => box.project("p", "fsRead"), /fsRead/);
    permissions.allowWorktreeAccess = false;
    assert.throws(() => box.validatePath("p", "a", "fsWrite"), /allowWorktreeAccess/);
  });
  await assert.rejects(call("git_review", {}, id), Denied);
  assert.equal((await call("git_status")).branch, "main");
});

test("已有工作树须双向登记，拒绝其他项目、数据目录与失效指针", async (t) => {
  const { box, config, dir, git, call } = fixture(t);
  const linked = path.join(dir, "linked repo");
  git("worktree", "add", "-q", "--detach", linked);
  git("worktree", "add", "-q", "--detach", box.dataDir);
  const { worktrees } = await call("git_worktree_list");
  assert.equal(worktrees.length, 2);
  const id = worktrees[1].workspaceId;
  config.projects.push({ ...config.projects[0], id: "other", rootPath: linked });
  await assert.rejects(call("git_status", {}, id), Denied);
  assert.throws(() => box.inWorkspace("other", id, () => true), Denied);
  config.projects.pop();
  const file = path.join(linked, ".git");
  const admin = fs.readFileSync(file, "utf8").trim().slice("gitdir: ".length);
  for (const pointer of [file, path.join(admin, "gitdir"), path.join(admin, "commondir")]) {
    const original = fs.readFileSync(pointer, "utf8");
    box.inWorkspace("p", id, () => {
      fs.writeFileSync(pointer, "invalid", "utf8");
      assert.throws(() => box.project("p", "gitRead"), Denied);
    });
    await assert.rejects(call("fs_read_file", { path: "a" }, id), Denied);
    fs.writeFileSync(pointer, original, "utf8");
  }
});

test("审查过滤黑名单，提交必须明确列出文件，保留无关暂存", async (t) => {
  const { root, call, git } = fixture(t);
  const write = (name: string, text: string) =>
    fs.writeFileSync(path.join(root, name), text, "utf8");
  write("b", "included");
  write(".env", "excluded");
  git("add", "b", ".env");
  write("a", "updated");
  write(".env", "hidden");
  const review = await call("git_review");
  assert.deepEqual(review.status.staged, ["b"]);
  assert.match(review.staged.diff, /included/);
  assert.match(review.unstaged.diff, /updated/);
  assert.doesNotMatch(JSON.stringify(review), /excluded|hidden|\.env/);
  const commit = (files?: string[]) => call("git_commit", { message: "explicit", files });
  await assert.rejects(commit(), z.ZodError);
  await assert.rejects(commit([]), z.ZodError);
  await assert.rejects(commit([".env"]), Denied);
  await commit(["a"]);
  assert.equal(git("diff", "--name-only", "HEAD^", "HEAD"), "a");
  assert.equal(git("diff", "--cached", "--name-only"), ".env\nb");
  fs.mkdirSync(path.join(root, "folder"));
  write("folder/child", "file");
  await commit(["folder/child"]);
  fs.renameSync(path.join(root, "folder"), path.join(root, "moved"));
  await assert.rejects(commit(["folder"]), /逐个指定/);
  await commit(["folder/child"]);
  assert.equal(git("diff", "--name-only", "HEAD^", "HEAD"), "folder/child");
});

test("目录替换成同名文件时，差异不泄露被删除的黑名单子项", async (t) => {
  const { root, call, git } = fixture(t);
  const folder = path.join(root, "folder");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, ".env"), "excluded", "utf8");
  git("add", "folder/.env");
  git("commit", "-qm", "fixture");
  fs.renameSync(folder, path.join(root, "moved"));
  fs.writeFileSync(folder, "replacement", "utf8");
  git("add", "folder");
  const review = await call("git_review");
  assert.doesNotMatch(JSON.stringify(review), /excluded|\.env/);
  const diff = await call("git_diff", { staged: true, path: "folder" });
  assert.doesNotMatch(diff.diff, /excluded|\.env/);
});
