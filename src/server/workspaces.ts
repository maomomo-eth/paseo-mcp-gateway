import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Sandbox } from "./sandbox";
import type { Tasks } from "./tasks";

const execFileAsync = promisify(execFile);

export type Workspace = { rootPath: string; gitDir: string };

// ID 只定位工作树，不代替授权，也不随分支或 HEAD 改变。
export function workspaceId(projectId: string, root: string, dir: string) {
  const hash = createHash("sha256")
    .update(JSON.stringify([projectId, root, dir]), "utf8")
    .digest("base64url");
  return "wt_" + hash;
}

function pointer(file: string, prefix = "") {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 8192) return;
  const value = fs.readFileSync(file, "utf8").replace(/\r?\n$/, "");
  if (!value.startsWith(prefix) || value.length === prefix.length) return;
  const target = value.slice(prefix.length);
  if (target.includes("\0")) return;
  const base = path.dirname(file);
  const resolved = path.resolve(base, target);
  // 不能让带有中间链接的路径在 Git 和沙箱中解析到不同位置。
  const raw = path.isAbsolute(target) ? target : base + path.sep + target;
  if (fs.realpathSync.native(raw) === resolved) return resolved;
}

// 只沿主仓库登记表查找，并核对工作树的反向指针及公共 Git 目录。
export function linkedWorkspace(
  root: string,
  gitDir: string,
): Workspace | undefined {
  const git = path.join(root, ".git");
  const registry = path.join(git, "worktrees");
  try {
    if (
      path.dirname(gitDir) !== registry ||
      !fs.lstatSync(gitDir).isDirectory() ||
      fs.realpathSync(gitDir) !== gitDir ||
      pointer(path.join(gitDir, "commondir")) !== git
    ) return;
    const file = pointer(path.join(gitDir, "gitdir"));
    if (!file || path.basename(file) !== ".git") return;
    const rootPath = path.dirname(file);
    if (
      rootPath !== path.parse(rootPath).root &&
      fs.realpathSync(rootPath) === rootPath &&
      pointer(file, "gitdir: ") === gitDir
    ) return { rootPath, gitDir };
  } catch {
    // 已移除、损坏或不可访问的登记不能作为授权依据。
  }
}

export function linkedWorkspaces(root: string) {
  const git = path.join(root, ".git");
  const registry = path.join(git, "worktrees");
  const result: Workspace[] = [];
  if (
    !fs.lstatSync(git, { throwIfNoEntry: false })?.isDirectory() ||
    !fs.lstatSync(registry, { throwIfNoEntry: false })?.isDirectory()
  ) return result;
  for (const entry of fs.readdirSync(registry, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const workspace = linkedWorkspace(root, path.join(registry, entry.name));
    if (workspace) result.push(workspace);
  }
  return result;
}

// ==================== P1.4 工作树只读冲突预测 & P1.5 生命周期巡检 ====================

export type ConflictSeverity = "confirmed" | "potential";
export type ConflictKind =
  | "same_path_add"
  | "overlapping_hunk"
  | "delete_modify"
  | "baseline_drift"
  | "uncommitted_changes"
  | "cross_task_file_contention";

export interface WorktreeConflictItem {
  kind: ConflictKind;
  severity: ConflictSeverity;
  path?: string;
  workspaces: string[];
  taskIds?: string[];
  detail: string;
}

export interface WorktreeConflictReport {
  projectId: string;
  mainHead: string | null;
  analyzedWorkspaces: Array<{
    workspaceId: string;
    branch: string | null;
    head: string | null;
    main: boolean;
  }>;
  summary: {
    confirmed: number;
    potential: number;
    total: number;
  };
  conflicts: WorktreeConflictItem[];
}

export interface WorktreeLifecycleItem {
  workspaceId: string;
  branch: string | null;
  head: string | null;
  main: boolean;
  lastActivityAt: number;
  dirty: {
    hasUncommitted: boolean;
    staged: number;
    unstaged: number;
    untracked: number;
  };
  boundTasks: Array<{
    taskId: string;
    goal: string;
    status: "open" | "closed";
    updatedAt: number;
    leaseActive: boolean;
  }>;
  cleanupAdvice:
    | "keep_main"
    | "active_task"
    | "has_uncommitted_changes"
    | "safe_to_clean_manually";
  adviceNote: string;
}

interface LineRange {
  start: number;
  end: number;
}

interface FileChangeInfo {
  status: "A" | "M" | "D";
  ranges: LineRange[];
  uncommitted: boolean;
  contentHash?: string;
}

interface ScannedWorktree {
  workspaceId: string;
  rootPath: string;
  gitDir: string;
  branch: string | null;
  head: string | null;
  main: boolean;
  staged: string[];
  unstaged: string[];
  untracked: string[];
  changes: Map<string, FileChangeInfo>;
}

async function runReadOnlyGit(
  cwd: string,
  gitDir: string,
  args: string[],
): Promise<string> {
  const { stdout } = await execFileAsync(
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
      "core.quotepath=false",
      "-c",
      "submodule.recurse=false",
      ...args,
    ],
    {
      cwd,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LANG: "C.UTF-8",
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
      },
    },
  );
  return stdout;
}

