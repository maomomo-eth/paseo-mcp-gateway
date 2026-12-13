import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { idSchema } from "../shared/types";
import { atomic } from "./config-store";
import { Denied, Sandbox } from "./sandbox";
import type { Tasks } from "./tasks";

interface Dispatch {
  taskId?: string;
  operationId?: string;
  timeoutMs?: number;
}
export interface Task extends Dispatch {
  provider: string;
  model?: string;
  modeId?: string;
  prompt: string;
  worktree?: boolean;
  workspaceId?: string;
  worktreeId?: string;
}
type Status =
  | "running"
  | "idle"
  | "completed"
  | "failed"
  | "waiting_permission";
interface AgentInfo {
  agentId: string;
  cwd: string;
  provider: string;
  model: string | null;
  modeId: string | null;
  status: Status;
}
interface WorkspaceInfo {
  workspaceId: string;
  projectRootPath: string;
  cwd: string;
  kind: string;
  status: string;
}
type BeforeCreate = (workspace?: WorkspaceInfo) => void;
export interface PaseoHostAdapter {
  list(): Promise<{ provider: string; models: string[]; modes: string[] }[]>;
  listWorkspaces(): Promise<WorkspaceInfo[]>;
  listAgents(): Promise<AgentInfo[]>;
  describe(id: string): Promise<AgentInfo | null>;
  output(id: string): Promise<string>;
  spawn(root: string, task: Task, beforeCreate?: BeforeCreate): Promise<string>;
  send(id: string, prompt: string): Promise<void>;
}

type Api = PluginHandlerContext["paseo"];
type Snapshot = Awaited<
  ReturnType<Api["agents"]["list"]>
>["entries"][number]["agent"];

type WorkspaceSnapshot = Awaited<
  ReturnType<Api["workspaces"]["list"]>
>["entries"][number];

function workspaceInfo(w: WorkspaceSnapshot): WorkspaceInfo {
  return {
    workspaceId: w.id,
    projectRootPath: w.projectRootPath,
    cwd: w.workspaceDirectory,
    kind: w.workspaceKind,
    status: w.status,
  };
}

function agentInfo(a: Snapshot): AgentInfo {
  return {
    agentId: a.id,
    cwd: a.cwd,
    provider: a.provider,
    model: a.model,
    modeId: a.currentModeId,
    status: a.pendingPermissions.length
      ? "waiting_permission"
      : a.status === "error"
        ? "failed"
        : a.status === "closed"
          ? "completed"
          : a.status === "idle"
            ? "idle"
            : "running",
  };
}

async function pages<T, R>(
  fetch: (page: { limit: number; cursor?: string }) => Promise<{
    entries: T[];
    pageInfo: { hasMore: boolean; nextCursor: string | null };
  }>,
  project: (entry: T) => R,
) {
  const result: R[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const { entries, pageInfo } = await fetch({ limit: 100, cursor });
    result.push(...entries.map(project));
    if (!pageInfo.hasMore) return result;
    if (!pageInfo.nextCursor || seen.has(pageInfo.nextCursor))
      throw new Denied("Paseo 分页异常，请重试");
    cursor = pageInfo.nextCursor;
    seen.add(cursor);
  }
}

