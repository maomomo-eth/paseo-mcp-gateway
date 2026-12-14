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
  idleDays: number | null;
  aheadOfMain: number | null;
  cleanupBlockers: CleanupBlocker[];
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
    | "manual_review"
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

async function runWorkspaceGit(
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

type Repository = { cwd: string; gitDir: string };

function readMainHead(main: Workspace) {
  return runWorkspaceGit(main.rootPath, main.gitDir, ["rev-parse", "--verify", "HEAD"])
    .then(out => out.trim(), () => null);
}

// 使用巡检的 Git 安全检查；任务和写入锁由关闭操作单独核验。
export async function cleanupBlocker(
  box: Sandbox, projectId: string, workspaceId: string, target: Repository,
  discardChanges = false,
) {
  const main = box.gitRepository(projectId, "gitRead");
  const head = await readMainHead({ rootPath: main.cwd, gitDir: main.gitDir });
  const { blockers } = await box.inWorkspace(projectId, workspaceId, () =>
    inspectLocalState(box, projectId, {
      workspaceId, rootPath: target.cwd, gitDir: target.gitDir, main: false,
    }, head));
  if (discardChanges) {
    blockers.delete("changes");
    blockers.delete("local_files");
    // 仅删除目录，不删除分支；未合入的提交仍由该分支保留。
    blockers.delete("unmerged");
  }
  if (linkedWorkspaces(main.cwd).some(wt => wt.rootPath.startsWith(target.cwd + path.sep)))
    return "目录中还有其他工作树";
  return [...blockers].map(key => blockerNotes[key]).join("；");
}

export async function removeLinkedWorktree(main: Repository, target: string, discardChanges = false) {
  await runWorkspaceGit(main.cwd, main.gitDir, [
    "worktree", "remove", ...(discardChanges ? ["--force"] : []), "--", target,
  ]);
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

export async function listAuthorizedWorktrees(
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
      head = (await runWorkspaceGit(wt.rootPath, wt.gitDir, ["rev-parse", "--verify", "HEAD"])).trim();
    } catch {
      head = null;
    }

    let branch: string | null = null;
    try {
      const b = (
        await runWorkspaceGit(wt.rootPath, wt.gitDir, ["symbolic-ref", "--short", "HEAD"])
      ).trim();
      branch = b || null;
    } catch {
      branch = null;
    }

    const statusOut = await runWorkspaceGit(wt.rootPath, wt.gitDir, [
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
          await runWorkspaceGit(wt.rootPath, wt.gitDir, ["merge-base", baseHead, head])
        ).trim();
      } catch {
        compareRef = head;
      }
    } else if (head) {
      compareRef = head;
    }

    if (compareRef) {
      try {
        const nameStatus = await runWorkspaceGit(wt.rootPath, wt.gitDir, [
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
        const diffOut = await runWorkspaceGit(wt.rootPath, wt.gitDir, [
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
        await runWorkspaceGit(mainWt.rootPath, mainWt.gitDir, ["rev-parse", "--verify", "HEAD"])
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
  const scannedIds = new Set(scanned.map((wt) => wt.workspaceId));
  const openTasks = tasks.board(projectId).flatMap((task) => {
    const workspaceId = task.workspaceId ?? mainWt?.workspaceId;
    return task.status === "open" && workspaceId && scannedIds.has(workspaceId)
      ? [{ ...task, workspaceId }]
      : [];
  });

  // 1. 基线漂移检测（工作树 HEAD 与主分支 HEAD 不一致，或与绑定任务基线漂移）
  for (const wt of scanned) {
    if (!wt.main && mainHead && wt.head && wt.head !== mainHead) {
      let diverged = false;
      try {
        const mb = (
          await runWorkspaceGit(wt.rootPath, wt.gitDir, ["merge-base", mainHead, wt.head])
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
      if (t.workspaceId === wt.workspaceId && t.baseline && wt.head && t.baseline !== wt.head) {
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
    for (const f of t.changedFiles) {
      const list = fileTasks.get(f) ?? [];
      list.push({ taskId: t.taskId, workspaceId: t.workspaceId });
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

type LifecycleOptions = {
  workspaceIds?: string[];
  isWriting?: (root: string) => boolean;
  isChecking?: (root: string) => boolean;
};

const blockerNotes = {
  main: "主工作树不可清理",
  active_task: "有未关闭任务",
  active_write: "正在写入或持有写租约",
  active_check: "有排队或运行中的检查",
  locked: "Git 工作树已锁定",
  git_operation: "Git 操作尚未结束",
  detached: "工作树未绑定分支",
  unmerged: "存在主工作树尚未包含的提交",
  changes: "存在未提交或未跟踪的改动",
  local_files: "存在被忽略或受限的本地内容",
  skipped_index: "索引存在跳过检查的文件",
  unknown: "无法完整核实工作树状态",
};

type CleanupBlocker = keyof typeof blockerNotes;

// 不生成 diff 或读取文件正文。受限、被忽略的内容只影响清理判断，不暴露路径。
async function inspectLocalState(
  box: Sandbox,
  projectId: string,
  wt: Workspace & { workspaceId: string; main: boolean },
  mainHead: string | null,
) {
  const blockers = new Set<CleanupBlocker>();
  const dirty = { hasUncommitted: false, staged: 0, unstaged: 0, untracked: 0 };
  let head: string | null = null;
  let branch: string | null = null;
  let aheadOfMain: number | null = null;
  let lastActivityAt = 0;
  const git = (args: string[]) => runWorkspaceGit(wt.rootPath, wt.gitDir, args);
  const observe = (file: string) => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat) lastActivityAt = Math.max(lastActivityAt, Math.floor(stat.mtimeMs));
  };

  try {
    observe(wt.rootPath);
    observe(path.join(wt.gitDir, "HEAD"));
    observe(path.join(wt.gitDir, "index"));
    if (fs.existsSync(path.join(wt.gitDir, "locked"))) blockers.add("locked");
    if (["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge",
      "rebase-apply", "sequencer", "BISECT_START"].some(f => fs.existsSync(path.join(wt.gitDir, f))))
      blockers.add("git_operation");

    const status = await git(["status", "--porcelain=v2", "--branch", "-z", "--no-renames",
      "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]);
    for (const record of status.split("\0")) {
      if (!record) continue;
      if (record.startsWith("# branch.oid ")) {
        const value = record.slice("# branch.oid ".length);
        if (/^[a-f0-9]{40,64}$/.test(value)) head = value;
      } else if (record.startsWith("# branch.head ")) {
        const value = record.slice("# branch.head ".length);
        if (value === "(detached)") blockers.add("detached");
        else branch = value;
      } else if (!record.startsWith("# ")) {
        if (record.startsWith("! ")) {
          blockers.add("local_files");
          continue;
        }
        dirty.hasUncommitted = true;
        // porcelain v2 的普通记录有 8 个固定字段，未合并记录有 10 个。
        const fields = record.split(" ");
        const skip = fields[0] === "?" ? 1 : fields[0] === "1" ? 8 : fields[0] === "u" ? 10 : 0;
        if (!skip || fields.length <= skip) {
          blockers.add("unknown");
          continue;
        }
        const rel = fields.slice(skip).join(" ");
        try {
          const abs = box.validatePath(projectId, rel, "gitRead");
          observe(abs);
        } catch {
          blockers.add("local_files");
          continue;
        }
        blockers.add("changes");
        if (fields[0] === "?") dirty.untracked++;
        else {
          if (fields[1][0] !== ".") dirty.staged++;
          if (fields[1][1] !== ".") dirty.unstaged++;
        }
      }
    }
    if (!head || (!branch && !blockers.has("detached"))) blockers.add("unknown");
    if (head && mainHead) {
      aheadOfMain = head === mainHead ? 0 :
        Number((await git(["rev-list", "--count", mainHead + ".." + head])).trim());
      if (!Number.isSafeInteger(aheadOfMain)) blockers.add("unknown");
      else if (aheadOfMain > 0) blockers.add("unmerged");
    } else if (!wt.main) blockers.add("unknown");

    if (!wt.main && !dirty.hasUncommitted) {
      const index = await git(["ls-files", "-v", "-z"]);
      if (index.split("\0").some(line => /^[a-zS] /.test(line))) blockers.add("skipped_index");
    }
  } catch {
    blockers.add("unknown");
  }
  return { branch, head, aheadOfMain, lastActivityAt, dirty, blockers };
}

export async function inspectWorktreeLifecycle(
  box: Sandbox,
  projectId: string,
  tasks: Tasks,
  options: LifecycleOptions = {},
) {
  const all = await listAuthorizedWorktrees(box, projectId);
  const main = all.find(wt => wt.main);
  const requested = options.workspaceIds && new Set(options.workspaceIds);
  const selected = requested ? all.filter(wt => requested.has(wt.workspaceId)) : all;
  const mainHead = main ? await readMainHead(main) : null;
  const inspected = [];
  for (const wt of selected) {
    const state = await box.inWorkspace(projectId, wt.main ? undefined : wt.workspaceId,
      () => inspectLocalState(box, projectId, wt, mainHead));
    inspected.push({ wt, state });
  }

  // Git 查询期间可能有任务开启或租约变动；返回前复核授权和活动状态。
  const identify = box.worktreeFilter(projectId);
  const projectTasks = tasks.board(projectId);
  const now = Date.now();
  const worktrees: WorktreeLifecycleItem[] = [];
  for (const { wt, state } of inspected) {
    if (identify(wt.rootPath) !== wt.workspaceId) continue;
    const boundTasks = projectTasks
      .filter(t => (t.workspaceId ?? main?.workspaceId) === wt.workspaceId)
      .map(t => ({
        taskId: t.taskId, goal: t.goal, status: t.status, updatedAt: t.updatedAt,
        leaseActive: t.status === "open" && t.leaseUntil > now,
      }));
    const { blockers, head, branch, dirty, aheadOfMain } = state;
    if (wt.main) blockers.add("main");
    if (boundTasks.some(t => t.status === "open")) blockers.add("active_task");
    if (tasks.hasActiveTransaction(wt.rootPath) || options.isWriting?.(wt.rootPath) ||
        boundTasks.some(t => t.leaseActive)) blockers.add("active_write");
    if (options.isChecking?.(wt.rootPath)) blockers.add("active_check");

    const lastActivityAt = boundTasks.reduce((max, t) => Math.max(max, t.updatedAt), state.lastActivityAt);
    const cleanupAdvice = wt.main ? "keep_main"
      : blockers.has("active_task") ? "active_task"
      : dirty.hasUncommitted ? "has_uncommitted_changes"
      : blockers.size ? "manual_review"
      : "safe_to_clean_manually";
    worktrees.push({
      workspaceId: wt.workspaceId, main: wt.main, branch, head, aheadOfMain,
      lastActivityAt, idleDays: lastActivityAt ? Math.max(0, Math.floor((now - lastActivityAt) / 86400000)) : null,
      dirty, boundTasks, cleanupAdvice, cleanupBlockers: [...blockers],
      adviceNote: blockers.size ? [...blockers].map(key => blockerNotes[key]).join("；")
        : "仅供人工清理前复核，不会自动移除工作树或分支",
    });
  }
  return {
    projectId,
    summary: {
      total: worktrees.length,
      openTasks: worktrees.reduce((sum, wt) => sum + wt.boundTasks.filter(t => t.status === "open").length, 0),
      dirty: worktrees.filter(wt => wt.dirty.hasUncommitted).length,
      manualCandidates: worktrees.filter(wt => wt.cleanupAdvice === "safe_to_clean_manually").length,
    },
    worktrees,
  };
}
