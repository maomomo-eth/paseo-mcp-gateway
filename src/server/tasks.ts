import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { idSchema, type closeTask } from "../shared/types";
import { atomic } from "./config-store";
import type { Register } from "./mcp-server";
import { Denied, existing, Sandbox } from "./sandbox";
import { parseUnifiedDiff } from "./tools/batch-tools";
import { cleanupBlocker, removeLinkedWorktree } from "./workspaces";

const defaultLeaseMs = 60_000;
const maxFiles = 100;
const maxTasks = 200;
const maxChecklistItems = 30;
const maxDependencies = 20;
const maxRecordedChecks = 100;
const permissions = [
  "fsRead", "gitRead", "fsWrite", "fsDelete", "gitWrite", "gitPush", "runChecks",
] as const;
const goal = z.string().trim().min(1).max(240);
const summary = z.string().trim().max(1600);
const progressSchema = z.string().trim().max(240);
const itemText = z.string().trim().min(1).max(240);
const itemList = z.array(itemText).max(maxChecklistItems);
const dependencyRefSchema = z.strictObject({
  projectId: idSchema,
  taskId: idSchema,
});
const dependenciesSchema = z.array(dependencyRefSchema).max(maxDependencies);
const key = { projectId: idSchema, taskId: idSchema };
const count = z.int().nonnegative();
const checkStatusEnum = z.enum([
  "ok", "passed", "failed", "cancelled", "queued", "running", "timed_out",
]);
const taskSchema = z.strictObject({
  ...key,
  workspaceId: idSchema.optional(),
  rootKey: z.string().regex(/^[a-f0-9]{64}$/),
  cleanedProjectKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  goal,
  summary,
  baseline: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(),
  changedFiles: z.array(z.string().min(1).max(512)).max(maxFiles),
  stats: z.strictObject({ calls: count, failed: count, writes: count }),
  agentCalls: count.default(0),
  lastCheck: checkStatusEnum.optional(),
  lastCheckId: z.string().regex(/^chk_[a-zA-Z0-9_-]{8,80}$/).optional(),
  progress: progressSchema.optional(),
  completedItems: itemList.optional(),
  pendingItems: itemList.optional(),
  blockers: itemList.optional(),
  nextSteps: itemList.optional(),
  dependencies: dependenciesSchema.optional(),
  recordedCheckIds: z.array(z.string().min(1).max(120)).max(maxRecordedChecks).optional(),
  status: z.enum(["open", "closed"]),
  createdAt: count,
  updatedAt: count,
  leaseUntil: count,
});
export type Task = z.infer<typeof taskSchema>;
export type DependencyRef = z.infer<typeof dependencyRefSchema>;

export interface DependencyEvaluation {
  projectId: string;
  taskId: string;
  status: "satisfied" | "open" | "missing" | "unauthorized";
  goal?: string;
}

export interface TaskHandoff {
  goal: string;
  progress: string;
  workspaceId: string | null;
  baseline: string | null;
  completedItems: string[];
  latestChangedFiles: string[];
  lastCheck: Task["lastCheck"] | null;
  lastCheckId: string | null;
  pendingItems: string[];
  blockers: string[];
  nextSteps: string[];
  dependencyStatus: "ready" | "blocked" | "unauthorized";
  dependencies: DependencyEvaluation[];
}

export interface TasksOptions {
  leaseMs?: number;
}

export const AGENT_CALL_TOOLS = new Set([
  "paseo_spawn_agent",
  "paseo_send_prompt",
  "panel_delegate",
]);

function rootKey(root: string) {
  return createHash("sha256").update(root, "utf8").digest("hex");
}

