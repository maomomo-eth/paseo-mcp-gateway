import { z } from "zod";
import { idSchema } from "../../shared/types";
import type { Bridge } from "../paseo-bridge";
import type { Register } from "../mcp-server";

export function agentTools(add: Register, bridge: Bridge) {
  const agentId = z.string().min(1).max(200);
  const prompt = z.string().trim().min(1).max(64000);
  const dispatch = {
    taskId: idSchema.optional().describe("已绑定目录的持久任务 ID"),
    operationId: idSchema.optional().describe("同一次调度重试时复用的操作 ID"),
    timeoutMs: z.int().min(1).max(120000).optional(),
  };
  add("paseo_list_providers", "列出可用 Provider、模型与模式", {}, () =>
    bridge.list(),
  );
  const filter = { projectId: idSchema.optional() };
  add("paseo_list_workspaces", "列出授权项目的 Paseo 工作区", filter, (a) =>
    bridge.listWorkspaces(a.projectId),
  );
  add("paseo_list_agents", "列出授权项目的 Agent 及网关管理状态", filter, (a) =>
    bridge.listAgents(a.projectId),
  );
  add(
    "paseo_spawn_agent",
    "在授权项目中启动 Agent。未指定模式时省略 modeId，由网关应用默认模式。",
    {
      projectId: idSchema,
      ...dispatch,
      worktreeId: idSchema.optional().describe("git_worktree_list 返回的 MCP 工作树 ID，区别于宿主 workspaceId"),
      workspaceId: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe(
          "使用 paseo_list_workspaces 返回的同项目工作区 ID，在其中新建独立 Agent。不能与 worktree: true 同用。",
        ),
      provider: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/),
      model: z.string().min(1).max(200).optional(),
      modeId: z
        .string()
        .regex(/^[a-zA-Z0-9_.:-]{1,100}$/)
        .optional(),
      prompt,
      worktree: z.boolean().optional(),
    },
    ({ projectId, ...task }, signal) => bridge.spawn(projectId, task, signal),
  );
  add(
    "paseo_send_prompt",
    "仅向本网关管理的 Agent 追加指令，当前任务不中断",
    { agentId, prompt, ...dispatch },
    ({ agentId, prompt, ...options }, signal) =>
      bridge.send(agentId, prompt, signal, options),
  );
  add("paseo_get_agent_status", "查询当前状态与最新输出", { agentId }, (a) =>
    bridge.status(a.agentId),
  );
  add(
    "paseo_wait_agent",
    "等待当前轮次结束或返回进度",
    {
      agentId,
      timeoutMs: z.number().int().min(1).max(120000).default(30000),
    },
    (a, signal) => bridge.wait(a.agentId, a.timeoutMs, signal),
  );
}