function parseHunkRanges(diffText: string): Map<string, LineRange[]> {
  const map = new Map<string, LineRange[]>();
  let currentFile: string | undefined;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice("+++ b/".length);
      if (!map.has(currentFile)) map.set(currentFile, []);
    } else if (line.startsWith("@@ ") && currentFile) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const oldStart = Number(m[1]);
      const oldCount = m[2] === undefined ? 1 : Number(m[2]);
      const start = Math.max(1, oldStart);
      const end = Math.max(start, oldStart + Math.max(oldCount, 1) - 1);
      map.get(currentFile)!.push({ start, end });
    }
  }
  return map;
}

function rangesOverlapOrNear(a: LineRange[], b: LineRange[], proximity = 3): boolean {
  for (const ra of a) {
    for (const rb of b) {
      if (ra.start <= rb.end + proximity && rb.start <= ra.end + proximity) {
        return true;
      }
    }
  }
  return false;
}

function sha256FileIfSmall(absPath: string): string | undefined {
  try {
    const st = fs.lstatSync(absPath);
    if (!st.isFile() || st.size > 512 * 1024) return undefined;
    return createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
  } catch {
    return undefined;
  }
}

async function listAuthorizedWorktrees(
  box: Sandbox,
  projectId: string,
): Promise<Array<{ workspaceId: string; rootPath: string; gitDir: string; main: boolean }>> {
  const { cwd: mainRoot, gitDir: mainGitDir } = box.gitRepository(projectId, "gitRead");
  const identify = box.worktreeFilter(projectId);
  const out: Array<{ workspaceId: string; rootPath: string; gitDir: string; main: boolean }> = [];
  const mainId = identify(mainRoot);
  if (mainId) {
    out.push({ workspaceId: mainId, rootPath: mainRoot, gitDir: mainGitDir, main: true });
  }
  const project = box.project(projectId, "gitRead");
  if (project.permissions.allowWorktreeAccess) {
    for (const linked of linkedWorkspaces(mainRoot)) {
      const id = identify(linked.rootPath);
      if (id) {
        out.push({
          workspaceId: id,
          rootPath: linked.rootPath,
          gitDir: linked.gitDir,
          main: false,
        });
      }
    }
  }
  return out;
}

