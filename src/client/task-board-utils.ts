import type { z } from "zod";
import type { Project, Rules, taskBoard } from "../shared/types";

export type TaskBoardItem = z.infer<typeof taskBoard.output>[number];

export interface AvailableProviderInfo {
  provider: string;
  models: string[];
}

export interface TaskBoardSummary {
  total: number;
  open: number;
  closed: number;
  activeLeases: number;
  totalMcpCalls: number;
  totalMcpFailed: number;
  totalWrites: number;
  totalAgentCalls: number;
  closedIndependent: number;
  independentCompletionRate: number | null;
  overallIndependentCount: number;
  overallIndependentRate: number | null;
}

export interface LeaseDisplay {
  label: string;
  active: boolean;
  expired: boolean;
}

export interface CheckDisplay {
  label: string;
  tone: "success" | "danger" | "muted";
}

export interface ProviderChoice {
  provider: string;
  models: string[];
}

const PROVIDER_RE = /^[a-zA-Z0-9_.-]{1,100}$/;

export function summarizeTaskBoard(
  tasks: readonly TaskBoardItem[],
  now = Date.now(),
): TaskBoardSummary {
  let open = 0;
  let closed = 0;
  let activeLeases = 0;
  let totalMcpCalls = 0;
  let totalMcpFailed = 0;
  let totalWrites = 0;
  let totalAgentCalls = 0;
  let closedIndependent = 0;
  let overallIndependentCount = 0;

  for (const task of tasks) {
    if (task.status === "open") {
      open++;
      if (task.leaseUntil > now) activeLeases++;
    } else {
      closed++;
      if (task.agentCalls === 0) closedIndependent++;
    }
    if (task.agentCalls === 0) overallIndependentCount++;
    totalMcpCalls += task.stats.calls;
    totalMcpFailed += task.stats.failed;
    totalWrites += task.stats.writes;
    totalAgentCalls += task.agentCalls;
  }

  const total = tasks.length;
  return {
    total,
    open,
    closed,
    activeLeases,
    totalMcpCalls,
    totalMcpFailed,
    totalWrites,
    totalAgentCalls,
    closedIndependent,
    independentCompletionRate:
      closed > 0 ? Math.round((closedIndependent / closed) * 100) : null,
    overallIndependentCount,
    overallIndependentRate:
      total > 0 ? Math.round((overallIndependentCount / total) * 100) : null,
  };
}

export function formatLeaseState(
  task: Pick<TaskBoardItem, "status" | "leaseUntil">,
  now = Date.now(),
): LeaseDisplay {
  if (task.status === "closed") {
    return { label: "已关闭 · 无租约", active: false, expired: false };
  }
  if (task.leaseUntil > now) {
    const seconds = Math.max(1, Math.ceil((task.leaseUntil - now) / 1000));
    return {
      label: `写租约生效（剩余约 ${seconds} 秒）`,
      active: true,
      expired: false,
    };
  }
  if (task.leaseUntil > 0) {
    return { label: "写租约已过期", active: false, expired: true };
  }
  return { label: "未持有写租约", active: false, expired: false };
}

export function formatCheckState(lastCheck?: string): CheckDisplay {
  if (!lastCheck) return { label: "未运行检查", tone: "muted" };
  if (lastCheck === "ok" || lastCheck === "passed") {
    return { label: "检查通过", tone: "success" };
  }
  if (lastCheck === "failed") {
    return { label: "检查失败", tone: "danger" };
  }
  if (lastCheck === "timed_out") {
    return { label: "检查超时", tone: "danger" };
  }
  if (lastCheck === "running" || lastCheck === "queued") {
    return { label: "检查运行中", tone: "muted" };
  }
  if (lastCheck === "cancelled") {
    return { label: "检查已取消", tone: "muted" };
  }
  return { label: lastCheck, tone: "muted" };
}

export function effectiveAllowedProviders(
  project: Project | undefined,
  globalRules: Rules,
): string[] {
  if (project && project.allowedProviders.length > 0) {
    return project.allowedProviders;
  }
  return globalRules.allowedProviders;
}

// 结合项目/全局白名单与宿主可用 Provider 列表，计算人工委派可选项
export function resolveProviderChoices(
  project: Project | undefined,
  globalRules: Rules,
  available: readonly AvailableProviderInfo[],
): ProviderChoice[] {
  const allowed = effectiveAllowedProviders(project, globalRules);
  const byProvider = new Map<string, Set<string>>();

  if (available.length > 0) {
    for (const item of available) {
      if (!PROVIDER_RE.test(item.provider)) continue;
      if (allowed.length === 0) {
        byProvider.set(item.provider, new Set(item.models));
        continue;
      }
      const allowAllModels = allowed.includes(item.provider);
      const specificModels = item.models.filter((m) =>
        allowed.includes(`${item.provider}/${m}`),
      );
      if (allowAllModels) {
        byProvider.set(item.provider, new Set(item.models));
      } else if (specificModels.length > 0) {
        byProvider.set(item.provider, new Set(specificModels));
      }
    }
  } else if (allowed.length > 0) {
    // 宿主列表暂不可用时，回退展示白名单中声明的 Provider 与模型
    for (const entry of allowed) {
      const slash = entry.indexOf("/");
      const provider = slash >= 0 ? entry.slice(0, slash) : entry;
      const model = slash >= 0 ? entry.slice(slash + 1) : "";
      if (!PROVIDER_RE.test(provider)) continue;
      const models = byProvider.get(provider) ?? new Set<string>();
      if (model) models.add(model);
      byProvider.set(provider, models);
    }
  }

  return Array.from(byProvider.entries()).map(([provider, models]) => ({
    provider,
    models: Array.from(models),
  }));
}

export function validateDelegateInput(input: {
  provider: string;
  model?: string;
  confirmed: boolean;
}): { ok: true; provider: string; model?: string } | { ok: false; error: string } {
  const provider = input.provider.trim();
  if (!provider) {
    return { ok: false, error: "请先明确选择要委派的 Provider" };
  }
  if (!PROVIDER_RE.test(provider)) {
    return { ok: false, error: "Provider 名称格式无效" };
  }
  const model = input.model?.trim() || undefined;
  if (model && model.length > 200) {
    return { ok: false, error: "模型名称不能超过 200 个字符" };
  }
  if (!input.confirmed) {
    return { ok: false, error: "请先勾选确认，禁止自动发送委派" };
  }
  return { ok: true, provider, ...(model ? { model } : {}) };
}
