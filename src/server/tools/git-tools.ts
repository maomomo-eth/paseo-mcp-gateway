import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { z } from "zod";
import { idSchema, type Permission } from "../../shared/types";
import { Sandbox, Denied, existing } from "../sandbox";
import { inspectWorktreeLifecycle, workspaceId } from "../workspaces";
import { Tasks } from "../tasks";
import type { Register } from "../mcp-server";

const exec = promisify(execFile);
const base = { projectId: idSchema };
const ref = z
  .string()
  .max(180)
  .regex(/^[\w][\w./-]*$/)
  .refine((s) => !s.includes("..") && !s.includes("//"));
const file = z.string().min(1).max(4096);
const names = (s: string) => s.split("\0").filter(Boolean);

export function gitTools(add: Register, box: Sandbox, tasks = new Tasks(box), isChecking?: (root: string) => boolean) {
  function repository(id: string, perm: Permission) {
    const { cwd, gitDir } = box.gitRepository(id, perm);
    function check() {
      const current = box.gitRepository(id, perm);
      if (current.cwd !== cwd || current.gitDir !== gitDir)
        throw new Denied("仓库已改变");
    }
    function relative(name: string) {
      const abs = box.validatePath(id, name, perm);
      if (abs === cwd || existing(abs)?.isDirectory())
        throw new Denied("需要普通文件路径");
      return path.relative(cwd, abs).split(path.sep).join("/");
    }
    function visible(name: string) {
      try {
        return relative(name) === name;
      } catch {
        return false;
      }
    }
    async function git(...args: string[]) {
      check();
      let result;
      try {
        result = await exec(
          "git",
          [
            "--no-pager",
            "--literal-pathspecs",
            "--git-dir=" + gitDir,
            "--work-tree=" + cwd,
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "submodule.recurse=false",
            "-c",
            "commit.gpgSign=false",
            ...args,
          ],
          {
            cwd,
            timeout: 30000,
            maxBuffer: 1024 * 1024,
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              LANG: "C.UTF-8",
              GIT_TERMINAL_PROMPT: "0",
              GIT_OPTIONAL_LOCKS: "0",
              GIT_ALLOW_PROTOCOL: "https:ssh",
              SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
            },
          },
        );
      } catch {
        throw new Denied("Git 操作失败，请检查仓库状态、参数和身份配置");
      }
      check();
      return result.stdout;
    }
    return { cwd, git, relative, visible };
  }

  async function list(projectId: string) {
      const { git } = repository(projectId, "gitRead");
      const output = await git("worktree", "list", "--porcelain", "-z");
      // -z 保留路径中的空格和换行；锁定与清理原因可能包含私人信息。
      const identify = box.worktreeFilter(projectId);
      const worktrees = output
        .split("\0\0")
        .filter(Boolean)
        .flatMap((record, i) => {
          const fields = new Map(
            record.split("\0").map((line) => {
              const n = line.indexOf(" ");
              return n < 0 ? [line, ""] : [line.slice(0, n), line.slice(n + 1)];
            }),
          );
          const dir = fields.get("worktree") ?? "";
          const workspaceId = identify(dir);
          if (!workspaceId) return [];
          return [{
            workspaceId,
            path: dir,
            head: fields.get("HEAD") ?? null,
            branch: fields.get("branch")?.replace(/^refs\/heads\//, "") ?? null,
            main: i === 0,
            detached: fields.has("detached"),
            bare: fields.has("bare"),
            locked: fields.has("locked"),
            prunable: fields.has("prunable"),
          }];
        });
      return worktrees;
  }

  add(
    "git_worktree_list",
    "列出 Git 工作树及分支状态",
    base,
    async ({ projectId }) => ({ worktrees: await list(projectId) }),
  );

  add(
    "git_worktree_create",
    "从主仓库创建独立工作树。显式传 reuseExisting=true 可优先复用同项目同分支唯一、干净且空闲的工作树（不可同时指定 fromRef）",
    { ...base, branchName: ref, fromRef: ref.optional(), reuseExisting: z.boolean().optional() },
    async ({ projectId, branchName, fromRef, reuseExisting }) => {
      const { cwd, git } = repository(projectId, "gitWrite");
      await git("check-ref-format", "--branch", branchName);
      if (reuseExisting) {
        if (fromRef) throw new Denied("复用时不能指定 fromRef");
        if (box.inWorkspace(projectId, undefined, () => box.workspaceRoot(projectId)) !== cwd ||
            !box.project(projectId, "gitRead").permissions.allowWorktreeAccess)
          throw new Denied("仅已授权主仓库可复用工作树");
        const matches = (await list(projectId)).filter(w => w.branch === branchName);
        if (matches.length) {
          const target = matches[0];
          if (matches.length !== 1 || target.main || target.locked || target.prunable)
            throw new Denied("分支不对应唯一可用的独立工作树");
          const report = await inspectWorktreeLifecycle(box, projectId, tasks, {
            workspaceIds: [target.workspaceId], isChecking, isWriting: root => tasks.writers.has(root),
          });
          const state = report.worktrees[0];
          if (!state || state.branch !== branchName || state.head !== target.head ||
              state.cleanupBlockers.some(b => b !== "unmerged"))
            throw new Denied("工作树有任务、检查、未提交改动或状态异常，不能复用");
          box.inWorkspace(projectId, target.workspaceId, () => box.gitRepository(projectId, "gitWrite"));
          return { workspaceId: target.workspaceId, path: target.path, branch: branchName, reused: true };
        }
      }
      const dir = box.worktreeDestination(projectId);
      await git("worktree", "add", "-b", branchName, "--", dir, fromRef ?? "HEAD");
      const id = workspaceId(projectId, cwd, dir);
      box.inWorkspace(projectId, id, () => box.gitRepository(projectId, "gitWrite"));
      return { workspaceId: id, path: dir, branch: branchName, reused: false };
    },
  );

  type Repository = ReturnType<typeof repository>;
  async function status({ git, visible }: Repository) {
    const lines = names(
      await git(
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--no-renames",
        "-uall",
        "--ignore-submodules=all",
      ),
    );
    const branch = lines.shift()?.slice(3);
    const staged: string[] = [],
      unstaged: string[] = [],
      untracked: string[] = [];
    for (const line of lines) {
      const name = line.slice(3);
      if (!visible(name)) continue;
      if (line.startsWith("??")) untracked.push(name);
      else {
        if (line[0] !== " ") staged.push(name);
        if (line[1] !== " ") unstaged.push(name);
      }
    }
    return { branch, staged, unstaged, untracked };
  }
  add("git_status", "查看当前分支和文件状态", base, (a) =>
    status(repository(a.projectId, "gitRead")),
  );
  async function changes(
    { git, relative, visible }: Repository,
    revisions: string[],
    input?: string,
  ) {
    const args = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--ignore-submodules=all",
      ...revisions,
    ];
    const requested = input ? [relative(input)] : [];
    const changed = names(
      await git(...args, "--name-only", "-z", "--", ...requested),
    );
    // 两个版本间文件和目录可能同名，传入祖先路径会连带输出被过滤的子项。
    const leaves = new Set(changed);
    for (const name of changed) {
      for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1))
        leaves.delete(name.slice(0, i));
    }
    const paths = [...leaves].filter(
      (name) => (!input || requested[0] === name) && visible(name),
    );
    if (!paths.length) return { diff: "", truncated: false };
    const diff = await git(...args, "--", ...paths);
    return { diff: diff.slice(0, 64000), truncated: diff.length > 64000 };
  }
  add(
    "git_diff",
    "查看已暂存或未暂存差异",
    { ...base, staged: z.boolean().default(false), path: file.optional() },
    (a) => changes(
      repository(a.projectId, "gitRead"),
      a.staged ? ["--cached"] : [],
      a.path,
    ),
  );
  add(
    "git_review",
    "汇总状态、暂存和未暂存差异，可选比较基准分支以来的提交",
    { ...base, baseRef: ref.optional() },
    async ({ projectId, baseRef }) => {
      const repo = repository(projectId, "gitRead");
      return {
        status: await status(repo),
        staged: await changes(repo, ["--cached"]),
        unstaged: await changes(repo, []),
        ...(baseRef ? { committed: await changes(repo, [baseRef + "...HEAD"]) } : {}),
      };
    },
  );
  add(
    "git_log",
    "最近提交",
    { ...base, limit: z.int().min(1).max(100).default(10) },
    async (a) => {
      const { git } = repository(a.projectId, "gitRead");
      return {
        log: await git("log", "--format=%h %cs %s", "-n", String(a.limit)),
      };
    },
  );
  async function listBranches({ git }: Repository) {
    const output = await git(
      "branch", "--list", "--format=%(HEAD) %(refname:short)",
    );
    return { branches: output.split("\n").filter(Boolean) };
  }
  add("git_branch_list", "只读列出本地分支", base, (a) =>
    listBranches(repository(a.projectId, "gitRead")),
  );
  add(
    "git_branch",
    "列出、创建或切换本地分支",
    {
      ...base,
      action: z.enum(["list", "create", "checkout"]),
      branchName: ref.optional(),
      fromRef: ref.optional(),
    },
    async (a) => {
      if (a.action === "list")
        return listBranches(repository(a.projectId, "gitRead"));
      const { git, relative } = repository(a.projectId, "gitWrite");
      if (!a.branchName) throw new Denied("缺少 branchName");
      await git("check-ref-format", "--branch", a.branchName);
      if (a.action === "create")
        await git("branch", "--", a.branchName, a.fromRef ?? "HEAD");
      else {
        const target = "refs/heads/" + a.branchName;
        await git("show-ref", "--verify", target);
        for (const name of names(
          await git(
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            "HEAD",
            target,
            "--",
          ),
        ))
          relative(name);
        await git(
          "switch",
          "--no-guess",
          "--no-overwrite-ignore",
          "--",
          a.branchName,
        );
      }
      return { branch: a.branchName };
    },
  );
  const files = z.array(file).min(1).max(200);
  async function stage(repo: Repository, files: string[]) {
    const { git, relative, cwd } = repo;
    const paths = [...new Set(files.map(relative))];
    // 即便使用 literal pathspec，已删除的目录仍会匹配索引和 HEAD 中的子树。
    const indexed = names(
      await git("ls-files", "--cached", "-z", "--", ...paths),
    );
    const staged = names(
      await git("diff", "--cached", "--name-only", "--no-renames", "-z", "--", ...paths),
    );
    if ([...indexed, ...staged].some((name) => !paths.includes(name)))
      throw new Denied("需要逐个指定文件");
    const toStage = paths.filter(
      (name) => existing(path.join(cwd, name)) ||
        indexed.includes(name) ||
        !staged.includes(name),
    );
    if (toStage.length) await git("add", "--", ...toStage.map(relative));
    return paths;
  }
  add("git_add", "暂存指定文件", { ...base, files }, async (a) => {
    return { staged: await stage(repository(a.projectId, "gitWrite"), a.files) };
  });
  add(
    "git_commit",
    "仅提交显式指定的文件",
    {
      ...base,
      message: z.string().trim().min(1).max(4096),
      files,
    },
    async (a) => {
      const repo = repository(a.projectId, "gitWrite");
      const paths = await stage(repo, a.files);
      await repo.git(
        "commit", "--only", "-m", a.message, "--", ...paths.map(repo.relative),
      );
      return { commit: (await repo.git("rev-parse", "HEAD")).trim() };
    },
  );
  add(
    "git_push",
    "推送本地分支到已配置的同名远端分支",
    {
      ...base,
      remote: z
        .string()
        .regex(/^[\w][\w.-]{0,79}$/)
        .default("origin"),
      branch: ref.optional(),
    },
    async (a) => {
      const { git } = repository(a.projectId, "gitPush");
      if (!(await git("remote")).split("\n").includes(a.remote))
        throw new Denied("只能选择已有远端");
      const branch =
        a.branch ?? (await git("symbolic-ref", "--short", "HEAD")).trim();
      await git("check-ref-format", "--branch", branch);
      const full = "refs/heads/" + branch;
      await git("push", "--no-follow-tags", "--", a.remote, full + ":" + full);
      return { pushed: branch };
    },
  );
}