async function scanWorktree(
  box: Sandbox,
  projectId: string,
  wt: { workspaceId: string; rootPath: string; gitDir: string; main: boolean },
  baseHead: string | null,
): Promise<ScannedWorktree> {
  const scopeId = wt.main ? undefined : wt.workspaceId;
  return box.inWorkspace(projectId, scopeId, async () => {
    const isVisible = (rel: string): boolean => {
      try {
        const abs = box.validatePath(projectId, rel, "gitRead");
        return path.relative(wt.rootPath, abs).split(path.sep).join("/") === rel;
      } catch {
        return false;
      }
    };

    let head: string | null = null;
    try {
      head = (await runReadOnlyGit(wt.rootPath, wt.gitDir, ["rev-parse", "--verify", "HEAD"])).trim();
    } catch {
      head = null;
    }

    let branch: string | null = null;
    try {
      const b = (
        await runReadOnlyGit(wt.rootPath, wt.gitDir, ["symbolic-ref", "--short", "HEAD"])
      ).trim();
      branch = b || null;
    } catch {
      branch = null;
    }

    const statusOut = await runReadOnlyGit(wt.rootPath, wt.gitDir, [
      "status", "--porcelain=v1", "-z", "--no-renames", "-uall", "--ignore-submodules=all",
    ]);
    const staged: string[] = [];
    const unstaged: string[] = [];
    const untracked: string[] = [];
    const changes = new Map<string, FileChangeInfo>();

    for (const line of statusOut.split("\0").filter(Boolean)) {
      const name = line.slice(3);
      if (!isVisible(name)) continue;
      if (line.startsWith("??")) {
        untracked.push(name);
        changes.set(name, {
          status: "A",
          ranges: [],
          uncommitted: true,
          contentHash: sha256FileIfSmall(path.join(wt.rootPath, name)),
        });
      } else {
        const x = line[0];
        const y = line[1];
        if (x !== " ") staged.push(name);
        if (y !== " ") unstaged.push(name);
        const st: "A" | "M" | "D" =
          x === "D" || y === "D" ? "D" : x === "A" ? "A" : "M";
        changes.set(name, {
          status: st,
          ranges: [],
          uncommitted: true,
          ...(st === "A"
            ? { contentHash: sha256FileIfSmall(path.join(wt.rootPath, name)) }
            : {}),
        });
      }
    }

    // 对比与基准提交的差异（包括已提交和未提交的变更，全部只读）
    let compareRef: string | null = null;
    if (baseHead && head) {
      try {
        compareRef = (
          await runReadOnlyGit(wt.rootPath, wt.gitDir, ["merge-base", baseHead, head])
        ).trim();
      } catch {
        compareRef = head;
      }
    } else if (head) {
      compareRef = head;
    }

    if (compareRef) {
      try {
        const nameStatus = await runReadOnlyGit(wt.rootPath, wt.gitDir, [
          "diff", "--name-status", "--no-renames", "-z", compareRef,
        ]);
        const tokens = nameStatus.split("\0").filter(Boolean);
        for (let i = 0; i + 1 < tokens.length; i += 2) {
          const code = tokens[i][0];
          const name = tokens[i + 1];
          if (!isVisible(name)) continue;
          const st: "A" | "M" | "D" = code === "A" ? "A" : code === "D" ? "D" : "M";
          const prev = changes.get(name);
          changes.set(name, {
            status: st,
            ranges: prev?.ranges ?? [],
            uncommitted: prev?.uncommitted ?? false,
            ...(st === "A"
              ? { contentHash: sha256FileIfSmall(path.join(wt.rootPath, name)) }
              : {}),
          });
        }
        const diffOut = await runReadOnlyGit(wt.rootPath, wt.gitDir, [
          "diff", "-U0", "--no-ext-diff", "--no-textconv", "--no-renames", compareRef,
        ]);
        const hunkMap = parseHunkRanges(diffOut);
        for (const [file, ranges] of hunkMap) {
          if (!isVisible(file)) continue;
          const existingChange = changes.get(file);
          if (existingChange) {
            existingChange.ranges = ranges;
          }
        }
      } catch {
        // 忽略无提交历史或无法比较的空仓库
      }
    }

    return {
      workspaceId: wt.workspaceId,
      rootPath: wt.rootPath,
      gitDir: wt.gitDir,
      branch,
      head,
      main: wt.main,
      staged,
      unstaged,
      untracked,
      changes,
    };
  });
}

