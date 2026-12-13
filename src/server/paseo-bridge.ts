import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Denied, Sandbox } from "./sandbox";

export interface Task {
  provider: string;
  model?: string;
  modeId?: string;
  prompt: string;
  worktree?: boolean;
}
export interface Progress {
  status: "running" | "idle" | "completed" | "failed" | "waiting_permission";
  output: string;
}
export interface PaseoHostAdapter {
  list(): Promise<{ provider: string; models: string[]; modes: string[] }[]>;
  spawn(root: string, task: Task, beforeCreate?: () => void): Promise<string>;
  send(id: string, prompt: string): Promise<void>;
  status(id: string): Promise<Progress>;
}

// Paseo 0.21：公开 SDK 由 RPC 上下文提供，版本相关的转换仅放在这里。
export class PaseoAdapter implements PaseoHostAdapter {
  constructor(private api: () => PluginHandlerContext["paseo"]) {}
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
  async spawn(cwd: string, t: Task, beforeCreate?: () => void) {
    const provider = t.provider;
    const info = (await this.list()).find((p) => p.provider === provider);
    if (!info) throw new Denied("Provider 不可用");
    const model = t.model ?? info.models[0];
    if (!model || !info.models.includes(model)) throw new Denied("模型不可用");
    if (t.modeId) {
      const modesResult = await this.api()
        .providers.listModes(provider, { cwd })
        .catch(() => null);
      const availableModes = modesResult?.modes?.map((m) => m.id);
      if (!availableModes || !availableModes.includes(t.modeId))
        throw new Denied("模式不可用");
    }
    beforeCreate?.();
    const handle = await this.api().agents.create({
      cwd,
      config: {
        provider: provider + "/" + model,
        ...(t.modeId ? { modeId: t.modeId } : {}),
      },
      prompt: t.prompt,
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
  async status(id: string): Promise<Progress> {
    const agent = this.api().agents.ref(id);
    const snapshot = await agent.refresh();
    if (!snapshot) throw new Denied("Agent 不存在");
    const a = snapshot.agent;
    const page = await agent.timeline.refetch({ direction: "tail", limit: 40 });
    let output = "";
    for (const { item } of page.entries) {
      if (item.type === "assistant_message") output = item.text.slice(-32000);
    }
    return {
      status: a.pendingPermissions.length
        ? "waiting_permission"
        : a.status === "error"
          ? "failed"
          : a.status === "closed"
            ? "completed"
            : a.status === "idle"
              ? "idle"
              : "running",
      output,
    };
  }
}

export class MockAdapter implements PaseoHostAdapter {
  private tasks = new Map<string, { until: number; text: string }>();
  async list() {
    return [
      {
        provider: "mock",
        models: ["echo"],
        modes: ["auto-review", "full-access"],
      },
    ];
  }
  async spawn(_root: string, t: Task, beforeCreate?: () => void) {
    if (t.provider !== "mock" || (t.model && t.model !== "echo") || t.worktree)
      throw new Denied("Mock 仅支持 mock/echo，不创建工作树");
    if (t.modeId && !["auto-review", "full-access"].includes(t.modeId))
      throw new Denied("模式不可用");
    beforeCreate?.();
    const id = randomUUID();
    await this.send(id, t.prompt);
    return id;
  }
  async send(id: string, prompt: string) {
    this.tasks.set(id, {
      until: Date.now() + 300,
      text: "Mock: " + prompt.slice(0, 4000),
    });
  }
  async status(id: string): Promise<Progress> {
    const task = this.tasks.get(id)!;
    return Date.now() < task.until
      ? { status: "running", output: "" }
      : { status: "completed", output: task.text };
  }
}

function defaultMode(modes: string[], provider: string) {
  const prefix = provider + "/";
  return (
    modes.find((mode) => mode.startsWith(prefix))?.slice(prefix.length) ??
    modes.find((mode) => !mode.includes("/"))
  );
}

type Owner = {
  projectId: string;
  root: string;
  provider: string;
  model?: string;
  modeId?: string;
};
export class Bridge {
  private owners = new Map<string, Owner>();
  private active = new Set<string>();
  private queue = Promise.resolve();
  constructor(
    private box: Sandbox,
    private adapter: PaseoHostAdapter,
  ) {}
  projectOf(id: string) {
    return this.owners.get(id)?.projectId;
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
  // 串行预留名额，防止多个异步请求同时通过并发检查。
  private schedule<T>(fn: () => Promise<T>) {
    const result = this.queue.then(fn);
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  private async reserve(id?: string) {
    for (const key of this.active) {
      const s = await this.adapter.status(key);
      if (!["running", "waiting_permission"].includes(s.status))
        this.active.delete(key);
    }
    if (
      !(id && this.active.has(id)) &&
      this.active.size >= this.box.config().maxConcurrentAgents
    )
      throw new Denied("Agent 并发已满");
  }
  spawn(projectId: string, task: Task) {
    return this.schedule(async () => {
      const { rootPath: root, defaultModes } = this.box.project(
        projectId,
        "allowAgentOrchestration",
      );
      const modeId = task.modeId ?? defaultMode(defaultModes, task.provider);
      const owner = {
        projectId,
        root,
        provider: task.provider,
        model: task.model,
        modeId,
      };
      this.check(owner);
      await this.reserve();
      const verifyBeforeCreate = () => {
        const current = this.check(owner);
        if (
          !task.modeId &&
          defaultMode(current.defaultModes, task.provider) !== modeId
        )
          throw new Denied("默认 Agent 模式已变更，请重试");
        if (task.worktree) this.box.project(projectId, "gitWrite");
      };
      verifyBeforeCreate();
      const agentId = await this.adapter.spawn(
        root,
        { ...task, modeId },
        verifyBeforeCreate,
      );
      this.owners.set(agentId, owner);
      this.active.add(agentId);
      return { agentId };
    });
  }
  send(id: string, prompt: string) {
    return this.schedule(async () => {
      this.owner(id);
      await this.reserve(id);
      this.owner(id);
      await this.adapter.send(id, prompt);
      this.active.add(id);
      return { accepted: true };
    });
  }
  async status(id: string) {
    this.owner(id);
    const result = await this.adapter.status(id);
    this.owner(id);
    return result;
  }
  async wait(id: string, timeout: number, signal: AbortSignal) {
    const end = Date.now() + timeout;
    let current: Progress = { status: "running", output: "" };
    do {
      if (signal.aborted) throw new Denied("等待已取消");
      const left = end - Date.now();
      if (left <= 0) break;
      const timeoutSignal = new AbortController();
      try {
        const state = await Promise.race([
          this.status(id),
          sleep(left, null, { signal: timeoutSignal.signal }),
        ]);
        if (!state) break;
        current = state;
      } finally {
        timeoutSignal.abort();
      }
      if (current.status !== "running") return { ...current, timedOut: false };
      await sleep(Math.min(500, Math.max(0, end - Date.now())), undefined, {
        signal,
      });
    } while (Date.now() < end);
    this.owner(id);
    return { ...current, timedOut: true };
  }
}