function dedupeDeps(deps: DependencyRef[]): DependencyRef[] {
  const seen = new Set<string>();
  const out: DependencyRef[] = [];
  for (const dep of deps) {
    const k = `${dep.projectId}:${dep.taskId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(dep);
  }
  return out;
}

// 只提取成功写入的路径，不序列化调用参数、补丁、工具输出或提示词。
function changedPaths(tool: string, args: Record<string, unknown>): unknown[] {
  if (args.dryRun) return [];
  switch (tool) {
    case "fs_write_file":
    case "fs_edit_file":
    case "fs_delete_file":
      return [args.path];
    case "fs_move_file":
      return [args.fromPath, args.toPath];
    case "git_add":
    case "git_commit":
      return Array.isArray(args.files) ? args.files.slice(0, 200) : [];
    case "fs_batch_edit":
    case "apply_and_verify":
    case "apply_patch":
      if (Array.isArray(args.operations))
        return args.operations.slice(0, 50).map((op) => op?.path);
      if (Array.isArray(args.paths))
        return args.paths.slice(0, 50);
      if (typeof args.patch === "string") {
        try {
          const strip = typeof args.strip === "number" ? args.strip : undefined;
          return parseUnifiedDiff(args.patch, { strip }).map((file) => file.path);
        } catch {
          return [];
        }
      }
  }
  return [];
}

export class Tasks {
  readonly writers = new Map<string, "write" | "cleanup">();
  private readonly file: string;
  private readonly leaseMs: number;
  private tasks: Task[] = [];
  // 记录活跃的后台写入/验证事务，确保后台事务未结束时不会因租约 TTL 到期被抢占。
  private activeTransactions = new Map<
    string,
    Map<string, { taskId?: string; projectId: string }>
  >();

  constructor(private readonly box: Sandbox, options: TasksOptions = {}) {
    this.leaseMs = options.leaseMs ?? defaultLeaseMs;
    this.file = path.join(box.dataDir, "tasks.json");
    const stat = existing(this.file);
    if (!stat) return;
    try {
      if (!stat.isFile() || stat.nlink !== 1) throw new Denied();
      this.tasks = z.array(taskSchema).max(maxTasks).parse(
        JSON.parse(fs.readFileSync(this.file, "utf8")),
      );
    } catch {
      throw new Denied("任务存储无效，未覆盖原文件");
    }
  }

  private save(task: Task) {
    const next = [task, ...this.tasks.filter((t) => t.taskId !== task.taskId)];
    if (next.length > maxTasks) {
      const index = next.findLastIndex((t) => t.status === "closed");
      if (index < 0) throw new Denied("任务数量已达上限，请先关闭旧任务");
      next.splice(index, 1);
    }
    this.persist(next);
  }

  private persist(next: Task[]) {
    fs.mkdirSync(this.box.dataDir, { recursive: true, mode: 0o700 });
    atomic(this.file, next);
    this.tasks = next;
  }

  private hasProjectPermission(projectId: string): boolean {
    const project = this.box.config().projects.find((p) => p.id === projectId);
    return !!permissions.find((p) => project?.permissions[p]);
  }

  private scope<T>(
    projectId: string,
    workspaceId: string | undefined,
    fn: (root: string, permission: (typeof permissions)[number]) => T,
  ): T {
    return this.box.inWorkspace(projectId, workspaceId, () => {
      const project = this.box.config().projects.find((p) => p.id === projectId);
      const perm = permissions.find((p) => project?.permissions[p]);
      if (!perm) throw new Denied("项目不存在或未授权");
      return fn(this.box.validatePath(projectId, ".", perm), perm);
    });
  }

  private open(projectId: string, taskId: string) {
    const task = this.tasks.find((t) => t.taskId === taskId && t.projectId === projectId);
    if (!task || task.status !== "open") throw new Denied("任务不存在或已关闭");
    this.scope(projectId, task.workspaceId, (root) => {
      if (task.rootKey !== rootKey(root)) throw new Denied("任务工作区已改变");
    });
    return task;
  }

  getTask(projectId: string, taskId: string) {
    return this.view(this.open(projectId, taskId));
  }

  resolve(projectId: string, taskId?: string, workspaceId?: string): string | undefined {
    if (taskId === undefined) return workspaceId;
    const task = this.open(projectId, taskId);
    if (workspaceId !== undefined && task.workspaceId !== workspaceId)
      throw new Denied("任务与工作树不匹配");
    return task.workspaceId;
  }

  hasActiveTransaction(root: string): boolean {
    const holds = this.activeTransactions.get(rootKey(root));
    return !!holds && holds.size > 0;
  }

  // 为后台验证事务锁定写租约，事务结束前不得因 leaseUntil 到期而放行其他写入。
  holdLease(projectId: string, root: string, taskId?: string): () => void {
    const hash = rootKey(root);
    const token = randomUUID();
    const holds = this.activeTransactions.get(hash) ?? new Map();
    holds.set(token, { projectId, taskId });
    this.activeTransactions.set(hash, holds);
    return () => {
      const current = this.activeTransactions.get(hash);
      if (current) {
        current.delete(token);
        if (current.size === 0) this.activeTransactions.delete(hash);
      }
      if (taskId) {
        const task = this.tasks.find(
          (t) => t.taskId === taskId && t.projectId === projectId && t.status === "open",
        );
        if (task && task.rootKey === hash) {
          this.save({ ...task, leaseUntil: Date.now() + this.leaseMs });
        }
      }
    };
  }

  claim(projectId: string, root: string, taskId?: string): void {
    const task = taskId === undefined ? undefined : this.open(projectId, taskId);
    const hash = rootKey(root);
    if (task && task.rootKey !== hash) throw new Denied("任务与写入目录不匹配");
    const activeHolds = this.activeTransactions.get(hash);
    if (activeHolds && activeHolds.size > 0) {
      throw new Denied("工作区后台验证事务尚未结束，暂不允许其他写入");
    }
    const now = Date.now();
    if (this.tasks.some((t) =>
      t.rootKey === hash && t.status === "open" &&
      t.leaseUntil > now && t.taskId !== taskId
    )) throw new Denied("工作区已有其他任务的写租约");
    // 匿名请求仅检查任务租约，执行中的并发写由调用方互斥。
    if (task) this.save({ ...task, leaseUntil: now + this.leaseMs });
  }

  private validateDependencies(
    selfTaskId: string | undefined,
    deps: DependencyRef[],
  ): DependencyRef[] {
    const unique = dedupeDeps(deps);
    for (const dep of unique) {
      if (selfTaskId && dep.taskId === selfTaskId) {
        throw new Denied("任务不能依赖自身");
      }
      if (!this.hasProjectPermission(dep.projectId)) {
        throw new Denied("依赖任务所属项目不存在或未授权");
      }
      const target = this.tasks.find(
        (t) => t.taskId === dep.taskId && t.projectId === dep.projectId,
      );
      if (!target) {
        throw new Denied("依赖任务不存在");
      }
    }
    if (selfTaskId) {
      // DFS 循环依赖检测
      const visited = new Set<string>();
      const stack = unique.map((d) => `${d.projectId}:${d.taskId}`);
      const selfKey = `${this.tasks.find((t) => t.taskId === selfTaskId)?.projectId ?? ""}:${selfTaskId}`;
      while (stack.length > 0) {
        const currentKey = stack.pop()!;
        if (currentKey === selfKey) {
          throw new Denied("检测到循环任务依赖");
        }
        if (visited.has(currentKey)) continue;
        visited.add(currentKey);
        const sep = currentKey.indexOf(":");
        const pId = currentKey.slice(0, sep);
        const tId = currentKey.slice(sep + 1);
        const node = this.tasks.find((t) => t.projectId === pId && t.taskId === tId);
        if (node?.dependencies) {
          for (const nextDep of node.dependencies) {
            stack.push(`${nextDep.projectId}:${nextDep.taskId}`);
          }
        }
      }
    }
    return unique;
  }

  private evaluateDependencies(task: Task): {
    status: TaskHandoff["dependencyStatus"];
    items: DependencyEvaluation[];
    blockerMessages: string[];
  } {
    const deps = task.dependencies ?? [];
    if (deps.length === 0) {
      return { status: "ready", items: [], blockerMessages: [] };
    }
    const items: DependencyEvaluation[] = [];
    const blockerMessages: string[] = [];
    let hasUnauthorized = false;
    let hasBlocked = false;

    for (const dep of deps) {
      if (!this.hasProjectPermission(dep.projectId)) {
        hasUnauthorized = true;
        items.push({
          projectId: dep.projectId,
          taskId: dep.taskId,
          status: "unauthorized",
        });
        blockerMessages.push(`依赖项目 ${dep.projectId} 未授权或已撤权`);
        continue;
      }
      const target = this.tasks.find(
        (t) => t.projectId === dep.projectId && t.taskId === dep.taskId,
      );
      if (!target) {
        hasBlocked = true;
        items.push({
          projectId: dep.projectId,
          taskId: dep.taskId,
          status: "missing",
        });
        blockerMessages.push(`依赖任务 ${dep.projectId}/${dep.taskId} 不存在`);
        continue;
      }
      if (target.status === "closed") {
        items.push({
          projectId: dep.projectId,
          taskId: dep.taskId,
          status: "satisfied",
          goal: target.goal,
        });
      } else {
        hasBlocked = true;
        items.push({
          projectId: dep.projectId,
          taskId: dep.taskId,
          status: "open",
          goal: target.goal,
        });
        blockerMessages.push(`等待依赖任务完成：${dep.projectId}/${dep.taskId} (${target.goal})`);
      }
    }

    return {
      status: hasUnauthorized ? "unauthorized" : hasBlocked ? "blocked" : "ready",
      items,
      blockerMessages,
    };
  }

  private paths(task: Task, candidates: unknown[]) {
    return this.scope(task.projectId, task.workspaceId, (root, perm) => {
      if (task.rootKey !== rootKey(root)) throw new Denied("任务工作区已改变");
      const files = new Set<string>();
      for (const value of candidates) {
        if (files.size === maxFiles) break;
        if (typeof value !== "string" || value.length > 4096 || /[\x00-\x1f]/.test(value))
          continue;
        try {
          const abs = this.box.validatePath(task.projectId, value, perm);
          const rel = path.relative(root, abs).split(path.sep).join("/");
          if (rel && rel.length <= 512 && !path.win32.isAbsolute(rel) &&
              !rel.includes("\\") && !existing(abs)?.isDirectory()) files.add(rel);
        } catch {
          // 已被禁止或无法确认的路径不进入任务记录和面板。
        }
      }
      return [...files];
    });
  }

  record(taskId: string, tool: string, args: Record<string, unknown>, ok: boolean, result?: unknown): void {
    const task = this.tasks.find((t) => t.taskId === taskId);
    if (!task || task.status !== "open" ||
        (args.taskId !== undefined && args.taskId !== taskId) ||
        (args.projectId !== undefined && args.projectId !== task.projectId) ||
        (args.workspaceId !== undefined && args.workspaceId !== task.workspaceId)) return;
    const checking = ["project_run_check", "apply_and_verify", "check_status", "check_cancel"].includes(tool);
    const receiptSchema = z.object({
      checkId: z.string().regex(/^chk_[a-zA-Z0-9_-]{8,80}$/).optional(),
      status: checkStatusEnum,
      deduplicated: z.boolean().optional(),
      apply: z.object({ rolledBack: z.boolean() }).optional(),
    });
    const batch = tool === "check_status" && ok
      ? z.object({ items: z.array(receiptSchema) }).safeParse(result).data?.items
      : undefined;
    // 一次查询只记一次调用；旧回执不能覆盖当前任务正在跟踪的检查。
    const receipt = batch
      ? batch.find(item => item.checkId === task.lastCheckId) ??
        (!task.lastCheckId ? batch.at(-1) : undefined)
      : checking && ok ? receiptSchema.safeParse(result).data : undefined;

    const alreadyRecordedCheck =
      !!receipt?.checkId && (task.recordedCheckIds ?? []).includes(receipt.checkId);
    const isInProgressCheck =
      receipt?.status === "queued" || receipt?.status === "running";
    const isFailedApply =
      tool === "apply_and_verify" &&
      receipt !== undefined &&
      !isInProgressCheck &&
      receipt.status !== "passed" &&
      receipt.status !== "ok";
    const effectiveOk = ok && !isFailedApply;

    // 仅在非重复、未回滚、非运行中状态时计入变更文件和写入次数
    const allowWriteRecord =
      ok &&
      !receipt?.deduplicated &&
      !alreadyRecordedCheck &&
      !receipt?.apply?.rolledBack &&
      !(tool === "apply_and_verify" && isInProgressCheck);
    const paths = allowWriteRecord ? changedPaths(tool, args) : [];

    // 查询历史旧 checkId 或命中历史幂等回执时，不覆盖当前任务的最新 lastCheck / lastCheckId
    const isStaleCheckQuery =
      receipt?.checkId !== undefined &&
      task.lastCheckId !== undefined &&
      receipt.checkId !== task.lastCheckId &&
      (tool === "check_status" || !!receipt.deduplicated);
    const shouldUpdateLastCheck = !isStaleCheckQuery;
    const lastCheck = shouldUpdateLastCheck
      ? (receipt?.status ?? (checking && !ok ? "failed" : undefined))
      : undefined;
    const nextLastCheckId =
      shouldUpdateLastCheck && receipt?.checkId ? receipt.checkId : undefined;
    const { calls, failed, writes } = task.stats;

    const finishedIds = (batch ?? (receipt ? [receipt] : []))
      .filter(item => item.status !== "queued" && item.status !== "running")
      .flatMap(item => item.checkId ? [item.checkId] : []);
    const nextRecordedCheckIds = finishedIds.length
      ? [...new Set([...(task.recordedCheckIds ?? []), ...finishedIds])].slice(-maxRecordedChecks)
      : task.recordedCheckIds;

    this.save({
      ...task,
      agentCalls: task.agentCalls + Number(ok && AGENT_CALL_TOOLS.has(tool)),
      ...(lastCheck ? { lastCheck } : {}),
      ...(nextLastCheckId ? { lastCheckId: nextLastCheckId } : {}),
      ...(nextRecordedCheckIds ? { recordedCheckIds: nextRecordedCheckIds } : {}),
      changedFiles: paths.length
        ? this.paths(task, [...task.changedFiles, ...paths])
        : task.changedFiles,
      stats: {
        calls: calls + Number(tool !== "panel_delegate"),
        failed: failed + Number(!effectiveOk),
        writes: writes + Number(paths.length > 0),
      },
      updatedAt: Date.now(),
    });
  }

  private baseline(projectId: string) {
    try {
      const { cwd, gitDir } = this.box.gitRepository(projectId, "gitRead");
      const head = execFileSync("git", [
        "--git-dir=" + gitDir, "--work-tree=" + cwd, "rev-parse", "--verify", "HEAD",
      ], {
        cwd, encoding: "utf8", timeout: 2000, maxBuffer: 1024,
        env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0" },
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return taskSchema.shape.baseline.parse(head);
    } catch {
      return null;
    }
  }

  private buildHandoff(
    task: Task,
    visibleBaseline: string | null,
    visibleFiles: string[],
  ): TaskHandoff {
    const depEval = this.evaluateDependencies(task);
    const mergedBlockers = [
      ...(task.blockers ?? []),
      ...depEval.blockerMessages,
    ];
    const progress =
      task.progress ??
      (task.status === "closed"
        ? "已完成并关闭"
        : visibleFiles.length > 0
          ? `进行中（已记录 ${visibleFiles.length} 个变更文件）`
          : "进行中");
    const nextSteps =
      task.nextSteps && task.nextSteps.length > 0
        ? [...task.nextSteps]
        : depEval.status !== "ready"
          ? ["等待或核查前置依赖任务状态后再继续写入"]
          : task.lastCheck === "failed" || task.lastCheck === "timed_out"
            ? ["检查最近失败的验证回执并修复问题"]
            : ["使用增量 context_pack 读取最新变更后继续开发"];

    return {
      goal: task.goal,
      progress,
      workspaceId: task.workspaceId ?? null,
      baseline: visibleBaseline,
      completedItems: [...(task.completedItems ?? [])],
      latestChangedFiles: visibleFiles.slice(-20),
      lastCheck: task.lastCheck ?? null,
      lastCheckId: task.lastCheckId ?? null,
      pendingItems: [...(task.pendingItems ?? [])],
      blockers: mergedBlockers,
      nextSteps,
      dependencyStatus: depEval.status,
      dependencies: depEval.items,
    };
  }

  private view(task: Task) {
    const { rootKey: _rk, recordedCheckIds: _rc, cleanedProjectKey, ...view } = task;
    const project = this.box.config().projects.find((p) => p.id === task.projectId);
    const visibleBaseline = project?.permissions.gitRead ? task.baseline : null;
    // 工作树已移除后只按原项目核验历史记录，不再解析或展示原文件路径。
    if (cleanedProjectKey) {
      this.scope(task.projectId, undefined, (root) => {
        if (task.status !== "closed" || !project?.permissions.allowWorktreeAccess ||
            cleanedProjectKey !== rootKey(root)) throw new Denied();
      });
    }
    const visibleFiles = cleanedProjectKey ? [] : this.paths(task, task.changedFiles);
    return {
      ...view,
      ...(cleanedProjectKey ? { workspaceCleaned: true } : {}),
      baseline: visibleBaseline,
      changedFiles: visibleFiles,
      stats: { ...task.stats },
      handoff: this.buildHandoff(task, visibleBaseline, visibleFiles),
    };
  }

  board(projectId?: string) {
    return this.tasks.flatMap((task) => {
      if (projectId !== undefined && task.projectId !== projectId) return [];
      try {
        return [this.view(task)];
      } catch {
        return [];
      }
    });
  }

  panelBoard() {
    return this.board().map(task => {
      if (!task.workspaceId || task.workspaceCleaned) return task;
      const main = this.box.workspaceRoot(task.projectId);
      const linkedPath = this.box.inWorkspace(task.projectId, task.workspaceId,
        () => this.box.workspaceRoot(task.projectId));
      return linkedPath === main ? task : { ...task, linkedPath };
    });
  }

  private close(task: Task, summary = task.summary) {
    if (task.status !== "open") throw new Denied("任务已关闭");
    if (this.activeTransactions.get(task.rootKey)?.size)
      throw new Denied("工作区存在未结束的后台验证事务，暂不允许关闭任务");
    const next: Task = {
      ...task, status: "closed", summary, updatedAt: Date.now(), leaseUntil: 0,
    };
    this.save(next);
    return next;
  }

  async closeFromPanel(
    input: z.infer<typeof closeTask.input>,
    isChecking?: (root: string) => boolean,
  ) {
    const { projectId, taskId, workspaceId } = input;
    const task = this.tasks.find(t => t.projectId === projectId && t.taskId === taskId);
    if (!task || task.cleanedProjectKey || task.workspaceId !== workspaceId ||
        task.status !== input.status || task.updatedAt !== input.updatedAt)
      throw new Denied("任务已变化，请刷新后重新确认");
    const root = this.scope(projectId, workspaceId, dir => dir);
    if (rootKey(root) !== task.rootKey) throw new Denied("任务工作区已改变");
    if (this.writers.has(root) || this.hasActiveTransaction(root))
      throw new Denied("工作区正在写入或验证，请稍后重试");
    if (!input.cleanup) {
      this.close(task);
      return { cleaned: false };
    }
    if (!workspaceId || root === this.box.workspaceRoot(projectId))
      throw new Denied("主工作区不可清理");
    const discard = input.deletion?.discardChanges === true;
    const confirmed = new Map(input.deletion?.otherOpenTasks.map(t => [t.taskId, t.updatedAt]));
    const verifySharedTasks = () => {
      const others = this.tasks.filter(t =>
        t !== task && t.rootKey === task.rootKey && t.status === "open");
      if (!discard && others.length) throw new Denied("工作区仍有其他进行中的任务");
      if (others.length !== confirmed.size || others.some(t =>
        t.projectId !== projectId || t.workspaceId !== workspaceId ||
        confirmed.get(t.taskId) !== t.updatedAt))
        throw new Denied("关联任务已变化，请刷新后重新确认");
    };
    verifySharedTasks();

    const authorize = () => this.box.inWorkspace(projectId, workspaceId, () => {
      this.box.project(projectId, "gitRead");
      this.box.project(projectId, "fsDelete");
      return this.box.gitRepository(projectId, "gitWrite");
    });
    const target = authorize();
    this.writers.set(root, "cleanup");
    try {
      const blocker = await cleanupBlocker(this.box, projectId, workspaceId, target, discard)
        .catch(() => "无法核实工作区状态");
      if (blocker) throw new Denied(blocker + "，未清理");
      if (isChecking?.(root)) throw new Denied("工作区有排队或运行中的检查，未清理");
      const current = authorize();
      const main = this.box.gitRepository(projectId, "gitWrite");
      if (current.cwd !== root || current.gitDir !== target.gitDir || main.cwd === root ||
          !this.tasks.includes(task) || this.hasActiveTransaction(root))
        throw new Denied("任务或工作区已变化，请刷新后重新确认");
      verifySharedTasks();
      try {
        await removeLinkedWorktree(main, root, discard);
      } catch {
        throw new Denied("Git 删除工作树失败，请检查工作树状态后重试");
      }
      const cleanedProjectKey = rootKey(main.cwd);
      const now = Date.now();
      this.persist(this.tasks.map(t =>
        t.projectId === projectId && t.workspaceId === workspaceId &&
        t.rootKey === task.rootKey && !t.cleanedProjectKey
          ? { ...t, cleanedProjectKey, status: "closed", leaseUntil: 0, updatedAt: now } : t,
      ));
      return { cleaned: true };
    } finally {
      this.writers.delete(root);
    }
  }

  completionStats(): { completedTotal: number; completedWithoutAgent: number } {
    let completedTotal = 0;
    let completedWithoutAgent = 0;
    for (const t of this.tasks) {
      if (t.status === "closed") {
        completedTotal += 1;
        if (t.agentCalls === 0) completedWithoutAgent += 1;
      }
    }
    return { completedTotal, completedWithoutAgent };
  }

  register(add: Register): void {
    add("task_create", "创建持久任务并记录当前提交基线", {
      projectId: idSchema,
      workspaceId: idSchema.optional(),
      goal,
      summary: summary.default(""),
      progress: progressSchema.optional(),
      completedItems: itemList.optional(),
      pendingItems: itemList.optional(),
      blockers: itemList.optional(),
      nextSteps: itemList.optional(),
      dependencies: dependenciesSchema.optional(),
    }, ({
      projectId, workspaceId, goal, summary,
      progress, completedItems, pendingItems, blockers, nextSteps, dependencies,
    }) =>
      this.scope(projectId, workspaceId, (root) => {
        if (this.writers.get(root) === "cleanup") throw new Denied("工作区正在清理");
        const validatedDeps = dependencies
          ? this.validateDependencies(undefined, dependencies)
          : undefined;
        const now = Date.now();
        const task: Task = {
          taskId: "task_" + randomUUID(),
          projectId,
          goal,
          summary,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          ...(progress !== undefined ? { progress } : {}),
          ...(completedItems !== undefined ? { completedItems } : {}),
          ...(pendingItems !== undefined ? { pendingItems } : {}),
          ...(blockers !== undefined ? { blockers } : {}),
          ...(nextSteps !== undefined ? { nextSteps } : {}),
          ...(validatedDeps && validatedDeps.length > 0 ? { dependencies: validatedDeps } : {}),
          rootKey: rootKey(root),
          baseline: this.baseline(projectId),
          changedFiles: [],
          stats: { calls: 0, failed: 0, writes: 0 },
          agentCalls: 0,
          status: "open",
          createdAt: now,
          updatedAt: now,
          leaseUntil: 0,
        };
        this.save(task);
        return this.view(task);
      }),
    );
    add("task_resume", "恢复未关闭任务的上下文与跨聊天交接摘要", key, ({ projectId, taskId }) =>
      this.view(this.open(projectId, taskId)),
    );
    add("task_update", "更新任务目标、摘要、进度、交接清单或跨项目依赖", {
      ...key,
      goal: goal.optional(),
      summary: summary.optional(),
      progress: progressSchema.optional(),
      completedItems: itemList.optional(),
      pendingItems: itemList.optional(),
      blockers: itemList.optional(),
      nextSteps: itemList.optional(),
      dependencies: dependenciesSchema.optional(),
    }, ({
      projectId, taskId, goal, summary,
      progress, completedItems, pendingItems, blockers, nextSteps, dependencies,
    }) => {
      const task = this.open(projectId, taskId);
      if (
        goal === undefined &&
        summary === undefined &&
        progress === undefined &&
        completedItems === undefined &&
        pendingItems === undefined &&
        blockers === undefined &&
        nextSteps === undefined &&
        dependencies === undefined
      ) {
        throw new Denied("缺少任务更新内容");
      }
      const validatedDeps =
        dependencies !== undefined
          ? this.validateDependencies(taskId, dependencies)
          : task.dependencies;
      const next: Task = {
        ...task,
        goal: goal ?? task.goal,
        summary: summary ?? task.summary,
        ...(progress !== undefined ? { progress } : {}),
        ...(completedItems !== undefined ? { completedItems } : {}),
        ...(pendingItems !== undefined ? { pendingItems } : {}),
        ...(blockers !== undefined ? { blockers } : {}),
        ...(nextSteps !== undefined ? { nextSteps } : {}),
        ...(validatedDeps !== undefined ? { dependencies: validatedDeps } : {}),
        updatedAt: Date.now(),
      };
      this.save(next);
      return this.view(next);
    });
    add("task_board", "列出授权任务和统计", { projectId: idSchema.optional() }, ({ projectId }) => {
      const tasks = this.board(projectId);
      const open = tasks.filter((t) => t.status === "open").length;
      return { tasks, stats: { total: tasks.length, open, closed: tasks.length - open } };
    });
    add("task_close", "关闭任务并释放写租约", {
      ...key, summary: summary.optional(),
    }, ({ projectId, taskId, summary }) => {
      return this.view(this.close(this.open(projectId, taskId), summary));
    });
  }
}
