import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { defaultDeny } from "../shared/types";
import { inside, matches, type Sandbox } from "./sandbox";
import type { Tasks } from "./tasks";
import { listAuthorizedWorktrees } from "./workspaces";

type Row = {
  projectId: string;
  workspaceId: string;
  branch: string | null;
  main: boolean;
  bytes: number;
  partial: boolean;
  openTasks: number;
  closedTasks: number;
};

type Tree = Awaited<ReturnType<typeof listAuthorizedWorktrees>>[number];
type Budget = { deadline: number; entries: number; directories: number };

// 只读取核验过的 Git 目录中的 HEAD，不启动 Git，也不解析其中的路径。
async function readBranch(gitDir: string) {
  const file = path.join(gitDir, "HEAD");
  const st = await fs.lstat(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 4096) throw new Error("HEAD 无效");
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    if (current.dev !== st.dev || current.ino !== st.ino) throw new Error("HEAD 已变化");
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4097));
    const head = buffer.toString("utf8", 0, bytesRead).replace(/\r?\n$/, "");
    if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head)) return null;
    const branch = /^ref: refs\/heads\/([^\s\\:]+)$/.exec(head)?.[1];
    if (!branch || branch.startsWith("/") || branch.includes("..") || branch.includes("\0"))
      throw new Error("HEAD 无效");
    return branch;
  } finally {
    await handle.close();
  }
}

// 统计普通文件的逻辑字节数，排除所有 .git（含共享对象库及工作树指针）。
async function measure(
  box: Sandbox, tree: Tree, row: Row, deny: ReturnType<typeof matches>, budget: Budget,
) {
  const deadline = Math.min(budget.deadline, performance.now() + 1000);
  const pending = [tree.rootPath];
  let entries = 30_000;
  let directories = 2_000;
  const repo = box.gitRepository(row.projectId, "fsRead");
  if (repo.cwd !== tree.rootPath || repo.gitDir !== tree.gitDir) throw new Error("工作树已变化");
  try {
    row.branch = await readBranch(repo.gitDir);
  } catch {
    row.partial = true;
  }

  while (pending.length) {
    if (performance.now() >= deadline || --directories < 0 || --budget.directories < 0) {
      row.partial = true;
      return;
    }
    const dir = pending.pop()!;
    try {
      // 每次进入子目录时重新检查祖先、链接和授权；目录项按小批次异步取元数据。
      if (box.validatePath(row.projectId, dir, "fsRead") !== dir) {
        row.partial = true;
        continue;
      }
      const batch: string[] = [];
      const flush = async () => {
        const stats = await Promise.all(batch.map(file => fs.lstat(file).catch(() => null)));
        // 枚举和取元数据之间目录可能被替换为链接，此时整批作废。
        if (await fs.realpath(dir) !== dir) throw new Error("目录已变化");
        for (const stat of stats) {
          if (stat?.isFile() && stat.nlink === 1) row.bytes += stat.size;
          else row.partial = true;
        }
        batch.length = 0;
      };
      for await (const entry of await fs.opendir(dir, { encoding: "utf8" })) {
        if (--entries < 0 || --budget.entries < 0 || performance.now() >= deadline) {
          row.partial = true;
          return;
        }
        if (entry.name.toLowerCase() === ".git") continue;
        const file = path.join(dir, entry.name);
        const rel = path.relative(tree.rootPath, file).split(path.sep).join("/");
        if (deny(rel) || deny(rel + "/") || inside(box.dataDir, file) ||
            entry.name.includes("\uFFFD") || entry.name.includes("\\")) {
          row.partial = true;
        } else if (entry.isDirectory()) {
          if (pending.length < Math.min(directories, budget.directories)) pending.push(file);
          else row.partial = true;
        } else if (entry.isFile()) {
          batch.push(file);
          if (batch.length === 16) await flush();
        } else {
          row.partial = true;
        }
      }
      if (batch.length) await flush();
    } catch {
      row.partial = true;
    }
  }
}

export async function storageUsage(box: Sandbox, tasks: Tasks): Promise<Row[]> {
  const budget = { deadline: performance.now() + 3000, entries: 100_000, directories: 5000 };
  const scans: Array<{
    projectId: string; denyGlobs: string[]; trees: Tree[]; measured: Map<string, Row>;
  }> = [];
  for (const { id: projectId } of box.config().projects) {
    try {
      const project = box.project(projectId, "fsRead");
      const trees = await listAuthorizedWorktrees(box, projectId);
      const deny = matches([...defaultDeny, ...project.denyGlobs]);
      const measured = new Map<string, Row>();
      for (const tree of trees) {
        const { workspaceId, main } = tree;
        const row: Row = {
          projectId, workspaceId, main, branch: null, bytes: 0, partial: false,
          openTasks: 0, closedTasks: 0,
        };
        try {
          if (performance.now() >= budget.deadline || budget.directories <= 0 || budget.entries <= 0)
            row.partial = true;
          else
            await box.inWorkspace(projectId, main ? undefined : workspaceId,
              () => measure(box, tree, row, deny, budget));
          measured.set(workspaceId, row);
        } catch {
          // 单棵工作树在扫描前失效，不影响其他登记。
        }
      }
      scans.push({ projectId, denyGlobs: project.denyGlobs, trees, measured });
    } catch {
      // 未授权、非 Git 或已不可用的项目不暴露路径或错误详情。
    }
  }

  // 所有异步读取结束后统一复核，避免后一个项目扫描期间前一个项目已撤权。
  const rows: Row[] = [];
  for (const { projectId, denyGlobs, trees, measured } of scans) {
    try {
      const current = box.project(projectId, "fsRead");
      if (JSON.stringify(denyGlobs) !== JSON.stringify(current.denyGlobs)) continue;
      const { cwd } = box.gitRepository(projectId, "gitRead");
      const identify = box.worktreeFilter(projectId);
      const mainId = identify(cwd);
      for (const task of tasks.board(projectId)) {
        const id = task.workspaceId ?? mainId;
        const row = id && measured.get(id);
        if (!row || task.workspaceCleaned) continue;
        if (task.status === "open") row.openTasks++;
        else row.closedTasks++;
      }
      for (const tree of trees) {
        if (!tree.main && !current.permissions.allowWorktreeAccess) continue;
        const row = measured.get(tree.workspaceId);
        if (row && identify(tree.rootPath) === row.workspaceId) rows.push(row);
      }
    } catch {
      // 授权或仓库在扫描期间失效。
    }
  }
  return rows;
}