// Paseo 0.21：公开 SDK 由 RPC 上下文提供，版本相关的转换仅放在这里。
export class PaseoAdapter implements PaseoHostAdapter {
  constructor(private api: () => Api) {}
  async listWorkspaces() {
    const { workspaces } = this.api();
    return pages(
      (page) => workspaces.list({ page }),
      workspaceInfo,
    );
  }
  async listAgents() {
    const { agents } = this.api();
    return pages(
      (page) => agents.list({ page, includeBackground: true }),
      ({ agent }) => agentInfo(agent),
    );
  }
  async list() {
    const { providers } = this.api();
    const available = (await providers.listAvailable()).providers.filter(
      (p) => p.available,
    );
    return Promise.all(
      available.map(async ({ provider }) => {
        const [modelsResult, modesResult] = await Promise.all([
          providers.listModels(provider).catch(() => null),
          providers.listModes(provider).catch(() => null),
        ]);
        return {
          provider,
          models:
            modelsResult?.models
              ?.filter((m) => m.isSelectable !== false)
              .map((m) => m.id) ?? [],
          modes: modesResult?.modes?.map((m) => m.id) ?? [],
        };
      }),
    );
  }
  async spawn(root: string, t: Task, beforeCreate?: BeforeCreate) {
    const provider = t.provider;
    const info = (await this.list()).find((p) => p.provider === provider);
    if (!info) throw new Denied("Provider 不可用");
    const model = t.model ?? info.models[0];
    if (!model || !info.models.includes(model)) throw new Denied("模型不可用");
    const workspace =
      t.workspaceId !== undefined
        ? this.api().workspaces.ref(t.workspaceId)
        : undefined;
    const checkWorkspace = (snapshot: WorkspaceSnapshot | null) => {
      if (!snapshot || snapshot.id !== t.workspaceId)
        throw new Denied("工作区不存在或未授权");
      beforeCreate?.(workspaceInfo(snapshot));
      return snapshot.workspaceDirectory;
    };
    const cwd = workspace ? checkWorkspace(await workspace.refresh()) : root;
    if (t.modeId) {
      const modesResult = await this.api()
        .providers.listModes(provider, { cwd })
        .catch(() => null);
      const hasError =
        !!modesResult &&
        "error" in modesResult &&
        Boolean((modesResult as { error?: unknown }).error);
      const availableModes = modesResult?.modes?.map((m) => m.id);
      if (hasError || !availableModes || !availableModes.includes(t.modeId))
        throw new Denied("模式不可用");
      // 模式按目录查询，创建前重新确认工作区归属及目录没有变化。
      if (workspace && checkWorkspace(await workspace.refresh()) !== cwd)
        throw new Denied("工作区目录已变更，请重试");
    }
    const options = {
      config: {
        provider: provider + "/" + model,
        ...(t.modeId ? { modeId: t.modeId } : {}),
      },
      prompt: t.prompt,
    };
    if (workspace) return (await workspace.agents.create(options)).id;
    beforeCreate?.();
    const handle = await this.api().agents.create({
      ...options,
      cwd,
      worktree: t.worktree
        ? { mode: "branch-off", newBranch: "gateway-" + randomUUID() }
        : undefined,
    });
    return handle.id;
  }
  async send(id: string, prompt: string) {
    await this.api()
      .agents.ref(id)
      .send(prompt, { activeTurnBehavior: "queue" });
  }
  async describe(id: string) {
    const result = await this.api().agents.ref(id).refresh();
    return result ? agentInfo(result.agent) : null;
  }
  async output(id: string) {
    const agent = this.api().agents.ref(id);
    const page = await agent.timeline.refetch({ direction: "tail", limit: 40 });
    let output = "";
    for (const { item } of page.entries) {
      if (item.type === "assistant_message") output = item.text.slice(-32000);
    }
    return output;
  }
}

export class MockAdapter implements PaseoHostAdapter {
  private tasks = new Map<
    string,
    { cwd: string; modeId: string | null; until: number; text: string }
  >();
  async listWorkspaces() {
    const dirs = new Set(Array.from(this.tasks.values(), (t) => t.cwd));
    return Array.from(dirs, (cwd, i) => ({
      workspaceId: "mock-" + i,
      cwd,
      projectRootPath: cwd,
      kind: "directory",
      status: "done",
    }));
  }
  async listAgents() {
    return Array.from(this.tasks.keys(), (id) => this.info(id)!);
  }
  async list() {
    return [
      {
        provider: "mock",
        models: ["echo"],
        modes: ["auto-review", "full-access"],
      },
    ];
  }
  async spawn(cwd: string, t: Task, beforeCreate?: BeforeCreate) {
    if (t.provider !== "mock" || (t.model && t.model !== "echo") || t.worktree)
      throw new Denied("Mock 仅支持 mock/echo，不创建工作树");
    if (t.modeId && !["auto-review", "full-access"].includes(t.modeId))
      throw new Denied("模式不可用");
    const workspace =
      t.workspaceId === undefined
        ? undefined
        : (await this.listWorkspaces()).find(
            (w) => w.workspaceId === t.workspaceId,
          );
    beforeCreate?.(workspace);
    if (t.workspaceId !== undefined && !workspace)
      throw new Denied("工作区不存在或未授权");
    const id = randomUUID();
    this.tasks.set(id, {
      cwd: workspace?.cwd ?? cwd,
      modeId: t.modeId ?? null,
      until: 0,
      text: "",
    });
    await this.send(id, t.prompt);
    return id;
  }
  async send(id: string, prompt: string) {
    const task = this.tasks.get(id);
    if (!task) throw new Denied("Agent 不存在");
    task.until = Date.now() + 300;
    task.text = "Mock: " + prompt.slice(0, 4000);
  }
  private info(agentId: string): AgentInfo | null {
    const task = this.tasks.get(agentId);
    if (!task) return null;
    return {
      agentId,
      cwd: task.cwd,
      provider: "mock",
      model: "echo",
      modeId: task.modeId,
      status: Date.now() < task.until ? "running" : "completed",
    };
  }
  async describe(id: string) {
    return this.info(id);
  }
  async output(id: string) {
    const task = this.tasks.get(id);
    if (!task) throw new Denied("Agent 不存在");
    return Date.now() < task.until ? "" : task.text;
  }
}