// P1.4 只读工作树冲突预测，绝不执行实际合并。
export async function analyzeWorktreeConflicts(
  box: Sandbox,
  projectId: string,
  tasks: Tasks,
  targetWorkspaceIds?: string[],
): Promise<WorktreeConflictReport> {
  const all = await listAuthorizedWorktrees(box, projectId);
  const selected =
    targetWorkspaceIds && targetWorkspaceIds.length > 0
      ? all.filter((w) => targetWorkspaceIds.includes(w.workspaceId))
      : all;

  const mainWt = all.find((w) => w.main);
  let mainHead: string | null = null;
  if (mainWt) {
    try {
      mainHead = (
        await runReadOnlyGit(mainWt.rootPath, mainWt.gitDir, ["rev-parse", "--verify", "HEAD"])
      ).trim();
    } catch {
      mainHead = null;
    }
  }

  const scanned: ScannedWorktree[] = [];
  for (const wt of selected) {
    scanned.push(await scanWorktree(box, projectId, wt, mainHead));
  }

  const conflicts: WorktreeConflictItem[] = [];
  const openTasks = tasks.board(projectId).filter((t) => t.status === "open");

  // 1. 基线漂移检测（工作树 HEAD 与主分支 HEAD 不一致，或与绑定任务基线漂移）
  for (const wt of scanned) {
    if (!wt.main && mainHead && wt.head && wt.head !== mainHead) {
      let diverged = false;
      try {
        const mb = (
          await runReadOnlyGit(wt.rootPath, wt.gitDir, ["merge-base", mainHead, wt.head])
        ).trim();
        diverged = mb !== mainHead;
      } catch {
        diverged = true;
      }
      if (diverged) {
        conflicts.push({
          kind: "baseline_drift",
          severity: "potential",
          workspaces: [wt.workspaceId],
          detail: `工作树基线已落后于主分支（主分支 ${mainHead.slice(0, 7)}，当前 ${wt.head.slice(0, 7)}）`,
        });
      }
    }
    for (const t of openTasks) {
      const boundId = t.workspaceId ?? mainWt?.workspaceId;
      if (boundId === wt.workspaceId && t.baseline && wt.head && t.baseline !== wt.head) {
        conflicts.push({
          kind: "baseline_drift",
          severity: "potential",
          workspaces: [wt.workspaceId],
          taskIds: [t.taskId],
          detail: `任务 ${t.taskId} 记录基线 ${t.baseline.slice(0, 7)} 与当前 HEAD ${wt.head.slice(0, 7)} 不一致`,
        });
      }
    }
  }

  // 2. 跨工作树两两对比：同路径新增、删除与修改、修改行区间重叠、未提交重叠
  for (let i = 0; i < scanned.length; i++) {
    for (let j = i + 1; j < scanned.length; j++) {
      const a = scanned[i];
      const b = scanned[j];
      for (const [file, ca] of a.changes) {
        const cb = b.changes.get(file);
        if (!cb) continue;

        if (ca.status === "A" && cb.status === "A") {
          const sameContent =
            ca.contentHash !== undefined &&
            cb.contentHash !== undefined &&
            ca.contentHash === cb.contentHash;
          conflicts.push({
            kind: "same_path_add",
            severity: sameContent ? "potential" : "confirmed",
            path: file,
            workspaces: [a.workspaceId, b.workspaceId],
            detail: sameContent
              ? "两个工作树新增了相同路径且内容一致的文件"
              : "两个工作树在相同相对路径新增了不同内容的文件（确认冲突）",
          });
        } else if (
          (ca.status === "D" && cb.status !== "D") ||
          (cb.status === "D" && ca.status !== "D")
        ) {
          conflicts.push({
            kind: "delete_modify",
            severity: "confirmed",
            path: file,
            workspaces: [a.workspaceId, b.workspaceId],
            detail: "一个工作树删除了该文件，另一个工作树修改或新增了同一文件（确认冲突）",
          });
        } else if (ca.status === "M" && cb.status === "M") {
          const overlaps =
            ca.ranges.length > 0 &&
            cb.ranges.length > 0 &&
            rangesOverlapOrNear(ca.ranges, cb.ranges);
          conflicts.push({
            kind: "overlapping_hunk",
            severity: overlaps ? "confirmed" : "potential",
            path: file,
            workspaces: [a.workspaceId, b.workspaceId],
            detail: overlaps
              ? "两个工作树修改了同一文件的重叠或相邻行区间（确认冲突）"
              : "两个工作树修改了同一文件的不同区域（潜在冲突）",
          });
        }

        if (ca.uncommitted || cb.uncommitted) {
          conflicts.push({
            kind: "uncommitted_changes",
            severity: "potential",
            path: file,
            workspaces: [a.workspaceId, b.workspaceId],
            detail: "涉及未提交的工作区变更，合并前需先核对并提交",
          });
        }
      }
    }
  }

  // 3. 跨任务同文件竞争
  const fileTasks = new Map<string, Array<{ taskId: string; workspaceId: string }>>();
  for (const t of openTasks) {
    const wsId = t.workspaceId ?? mainWt?.workspaceId ?? "main";
    for (const f of t.changedFiles) {
      const list = fileTasks.get(f) ?? [];
      list.push({ taskId: t.taskId, workspaceId: wsId });
      fileTasks.set(f, list);
    }
  }
  for (const [file, list] of fileTasks) {
    if (list.length < 2) continue;
    const hasConfirmed = conflicts.some(
      (c) => c.path === file && c.severity === "confirmed",
    );
    conflicts.push({
      kind: "cross_task_file_contention",
      severity: hasConfirmed ? "confirmed" : "potential",
      path: file,
      workspaces: [...new Set(list.map((item) => item.workspaceId))],
      taskIds: list.map((item) => item.taskId),
      detail: `多个未关闭任务共同修改了文件 ${file}`,
    });
  }

  const confirmed = conflicts.filter((c) => c.severity === "confirmed").length;
  return {
    projectId,
    mainHead,
    analyzedWorkspaces: scanned.map((s) => ({
      workspaceId: s.workspaceId,
      branch: s.branch,
      head: s.head,
      main: s.main,
    })),
    summary: {
      confirmed,
      potential: conflicts.length - confirmed,
      total: conflicts.length,
    },
    conflicts,
  };
}

