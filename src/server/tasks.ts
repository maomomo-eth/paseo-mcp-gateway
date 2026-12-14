import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { idSchema } from "../shared/types";
import { atomic } from "./config-store";
import type { Register } from "./mcp-server";
import { Denied, existing, Sandbox } from "./sandbox";
import { parseUnifiedDiff } from "./tools/batch-tools";

const leaseMs = 60_000;
const maxFiles = 100;
const maxTasks = 200;
const permissions = [
  "fsRead", "gitRead", "fsWrite", "fsDelete", "gitWrite", "gitPush", "runChecks",
] as const;
const goal = z.string().trim().min(1).max(240);
const summary = z.string().trim().max(1600);
const key = { projectId: idSchema, taskId: idSchema };
const count = z.int().nonnegative();
const taskSchema = z.strictObject({
  ...key,
  workspaceId: idSchema.optional(),
  rootKey: z.string().regex(/^[a-f0-9]{64}$/),
  goal,
  summary,
  baseline: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(),
  changedFiles: z.array(z.string().min(1).max(512)).max(maxFiles),
  stats: z.strictObject({ calls: count, failed: count, writes: count }),
  agentCalls: count.default(0),
  lastCheck: z.enum(["ok", "passed", "failed", "cancelled", "queued", "running", "timed_out"]).optional(),
  status: z.enum(["open", "closed"]),
  createdAt: count,
  updatedAt: count,
  leaseUntil: count,
});
type Task = z.infer<typeof taskSchema>;

function rootKey(root: string) {
  return createHash("sha256").update(root, "utf8").digest("hex");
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
  private readonly file: string;
  private tasks: Task[] = [];

  constructor(private readonly box: Sandbox) {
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
    fs.mkdirSync(this.box.dataDir, { recursive: true, mode: 0o700 });
    atomic(this.file, next);
    this.tasks = next;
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

  resolve(projectId: string, taskId?: string, workspaceId?: string): string | undefined {
    if (taskId === undefined) return workspaceId;
    const task = this.open(projectId, taskId);
    if (workspaceId !== undefined && task.workspaceId !== workspaceId)
      throw new Denied("任务与工作树不匹配");
    return task.workspaceId;
  }

  claim(projectId: string, root: string, taskId?: string): void {
    const task = taskId === undefined ? undefined : this.open(projectId, taskId);
    const hash = rootKey(root);
    if (task && task.rootKey !== hash) throw new Denied("任务与写入目录不匹配");
    const now = Date.now();
    if (this.tasks.some((t) =>
      t.rootKey === hash && t.status === "open" &&
      t.leaseUntil > now && t.taskId !== taskId
    )) throw new Denied("工作区已有其他任务的写租约");
    // 匿名请求仅检查任务租约，执行中的并发写由调用方互斥。
    if (task) this.save({ ...task, leaseUntil: now + leaseMs });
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
    const receipt = checking && ok ? z.object({
      status: taskSchema.shape.lastCheck,
      deduplicated: z.boolean().optional(),
      apply: z.object({ rolledBack: z.boolean() }).optional(),
    }).safeParse(result).data : undefined;
    const paths = ok && !receipt?.deduplicated && !receipt?.apply?.rolledBack
      ? changedPaths(tool, args) : [];
    const lastCheck = receipt?.status ?? (checking && !ok ? "failed" : undefined);
    const { calls, failed, writes } = task.stats;
    this.save({
      ...task,
      agentCalls: task.agentCalls + Number(ok && (tool.startsWith("paseo_") || tool === "panel_delegate")),
      ...(lastCheck ? { lastCheck } : {}),
      changedFiles: paths.length
        ? this.paths(task, [...task.changedFiles, ...paths])
        : task.changedFiles,
      stats: {
        calls: calls + Number(tool !== "panel_delegate"),
        failed: failed + Number(!ok),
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

  private view(task: Task) {
    const { rootKey: _, ...view } = task;
    const project = this.box.config().projects.find((p) => p.id === task.projectId);
    return {
      ...view,
      baseline: project?.permissions.gitRead ? task.baseline : null,
      changedFiles: this.paths(task, task.changedFiles),
      stats: { ...task.stats },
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

  register(add: Register): void {
    add("task_create", "创建持久任务并记录当前提交基线", {
      projectId: idSchema, workspaceId: idSchema.optional(), goal, summary: summary.default(""),
    }, ({ projectId, workspaceId, goal, summary }) =>
      this.scope(projectId, workspaceId, (root) => {
        const now = Date.now();
        const task: Task = {
          taskId: "task_" + randomUUID(), projectId, goal, summary,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          rootKey: rootKey(root), baseline: this.baseline(projectId),
          changedFiles: [], stats: { calls: 0, failed: 0, writes: 0 }, agentCalls: 0,
          status: "open", createdAt: now, updatedAt: now, leaseUntil: 0,
        };
        this.save(task);
        return this.view(task);
      }),
    );
    add("task_resume", "恢复未关闭任务的上下文", key, ({ projectId, taskId }) =>
      this.view(this.open(projectId, taskId)),
    );
    add("task_update", "更新任务目标或摘要", {
      ...key, goal: goal.optional(), summary: summary.optional(),
    }, ({ projectId, taskId, goal, summary }) => {
      const task = this.open(projectId, taskId);
      if (goal === undefined && summary === undefined) throw new Denied("缺少任务更新内容");
      const next = {
        ...task, goal: goal ?? task.goal, summary: summary ?? task.summary, updatedAt: Date.now(),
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
      const task = this.open(projectId, taskId);
      const next: Task = {
        ...task, status: "closed", summary: summary ?? task.summary, updatedAt: Date.now(), leaseUntil: 0,
      };
      this.save(next);
      return this.view(next);
    });
  }
}