function defaultMode(modes: string[], provider: string) {
  const prefix = provider + "/";
  return (
    modes.find((mode) => mode.startsWith(prefix))?.slice(prefix.length) ??
    modes.find((mode) => !mode.includes("/"))
  );
}

const maxOwners = 2000;
const digest = (...values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values), "utf8").digest("hex");
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const ownerSchema = z.strictObject({
  projectId: idSchema,
  root: z.string().min(1).max(4096).refine(path.isAbsolute),
  cwd: z.string().min(1).max(4096).refine(path.isAbsolute).optional(),
  taskId: idSchema.optional(),
  worktreeId: idSchema.optional(),
  workspaceId: z.string().min(1).max(200).optional(),
  operationId: idSchema.optional(),
  fingerprint: hash.optional(),
  sent: z.array(z.tuple([hash, hash])).max(64).optional(),
  provider: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/),
  model: z.string().min(1).max(200).optional(),
  modeId: z
    .string()
    .regex(/^[a-zA-Z0-9_.:-]{1,100}$/)
    .optional(),
});
type Owner = z.infer<typeof ownerSchema>;
const ownersSchema = z
  .array(z.tuple([z.string().min(1).max(200), ownerSchema]))
  .max(maxOwners);
const busy = (s: Status) => s === "running" || s === "waiting_permission";
type Job = { projectId: string; run: () => Promise<boolean> };