// P1.5 工作树生命周期巡检（只读，绝不自动清理或删除分支/文件）
export async function inspectWorktreeLifecycle(
  box: Sandbox,
  projectId: string,
  tasks: Tasks,
): Promise<{ projectId: string; worktrees: WorktreeLifecycleItem[] }> {
  const all = await listAuthorizedWorktrees(box, projectId);
  const projectTasks = tasks.board(projectId);
  const now = Date.now();
  const items: WorktreeLifecycleItem[] = [];

  for (const wt of all) {
    const scanned = await scanWorktree(box, projectId, wt, null);
    const bound = projectTasks
      .filter((t) => (wt.main ? t.workspaceId === undefined || t.workspaceId === wt.workspaceId : t.workspaceId === wt.workspaceId))
      .map((t) => ({
        taskId: t.taskId,
        goal: t.goal,
        status: t.status,
        updatedAt: t.updatedAt,
        leaseActive: t.status === "open" && t.leaseUntil > now,
      }));

    let fsMtime = 0;
    try {
      fsMtime = Math.floor(fs.statSync(wt.rootPath).mtimeMs);
    } catch {
      fsMtime = 0;
    }
    const lastTaskTime = bound.reduce((max, t) => Math.max(max, t.updatedAt), 0);
    const lastActivityAt = Math.max(fsMtime, lastTaskTime);

    const hasUncommitted =
      scanned.staged.length > 0 ||
      scanned.unstaged.length > 0 ||
      scanned.untracked.length > 0;
    const hasOpenTask = bound.some((t) => t.status === "open");

    let cleanupAdvice: WorktreeLifecycleItem["cleanupAdvice"];
    let adviceNote: string;
    if (wt.main) {
      cleanupAdvice = "keep_main";
      adviceNote = "主工作树不可清理";
    } else if (hasOpenTask) {
      cleanupAdvice = "active_task";
      adviceNote = "存在未关闭的绑定任务，建议完成并关闭任务后再人工评估清理";
    } else if (hasUncommitted) {
      cleanupAdvice = "has_uncommitted_changes";
      adviceNote = "存在未提交修改，严禁直接删除，请先人工审查或提交";
    } else {
      cleanupAdvice = "safe_to_clean_manually";
      adviceNote = "无未关闭任务且工作区干净，可由用户按需人工执行 git worktree remove";
    }

    items.push({
      workspaceId: wt.workspaceId,
      branch: scanned.branch,
      head: scanned.head,
      main: wt.main,
      lastActivityAt,
      dirty: {
        hasUncommitted,
        staged: scanned.staged.length,
        unstaged: scanned.unstaged.length,
        untracked: scanned.untracked.length,
      },
      boundTasks: bound,
      cleanupAdvice,
      adviceNote,
    });
  }

  return { projectId, worktrees: items };
}
