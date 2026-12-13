import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs";
import { z } from "zod";
import { idSchema, type Permission } from "../../shared/types";
import { Sandbox, Denied, existing } from "../sandbox";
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

export function gitTools(add: Register, box: Sandbox) {
  function repository(id: string, perm: Permission) {
    const cwd = box.validatePath(id, ".", perm);
    const dot = path.join(cwd, ".git");
    if (!existing(dot)?.isDirectory() || fs.realpathSync(dot) !== dot)
      throw new Denied("项目必须是独立 Git 仓库根目录");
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
      if (box.validatePath(id, ".", perm) !== cwd)
        throw new Denied("项目已改变");
      if (!existing(dot)?.isDirectory() || fs.realpathSync(dot) !== dot)
        throw new Denied("仓库已改变");
      try {
        const { stdout } = await exec(
          "git",
          [
            "--no-pager",
            "--literal-pathspecs",
            "--git-dir=" + dot,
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
              GIT_ALLOW_PROTOCOL: "https:ssh",
              SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
            },
          },
        );
        return stdout;
      } catch {
        throw new Denied("Git 操作失败，请检查仓库状态、参数和身份配置");
      }
    }
    return { git, relative, visible };
  }

  add(
    "git_worktree_list",
    "列出 Git 工作树及分支状态",
    base,
    async ({ projectId }) => {
      const { git } = repository(projectId, "gitRead");
      const root = box.project(projectId, "gitRead").rootPath;
      const output = await git("worktree", "list", "--porcelain", "-z");
      if (box.validatePath(projectId, ".", "gitRead") !== root)
        throw new Denied("项目已改变");
      // -z 保留路径中的空格和换行；锁定与清理原因可能包含私人信息。
      const visible = box.worktreeFilter(projectId);
      const worktrees = output
        .split("\0\0")
        .filter(Boolean)
        .map((record, i) => {
          const fields = new Map(
            record.split("\0").map((line) => {
              const n = line.indexOf(" ");
              return n < 0 ? [line, ""] : [line.slice(0, n), line.slice(n + 1)];
            }),
          );
          return {
            path: fields.get("worktree") ?? "",
            head: fields.get("HEAD") ?? null,
            branch: fields.get("branch")?.replace(/^refs\/heads\//, "") ?? null,
            main: i === 0,
            detached: fields.has("detached"),
            bare: fields.has("bare"),
            locked: fields.has("locked"),
            prunable: fields.has("prunable"),
          };
        })
        .filter((w) => visible(w.path, w.prunable));
      return { worktrees };
    },
  );

  add("git_status", "查看当前分支和文件状态", base, async (a) => {
    const { git, visible } = repository(a.projectId, "gitRead");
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
  });
  add(
    "git_diff",
    "查看已暂存或未暂存差异",
    { ...base, staged: z.boolean().default(false), path: file.optional() },
    async (a) => {
      const { git, relative, visible } = repository(a.projectId, "gitRead");
      const args = [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--ignore-submodules=all",
        ...(a.staged ? ["--cached"] : []),
      ];
      const files = a.path
        ? [relative(a.path)]
        : names(await git(...args, "--name-only", "-z", "--")).filter(visible);
      if (!files.length) return { diff: "" };
      const diff = await git(...args, "--", ...files);
      return { diff: diff.slice(0, 64000), truncated: diff.length > 64000 };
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
      const { git, relative } = repository(
        a.projectId,
        a.action === "list" ? "gitRead" : "gitWrite",
      );
      if (a.action === "list")
        return {
          branches: (
            await git("branch", "--list", "--format=%(HEAD) %(refname:short)")
          )
            .trimEnd()
            .split("\n"),
        };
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
  add("git_add", "暂存指定文件", { ...base, files }, async (a) => {
    const { git, relative } = repository(a.projectId, "gitWrite");
    const paths = a.files.map(relative);
    await git("add", "--", ...paths);
    return { staged: paths };
  });
  add(
    "git_commit",
    "仅提交指定文件，默认提交允许的已跟踪改动",
    {
      ...base,
      message: z.string().trim().min(1).max(4096),
      files: files.optional(),
    },
    async (a) => {
      const { git, relative, visible } = repository(a.projectId, "gitWrite");
      let paths = a.files?.map(relative);
      if (!paths) {
        const args = [
          "--name-only",
          "--no-renames",
          "-z",
          "--ignore-submodules=all",
          "--",
        ];
        paths = [
          ...new Set(
            names(await git("diff", ...args)).concat(
              names(await git("diff", "--cached", ...args)),
            ),
          ),
        ].filter(visible);
      }
      if (!paths.length) throw new Denied("没有允许提交的改动");
      await git("add", "--", ...paths);
      await git("commit", "--only", "-m", a.message, "--", ...paths);
      return { commit: (await git("rev-parse", "HEAD")).trim() };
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