export class Bridge {
  private owners = new Map<string, Owner>();
  private readonly file: string;
  private restored = false;
  private active = new Set<string>();
  private queue: Job[] = [];
  private draining = false;
  private lastProject?: string;
  private readonly pending = new Set<string>();
  constructor(
    private box: Sandbox,
    private adapter: PaseoHostAdapter,
    private sessionToken: () => string | undefined = () => "standalone",
    private tasks?: Tasks,
  ) {
    this.file = path.join(box.dataDir, "agents.json");
    try {
      const st = fs.lstatSync(this.file);
      if (!st.isFile() || st.nlink !== 1 || st.size > 32 * 1024 * 1024) return;
      const rows = ownersSchema.parse(
        JSON.parse(fs.readFileSync(this.file, "utf8")),
      );
      const owners = new Map(rows);
      if (owners.size === rows.length) this.owners = owners;
    } catch {
      // 首次启动或记录损坏时，不授予任何历史 Agent 写权限。
    }
  }
  projectOf(id: string) {
    return this.owners.get(id)?.projectId;
  }
  private boundRoot(projectId: string, taskId?: string, worktreeId?: string) {
    if (taskId && !this.tasks) throw new Denied("任务服务不可用");
    const target = this.tasks?.resolve(projectId, taskId, worktreeId) ?? worktreeId;
    return this.box.inWorkspace(projectId, target, () => this.box.workspaceRoot(projectId));
  }
  private check(owner: Owner) {
    const project = this.box.project(
      owner.projectId,
      "allowAgentOrchestration",
    );
    const allowed = project.allowedProviders;
    if (
      project.rootPath !== owner.root ||
      (allowed.length &&
        !allowed.includes(owner.provider) &&
        !(owner.model && allowed.includes(owner.provider + "/" + owner.model)))
    )
      throw new Denied("项目或模型已被限制");
    if (owner.modeId) {
      const modes = project.allowedModes;
      if (
        !modes.includes(owner.modeId) &&
        !modes.includes(owner.provider + "/" + owner.modeId)
      )
        throw new Denied("该项目未授权使用指定模式");
    }
    this.box.validatePath(owner.projectId, ".", "allowAgentOrchestration");
    if ((owner.taskId || owner.worktreeId) &&
        this.boundRoot(owner.projectId, owner.taskId, owner.worktreeId) !== owner.cwd)
      throw new Denied("任务工作区已变更");
    return project;
  }
  private owner(id: string) {
    const current = this.owners.get(id);
    if (!current) throw new Denied("非本网关创建的 Agent");
    this.check(current);
    return current;
  }
  list() {
    return this.adapter.list();
  }
  async listWorkspaces(projectId?: string) {
    if (projectId) this.box.project(projectId, "allowAgentOrchestration");
    const entries = await this.adapter.listWorkspaces();
    const resolve = this.box.agentScope(projectId);
    return entries.flatMap(({ projectRootPath, ...w }) => {
      const id = resolve(w.cwd);
      return id && resolve(projectRootPath) === id
        ? [{ ...w, projectId: id }]
        : [];
    });
  }
  private authorize(a: AgentInfo, resolve = this.box.agentScope()) {
    const owner = this.owners.get(a.agentId);
    if (owner) this.check(owner);
    const projectId = resolve(a.cwd);
    if (!projectId || (owner && (owner.projectId !== projectId ||
        (owner.cwd && owner.cwd !== a.cwd))))
      throw new Denied("Agent 不存在或未授权");
    return {
      projectId, managedByGateway: !!owner,
      ...(owner?.taskId ? { taskId: owner.taskId } : {}),
      ...(owner?.worktreeId ? { worktreeId: owner.worktreeId } : {}),
      ...(owner?.workspaceId ? { workspaceId: owner.workspaceId } : {}),
    };
  }
  async listAgents(projectId?: string) {
    if (projectId) this.box.project(projectId, "allowAgentOrchestration");
    const entries = await this.adapter.listAgents();
    const resolve = this.box.agentScope(projectId);
    return entries.flatMap((a) => {
      try {
        return [{ ...a, ...this.authorize(a, resolve) }];
      } catch (e) {
        if (e instanceof Denied) return [];
        throw e;
      }
    });
  }
  private async lookup(id: string) {
    const a = await this.adapter.describe(id);
    if (!a || a.agentId !== id) throw new Denied("Agent 不存在或未授权");
    return a;
  }
  // 每轮各项目只取队首，名额占满时也允许其他项目向运行中的 Agent 追加。
  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        let progressed = false;
        const projects = new Set(this.queue.map((job) => job.projectId));
        if (this.lastProject && projects.delete(this.lastProject))
          projects.add(this.lastProject);
        for (const project of projects) {
          const job = this.queue.find((j) => j.projectId === project);
          if (job && await job.run()) {
            this.queue = this.queue.filter((j) => j !== job);
            progressed = true;
          }
        }
        if (!progressed && this.queue.length) await sleep(100);
      }
    } finally {
      this.draining = false;
    }
  }

  private schedule<T extends object>(
    projectId: string,
    options: Dispatch,
    signal: AbortSignal | undefined,
    panel: boolean,
    fn: (verify: () => void) => Promise<T | undefined>,
  ): Promise<T> {
    if (signal?.aborted) throw new Denied("请求已取消");
    const session = panel ? undefined : this.sessionToken();
    const initialWebFirst = this.box.config().webFirst;
    const deadline = Date.now() + Math.min(options.timeoutMs ?? 30000, 120000);
    let expired = false;
    const verify = () => {
      if (signal?.aborted) throw new Denied("请求已取消");
      if (expired || Date.now() >= deadline) throw new Denied("Agent 调度超时");
      if (panel) return;
      if (!session || session !== this.sessionToken()) throw new Denied("授权已失效");
      // 旧版独立调用没有任务服务，网页入口另由 catalog 控制。
      if (this.box.config().webFirst && (this.tasks || !initialWebFirst))
        throw new Denied("网页优先模式已关闭 Agent 调度");
    };
    verify();
    if (this.queue.length >= 32 || this.queue.filter((j) => j.projectId === projectId).length >= 8)
      throw new Denied("Agent 调度队列已满");
    return new Promise<T>((resolve, reject) => {
      let stop: () => void;
      const cancelled = new Promise<void>((done) => { stop = done; });
      const cancel = () => {
        expired = true;
        stop();
        this.queue = this.queue.filter((j) => j !== job);
        reject(new Denied(signal?.aborted ? "请求已取消" : "Agent 调度超时"));
        cleanup();
      };
      const timer = setTimeout(cancel, deadline - Date.now());
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const job: Job = {
        projectId,
        run: async () => {
          try {
            verify();
            const value = await Promise.race([fn(verify), cancelled]);
            verify();
            if (!value) {
              if (options.taskId || options.operationId || options.timeoutMs) return false;
              throw new Denied("Agent 并发已满");
            }
            this.lastProject = projectId;
            resolve(value);
          } catch (error) {
            reject(error);
          }
          cleanup();
          return true;
        },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.queue.push(job);
      void this.drain();
    });
  }

  private async reserve(id?: string) {
    if (!this.restored && this.owners.size) {
      for (const a of await this.adapter.listAgents()) {
        if (this.owners.has(a.agentId) && busy(a.status))
          this.active.add(a.agentId);
      }
    } else {
      for (const key of this.active) {
        const a = await this.adapter.describe(key);
        if (!a || !busy(a.status)) this.active.delete(key);
      }
    }
    this.restored = true;
    return (id && this.active.has(id)) ||
      this.active.size + this.pending.size < this.box.config().maxConcurrentAgents;
  }

  private persist(id: string, owner: Owner) {
    const next = new Map(this.owners);
    next.set(id, owner);
    if (next.size > maxOwners) {
      for (const key of next.keys()) {
        if (!this.active.has(key)) {
          next.delete(key);
          break;
        }
      }
    }
    try {
      atomic(this.file, Array.from(next));
    } catch {
      throw new Denied("Agent 操作已执行，但归属保存失败");
    }
    this.owners = next;
  }

  async delegate(projectId: string, taskId: string, provider: string, model?: string) {
    if (!ownerSchema.shape.provider.safeParse(provider).success ||
        !ownerSchema.shape.model.safeParse(model).success)
      throw new Denied("请明确指定可用的 Provider 和模型");
    const task = this.tasks?.board(projectId).find((t) => t.taskId === taskId);
    if (!task || task.status !== "open") throw new Denied("任务不存在或已关闭");
    return this.create(projectId, {
      provider, model, taskId,
      prompt: "任务目标：" + task.goal + "\n任务摘要：" + task.summary,
    }, undefined, true);
  }

  async spawn(projectId: string, task: Task, signal?: AbortSignal) {
    return this.create(projectId, { ...task }, signal, false);
  }

  private async create(projectId: string, task: Task, signal: AbortSignal | undefined, panel: boolean) {
    const { taskId, operationId, workspaceId } = task;
    if (task.worktree && (workspaceId || taskId || task.worktreeId))
      throw new Denied("指定任务或工作区不能与 worktree: true 同用");
    const worktreeId = this.tasks?.resolve(projectId, taskId, task.worktreeId) ?? task.worktreeId;
    const bound = !!(taskId || worktreeId);
    const cwd = this.boundRoot(projectId, taskId, worktreeId);
    const project = this.box.project(projectId, "allowAgentOrchestration");
    const modeId = task.modeId ?? defaultMode(project.defaultModes, task.provider);
    const fingerprint = digest(taskId, worktreeId, workspaceId, task.provider,
      task.model, modeId, !!task.worktree, task.prompt);
    const owner: Owner = {
      projectId, root: project.rootPath, provider: task.provider, model: task.model,
      modeId, taskId, worktreeId, workspaceId, operationId,
      cwd: bound || (!workspaceId && !task.worktree) ? cwd : undefined,
      fingerprint: taskId || operationId ? fingerprint : undefined,
    };
    this.check(owner);
    return this.schedule(projectId, task, signal, panel, async (authorized) => {
      const verify = () => {
        authorized();
        const current = this.check(owner);
        if (!task.modeId && defaultMode(current.defaultModes, task.provider) !== modeId)
          throw new Denied("默认 Agent 模式已变更，请重试");
        if (task.worktree) this.box.project(projectId, "gitWrite");
      };
      verify();
      for (const [agentId, prior] of this.owners) {
        if (prior.projectId !== projectId) continue;
        if (!(operationId && operationId === prior.operationId) &&
            !(taskId && taskId === prior.taskId && (panel || !operationId))) continue;
        if (prior.fingerprint !== fingerprint) {
          if (panel) continue;
          throw new Denied("操作 ID 或任务已用于其他调度");
        }
        const agent = await this.lookup(agentId);
        verify();
        this.authorize(agent);
        return { agentId };
      }
      const key = digest("spawn", projectId, operationId ?? taskId ?? randomUUID());
      if (this.pending.has(key) || !await this.reserve()) return;
      verify();
      try {
        const agentId = await this.adapter.spawn(
          cwd,
          { ...task, modeId },
          (workspace) => {
            verify();
            if (workspaceId) {
              const resolve = this.box.agentScope(projectId);
              if (!workspace || workspace.workspaceId !== workspaceId ||
                  resolve(workspace.cwd) !== projectId ||
                  resolve(workspace.projectRootPath) !== projectId ||
                  (bound && workspace.cwd !== cwd))
                throw new Denied("工作区不存在或未授权");
              owner.cwd = workspace.cwd;
            }
            // 在真正交给宿主时占位，超时的前置查询不能占用并发名额。
            this.pending.add(key);
          },
        );
        this.active.add(agentId);
        if (bound || workspaceId || task.worktree || operationId) {
          const actual = await this.adapter.describe(agentId);
          if (actual || bound || task.worktree || operationId) {
            if (!actual || actual.agentId !== agentId ||
                (owner.cwd && actual.cwd !== owner.cwd) ||
                (task.worktree && actual.cwd === cwd) ||
                this.box.agentScope(projectId)(actual.cwd) !== projectId)
              throw new Denied("Agent 实际目录未授权");
            owner.cwd = actual.cwd;
          }
        }
        this.persist(agentId, owner);
        if (panel && taskId) this.tasks?.record(taskId, "panel_delegate", { projectId }, true);
        verify();
        return { agentId };
      } finally {
        this.pending.delete(key);
      }
    });
  }

  async send(id: string, prompt: string, signal?: AbortSignal, options: Dispatch = {}) {
    const { projectId, taskId } = this.owner(id);
    if (options.taskId !== undefined && options.taskId !== taskId)
      throw new Denied("Agent 与任务不匹配");
    const key = digest("send", id, taskId, options.operationId, options.operationId ? null : prompt);
    const fingerprint = digest(prompt);
    return this.schedule(projectId, options, signal, false, async (verify) => {
      const owner = this.owner(id);
      const explicit = !!(options.operationId || options.taskId);
      const previous = explicit && owner.sent?.find(([k]) => k === key);
      if (!previous && (this.pending.has(key) || !await this.reserve(id))) return;
      verify();
      const agent = await this.lookup(id);
      verify();
      this.authorize(agent);
      if (previous) {
        if (previous[1] !== fingerprint) throw new Denied("操作 ID 已用于其他追加");
        return { accepted: true };
      }
      this.pending.add(key);
      try {
        await this.adapter.send(id, prompt);
        this.active.add(id);
        if (explicit) {
          const sent = (this.owners.get(id)?.sent ?? []).slice(-63);
          sent.push([key, fingerprint]);
          this.persist(id, { ...owner, sent });
        }
        return { accepted: true };
      } finally {
        this.pending.delete(key);
      }
    });
  }
  private async read(id: string) {
    if (this.owners.has(id)) this.owner(id);
    const agent = await this.lookup(id);
    this.authorize(agent);
    const output = await this.adapter.output(id);
    return { agent, output };
  }
  private progress({ agent, output }: { agent: AgentInfo; output: string }) {
    const { managedByGateway } = this.authorize(agent);
    return { status: agent.status, output, managedByGateway };
  }
  async status(id: string) {
    return this.progress(await this.read(id));
  }
  async wait(id: string, timeout: number, signal: AbortSignal) {
    const end = Date.now() + timeout;
    let current: Awaited<ReturnType<Bridge["read"]>> | undefined;
    do {
      if (signal.aborted) throw new Denied("等待已取消");
      const left = end - Date.now();
      if (left <= 0) break;
      const timeoutSignal = new AbortController();
      try {
        const state = await Promise.race([
          this.read(id),
          sleep(left, null, { signal: timeoutSignal.signal }),
        ]);
        if (!state) break;
        current = state;
      } finally {
        timeoutSignal.abort();
      }
      if (current.agent.status !== "running")
        return { ...this.progress(current), timedOut: false };
      await sleep(Math.min(500, Math.max(0, end - Date.now())), undefined, {
        signal,
      });
    } while (Date.now() < end);
    if (!current) {
      if (!this.owners.has(id))
        throw new Denied("等待超时，未能确认 Agent 归属");
      this.owner(id);
      return {
        status: "running",
        output: "",
        managedByGateway: true,
        timedOut: true,
      };
    }
    return { ...this.progress(current), timedOut: true };
  }
}
