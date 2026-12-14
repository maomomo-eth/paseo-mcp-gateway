import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type PluginSurfaceProps,
  usePaseo,
  useRpc,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  closeTask,
  delegateTask,
  taskBoard,
  type Project,
  type Rules,
} from "../shared/types";
import {
  formatCheckState,
  formatLeaseState,
  resolveProviderChoices,
  summarizeTaskBoard,
  validateDelegateInput,
  type AvailableProviderInfo,
  type TaskBoardItem,
} from "./task-board-utils";

type FilterKind = "all" | "open" | "closed";

export interface TaskBoardProps {
  host: PluginSurfaceProps["host"];
  theme: PluginSurfaceProps["theme"];
  projects: readonly Project[];
  globalRules: Rules;
  enabled: boolean;
}

function DelegateConfirmModal({
  host,
  theme,
  task,
  project,
  globalRules,
  onClose,
  onDelegated,
}: {
  host: PluginSurfaceProps["host"];
  theme: PluginSurfaceProps["theme"];
  task: TaskBoardItem;
  project?: Project;
  globalRules: Rules;
  onClose: () => void;
  onDelegated: () => void;
}) {
  const paseo = usePaseo();
  const runDelegate = useRpc(delegateTask);
  const [selectedProvider, setSelectedProvider] = useState("");
  const [manualProvider, setManualProvider] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [manualModel, setManualModel] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [delegatedAgentId, setDelegatedAgentId] = useState("");

  const available = useQuery({
    queryKey: ["gateway", host.id, "delegate-providers"],
    queryFn: async (): Promise<AvailableProviderInfo[]> => {
      const list = (await paseo.providers.listAvailable()).providers.filter(
        (p) => p.available,
      );
      return Promise.all(
        list.map(async ({ provider }) => {
          const modelsResult = await paseo.providers
            .listModels(provider)
            .catch(() => null);
          return {
            provider,
            models:
              modelsResult?.models
                ?.filter((m) => m.isSelectable !== false)
                .map((m) => m.id) ?? [],
          };
        }),
      );
    },
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
  });

  const choices = useMemo(
    () => resolveProviderChoices(project, globalRules, available.data ?? []),
    [project, globalRules, available.data],
  );

  const activeProvider = choices.length > 0 ? selectedProvider : manualProvider;
  const currentChoice = choices.find((c) => c.provider === activeProvider);
  const modelChoices = currentChoice?.models ?? [];
  const activeModel = modelChoices.length > 0 ? selectedModel : manualModel;

  const delegateMutation = useMutation({
    mutationFn: (payload: {
      goal: string;
      summary: string;
      projectId: string;
      taskId: string;
      provider: string;
      model?: string;
    }) => runDelegate(payload),
    gcTime: 0,
    onSuccess: (res) => {
      setErrorMsg("");
      setDelegatedAgentId(res.agentId);
      setConfirmed(false);
      onDelegated();
    },
    onError: (err) => {
      setErrorMsg(
        err instanceof Error && err.message
          ? err.message
          : "委派失败，请检查项目 Agent 调度权限、Provider 白名单或任务状态",
      );
    },
  });

  const c = theme.colors;
  const small = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const codeSize = theme.fontSize?.code ?? 13;
  const muted = { fontSize: small, color: c.foregroundMuted };
  const normal = { fontSize: base, color: c.foreground };
  const row = {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  } as const;

  const validation = validateDelegateInput({
    provider: activeProvider,
    model: activeModel,
    confirmed,
  });

  const handleConfirmSubmit = () => {
    const checked = validateDelegateInput({
      provider: activeProvider,
      model: activeModel,
      confirmed,
    });
    if (!checked.ok) {
      setErrorMsg(checked.error);
      return;
    }
    setErrorMsg("");
    delegateMutation.mutate({
      goal: task.goal,
      summary: task.summary,
      projectId: task.projectId,
      taskId: task.taskId,
      provider: checked.provider,
      ...(checked.model ? { model: checked.model } : {}),
    });
  };

  return (
    <View style={{ gap: 12 }}>
      <Text style={muted}>
        项目：{project?.name ?? task.projectId} · 任务：{task.taskId}
        {task.workspaceId ? ` · 工作树：${task.workspaceId}` : ""}
      </Text>

      <View
        style={{
          gap: 6,
          padding: 10,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface2,
        }}
      >
        <Text style={{ ...muted, fontWeight: "600" }}>
          将会送出给 Agent 的目标与摘要（请逐项核对）
        </Text>
        <Text style={{ ...normal, fontWeight: "600" }}>目标：{task.goal}</Text>
        <Text style={normal}>
          摘要：{task.summary || "（无摘要）"}
        </Text>
        <Text style={muted}>
          当前记录变更文件：{task.changedFiles.length} 个
        </Text>
      </View>

      {available.isPending && (
        <Text style={muted}>正在读取当前主机可用的 Provider...</Text>
      )}

      {choices.length > 0 ? (
        <SettingsSelect
          label="选择 Provider（必选）"
          hint="仅列出符合项目与全局白名单的可用 Provider"
          value={selectedProvider}
          disabled={delegateMutation.isPending || !!delegatedAgentId}
          options={[
            { label: "请选择 Provider...", value: "" },
            ...choices.map((item) => ({
              label: item.provider,
              value: item.provider,
            })),
          ]}
          onValueChange={(value) => {
            setSelectedProvider(value);
            setSelectedModel("");
            setManualModel("");
            setConfirmed(false);
            setErrorMsg("");
          }}
        />
      ) : (
        <View style={{ gap: 6 }}>
          <Text style={normal}>填写 Provider（必选）</Text>
          <TextInput
            accessibilityLabel="填写 Provider"
            placeholder="例如 codex 或 claude"
            placeholderTextColor={c.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!delegateMutation.isPending && !delegatedAgentId}
            value={manualProvider}
            onChangeText={(text) => {
              setManualProvider(text);
              setConfirmed(false);
              setErrorMsg("");
            }}
            style={{
              color: c.foreground,
              backgroundColor: c.surface2,
              padding: 10,
              fontSize: base,
              borderWidth: 1,
              borderColor: c.border,
              borderRadius: 6,
            }}
          />
          {available.isError && (
            <Text style={muted}>
              未能自动读取宿主 Provider 列表，请手动输入项目允许的 Provider。
            </Text>
          )}
        </View>
      )}

      {modelChoices.length > 0 ? (
        <SettingsSelect
          label="模型（可选）"
          hint="留空将使用所选 Provider 的默认可用模型"
          value={selectedModel}
          disabled={
            !activeProvider || delegateMutation.isPending || !!delegatedAgentId
          }
          options={[
            { label: "默认模型（留空）", value: "" },
            ...modelChoices.map((m) => ({ label: m, value: m })),
          ]}
          onValueChange={(value) => {
            setSelectedModel(value);
            setErrorMsg("");
          }}
        />
      ) : (
        <View style={{ gap: 6 }}>
          <Text style={normal}>模型（可选）</Text>
          <TextInput
            accessibilityLabel="模型（可选）"
            placeholder="留空使用默认模型"
            placeholderTextColor={c.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            editable={
              !!activeProvider &&
              !delegateMutation.isPending &&
              !delegatedAgentId
            }
            value={manualModel}
            onChangeText={(text) => {
              setManualModel(text);
              setErrorMsg("");
            }}
            style={{
              color: c.foreground,
              backgroundColor: c.surface2,
              padding: 10,
              fontSize: base,
              borderWidth: 1,
              borderColor: c.border,
              borderRadius: 6,
            }}
          />
        </View>
      )}

      {!delegatedAgentId && (
        <SettingsSwitch
          label="人工确认委派"
          hint="勾选后方可点击下方按钮发送，不会自动触发"
          value={confirmed}
          disabled={delegateMutation.isPending}
          onValueChange={(next) => {
            setConfirmed(next);
            setErrorMsg("");
          }}
        />
      )}

      {!!errorMsg && (
        <Text style={{ fontSize: small, color: c.statusDanger }}>{errorMsg}</Text>
      )}

      {!!delegatedAgentId && (
        <View
          style={{
            gap: 4,
            padding: 10,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c.surface1,
          }}
        >
          <Text style={{ ...normal, color: c.statusSuccess, fontWeight: "600" }}>
            已人工委派给 Agent
          </Text>
          <Text selectable style={{ fontSize: codeSize, color: c.foreground }}>
            agentId: {delegatedAgentId}
          </Text>
        </View>
      )}

      <View style={{ ...row, justifyContent: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={delegatedAgentId ? "关闭" : "取消"}
          disabled={delegateMutation.isPending}
          onPress={onClose}
          style={({ pressed }) => ({
            ...row,
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderRadius: 6,
            backgroundColor: pressed ? c.surface2 : c.surface1,
          })}
        >
          <Icon name="X" size={16} color={c.foreground} />
          <Text style={normal}>{delegatedAgentId ? "关闭" : "取消"}</Text>
        </Pressable>

        {!delegatedAgentId && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="确认委派给 Agent"
            disabled={!validation.ok || delegateMutation.isPending}
            onPress={handleConfirmSubmit}
            style={({ pressed }) => ({
              ...row,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 6,
              opacity: !validation.ok || delegateMutation.isPending ? 0.5 : 1,
              backgroundColor: pressed ? c.surface2 : c.surface1,
              borderWidth: 1,
              borderColor: validation.ok ? c.statusSuccess : c.border,
            })}
          >
            <Icon name="Send" size={16} color={c.foreground} />
            <Text style={{ ...normal, fontWeight: "600" }}>
              {delegateMutation.isPending ? "正在委派..." : "确认委派给 Agent"}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

export function TaskBoard({
  host,
  theme,
  projects,
  globalRules,
  enabled,
}: TaskBoardProps) {
  const fetchTasks = useRpc(taskBoard);
  const [filter, setFilter] = useState<FilterKind>("all");
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>(
    {},
  );
  const [delegating, setDelegating] = useState<TaskBoardItem | null>(null);
  const [closing, setClosing] = useState<{
    task: TaskBoardItem;
    cleanup: boolean;
    otherOpenTasks: TaskBoardItem[];
  } | null>(null);
  const runClose = useRpc(closeTask);

  const query = useQuery({
    queryKey: ["gateway", host.id, "task-board"],
    queryFn: () => fetchTasks({}),
    enabled,
    refetchInterval: 5000,
  });

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );
  const closeMutation = useMutation({
    mutationFn: runClose,
    gcTime: 0,
    retry: false,
    onSuccess: () => setClosing(null),
    onSettled: () => void query.refetch(),
  });
  const permissions = closing && projectById.get(closing.task.projectId)?.permissions;
  const missingPermission = closing?.cleanup &&
    !(permissions?.gitRead && permissions.gitWrite && permissions.fsDelete);

  const allTasks = query.data ?? [];
  const now = Date.now();
  const summary = useMemo(
    () => summarizeTaskBoard(allTasks, now),
    [allTasks, now],
  );
  const visibleTasks = useMemo(
    () =>
      allTasks.filter((t) => (filter === "all" ? true : t.status === filter)),
    [allTasks, filter],
  );

  const c = theme.colors;
  const small = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const codeSize = theme.fontSize?.code ?? 13;
  const muted = { fontSize: small, color: c.foregroundMuted };
  const normal = { fontSize: base, color: c.foreground };
  const row = {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  } as const;

  const action = (
    label: string,
    icon: "CircleCheck" | "Trash2" | "X" | "Bot",
    onPress: () => void,
    disabled = false,
    accessibilityLabel = label,
  ) => {
    const color = icon === "Trash2" ? c.statusDanger : c.foreground;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        disabled={disabled}
        onPress={onPress}
        style={({ pressed }) => ({
          ...row,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: c.border,
          opacity: disabled ? 0.5 : 1,
          backgroundColor: pressed ? c.surface2 : c.surface0,
        })}
      >
        <Icon name={icon} size={15} color={color} />
        <Text style={{ fontSize: small, color }}>{label}</Text>
      </Pressable>
    );
  };
  const confirmAction = (task: TaskBoardItem, cleanup: boolean) => {
    closeMutation.reset();
    // 固定确认时展示的任务，避免自动刷新悄悄扩大删除范围。
    const otherOpenTasks = cleanup ? allTasks.filter(t =>
      t.projectId === task.projectId && t.workspaceId === task.workspaceId &&
      t.taskId !== task.taskId && t.status === "open") : [];
    setClosing({ task, cleanup, otherOpenTasks });
  };
  const cleanupLabel = (task: TaskBoardItem) =>
    task.status === "open" ? "关闭并删除工作树" : "删除工作树";

  const metricCard = (label: string, value: string, hint?: string) => (
    <View
      style={{
        minWidth: 120,
        flexGrow: 1,
        padding: 10,
        gap: 2,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
      }}
    >
      <Text style={muted}>{label}</Text>
      <Text style={{ ...normal, fontWeight: "600" }}>{value}</Text>
      {hint && <Text style={muted}>{hint}</Text>}
    </View>
  );

  const independentValue =
    summary.independentCompletionRate !== null
      ? `${summary.independentCompletionRate}%`
      : summary.overallIndependentRate !== null
        ? `${summary.overallIndependentRate}%`
        : "—";
  const independentHint =
    summary.closed > 0
      ? `已关闭无 Agent：${summary.closedIndependent}/${summary.closed}`
      : summary.total > 0
        ? `当前无 Agent：${summary.overallIndependentCount}/${summary.total}`
        : "暂无任务";

  const filterButton = (kind: FilterKind, label: string) => {
    const active = filter === kind;
    return (
      <Pressable
        key={kind}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected: active }}
        onPress={() => setFilter(kind)}
        style={({ pressed }) => ({
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: active ? c.foreground : c.border,
          backgroundColor: pressed || active ? c.surface2 : c.surface1,
        })}
      >
        <Text
          style={{
            fontSize: small,
            color: active ? c.foreground : c.foregroundMuted,
            fontWeight: active ? "600" : "400",
          }}
        >
          {label}
        </Text>
      </Pressable>
    );
  };

  return (
    <View style={{ gap: 12 }}>
      <View style={row}>
        {metricCard(
          "任务数量",
          `${summary.total}`,
          `进行中 ${summary.open} · 已关闭 ${summary.closed}`,
        )}
        {metricCard(
          "MCP 调用",
          `${summary.totalMcpCalls}`,
          `写入 ${summary.totalWrites} · 失败 ${summary.totalMcpFailed}`,
        )}
        {metricCard(
          "Agent 次数",
          `${summary.totalAgentCalls}`,
          `活跃租约 ${summary.activeLeases}`,
        )}
        {metricCard("独立完成率", independentValue, independentHint)}
      </View>

      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={row}>
          {filterButton("all", `全部 (${summary.total})`)}
          {filterButton("open", `进行中 (${summary.open})`)}
          {filterButton("closed", `已关闭 (${summary.closed})`)}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新任务中心"
          onPress={() => void query.refetch()}
          style={({ pressed }) => ({
            ...row,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            backgroundColor: pressed ? c.surface2 : c.surface1,
          })}
        >
          <Icon name="RefreshCw" size={14} color={c.foreground} />
          <Text style={{ fontSize: small, color: c.foreground }}>刷新</Text>
        </Pressable>
      </View>

      {query.isPending && !query.data ? (
        <Text style={muted}>正在读取任务中心...</Text>
      ) : query.isError ? (
        <Text style={{ fontSize: small, color: c.statusDanger }}>
          任务读取失败，请检查网关连接后重试
        </Text>
      ) : visibleTasks.length === 0 ? (
        <Text style={muted}>
          {allTasks.length === 0 ? "暂无任务记录" : "当前筛选下暂无任务"}
        </Text>
      ) : (
        <View style={{ gap: 10 }}>
          {visibleTasks.map((task) => {
            const project = projectById.get(task.projectId);
            const lease = formatLeaseState(task, now);
            const check = formatCheckState(task.lastCheck);
            const canDelegate =
              task.status === "open" &&
              Boolean(project?.permissions.allowAgentOrchestration);
            const showAllFiles = Boolean(expandedFiles[task.taskId]);
            const shownFiles = showAllFiles
              ? task.changedFiles
              : task.changedFiles.slice(0, 5);
            const checkColor =
              check.tone === "success"
                ? c.statusSuccess
                : check.tone === "danger"
                  ? c.statusDanger
                  : c.foregroundMuted;

            return (
              <View
                key={`${task.projectId}:${task.taskId}`}
                style={{
                  gap: 8,
                  padding: 12,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: c.surface1,
                }}
              >
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <View style={{ ...row, flex: 1 }}>
                    <Text
                      style={{
                        fontSize: small,
                        fontWeight: "600",
                        color:
                          task.status === "open"
                            ? c.statusSuccess
                            : c.foregroundMuted,
                      }}
                    >
                      {task.status === "open" ? "进行中" : "已关闭"}
                    </Text>
                    <Text style={{ ...normal, fontWeight: "600" }}>
                      {project?.name ?? task.projectId}
                    </Text>
                    <Text selectable style={muted}>
                      {task.taskId}
                    </Text>
                    {task.workspaceId && (
                      <Text style={muted}>工作树 {task.workspaceId}</Text>
                    )}
                  </View>
                  <Text
                    style={{
                      fontSize: small,
                      fontWeight: "600",
                      color: checkColor,
                    }}
                  >
                    {check.label}
                  </Text>
                </View>

                <Text style={{ ...normal, fontWeight: "600" }}>
                  {task.goal}
                </Text>
                {!!task.summary && <Text style={muted}>{task.summary}</Text>}

                <View style={row}>
                  <Text
                    style={{
                      fontSize: small,
                      color: lease.active
                        ? c.statusSuccess
                        : lease.expired
                          ? c.statusDanger
                          : c.foregroundMuted,
                    }}
                  >
                    {lease.label}
                  </Text>
                  <Text style={muted}>
                    · 更新于 {new Date(task.updatedAt).toLocaleString()}
                  </Text>
                </View>

                <View style={row}>
                  <Text style={muted}>
                    MCP 调用 {task.stats.calls}（写入 {task.stats.writes} · 失败{" "}
                    {task.stats.failed}）
                  </Text>
                  <Text style={muted}>· Agent 次数 {task.agentCalls}</Text>
                  <Text
                    style={{
                      fontSize: small,
                      color:
                        task.agentCalls === 0
                          ? c.statusSuccess
                          : c.foregroundMuted,
                    }}
                  >
                    · {task.agentCalls === 0 ? "MCP 独立推进" : "含 Agent 协作"}
                  </Text>
                </View>

                <View style={{ gap: 4 }}>
                  {task.workspaceCleaned ? (
                    <Text style={muted}>工作区已清理</Text>
                  ) : task.changedFiles.length === 0 ? (
                    <Text style={muted}>尚无记录的变更文件</Text>
                  ) : (
                    <>
                      <Text style={muted}>
                        变更文件（{task.changedFiles.length}）
                      </Text>
                      {shownFiles.map((file) => (
                        <Text
                          key={file}
                          selectable
                          style={{ fontSize: codeSize, color: c.foreground }}
                        >
                          {file}
                        </Text>
                      ))}
                      {task.changedFiles.length > 5 && (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            setExpandedFiles((prev) => ({
                              ...prev,
                              [task.taskId]: !showAllFiles,
                            }))
                          }
                        >
                          <Text
                            style={{
                              fontSize: small,
                              color: c.foreground,
                              textDecorationLine: "underline",
                            }}
                          >
                            {showAllFiles
                              ? "收起文件列表"
                              : `展开其余 ${task.changedFiles.length - 5} 个文件`}
                          </Text>
                        </Pressable>
                      )}
                    </>
                  )}
                </View>

                {(task.status === "open" || task.linkedPath) && (
                  <View style={{ ...row, justifyContent: "space-between" }}>
                    {canDelegate ? (
                      action("人工委派给 Agent…", "Bot", () => setDelegating(task),
                        false, `人工确认委派任务 ${task.taskId}`)
                    ) : task.status === "open" && (
                      <Text style={muted}>
                        项目未开启“调度 Paseo Agent”权限，无法委派
                      </Text>
                    )}
                    <View style={row}>
                      {task.status === "open" &&
                        action("关闭任务", "CircleCheck", () => confirmAction(task, false))}
                      {!!task.linkedPath &&
                        action(cleanupLabel(task), "Trash2", () => confirmAction(task, true))}
                    </View>
                  </View>
                )}
              </View>
            );
          })}
        </View>
      )}

      <Modal
        title={closing?.cleanup ? cleanupLabel(closing.task) : "关闭任务"}
        open={!!closing}
        onOpenChange={(open) => {
          if (!open && !closeMutation.isPending) setClosing(null);
        }}
      >
        <Modal.Content scrollable>
          {closing && (
            <View style={{ gap: 12 }}>
              <Text style={muted}>
                {projectById.get(closing.task.projectId)?.name ?? closing.task.projectId}
                {" · "}{closing.task.taskId}
              </Text>
              <Text style={{ ...normal, fontWeight: "600" }}>{closing.task.goal}</Text>
              {closing.task.status === "open" && (
                <Text style={normal}>关闭后将释放写租约，任务无法恢复。</Text>
              )}
              {closing.cleanup && (
                <>
                  <Text style={{ ...normal, color: c.statusDanger, fontWeight: "600" }}>
                    将永久删除以下工作树及全部文件，包括未提交、未跟踪和被忽略的文件。此操作不可撤销。
                  </Text>
                  <Text selectable style={{ ...normal, fontSize: codeSize }}>
                    {closing.task.linkedPath}
                  </Text>
                  {closing.otherOpenTasks.length > 0 && (
                    <View style={{ gap: 6 }}>
                      <Text style={normal}>同时关闭以下 {closing.otherOpenTasks.length} 个关联任务：</Text>
                      {closing.otherOpenTasks.map(t => (
                        <Text key={t.taskId} style={muted}>{t.goal} · {t.taskId}</Text>
                      ))}
                    </View>
                  )}
                  <Text style={normal}>保留 Git 分支和任务记录。</Text>
                </>
              )}
              {(missingPermission || closeMutation.isError) && (
                <Text style={{ ...muted, color: c.statusDanger }}>
                  {missingPermission
                    ? "删除工作树需要项目的 Git 读取、Git 写入和文件删除权限。"
                    : closeMutation.error?.message || "操作失败，请刷新后重试"}
                </Text>
              )}
              <View style={{ ...row, justifyContent: "flex-end" }}>
                {action("取消", "X", () => setClosing(null), closeMutation.isPending)}
                {action(
                  closeMutation.isPending ? "处理中..." :
                    closing.cleanup ? "删除工作树和文件" : "确认关闭",
                  closing.cleanup ? "Trash2" : "CircleCheck",
                  () => {
                    const { projectId, taskId, workspaceId, updatedAt, status } = closing.task;
                    closeMutation.mutate({
                      projectId, taskId, workspaceId, updatedAt, status, cleanup: closing.cleanup,
                      deletion: closing.cleanup ? {
                        discardChanges: true,
                        otherOpenTasks: closing.otherOpenTasks.map(({ taskId, updatedAt }) =>
                          ({ taskId, updatedAt })),
                      } : undefined,
                    });
                  },
                  closeMutation.isPending || missingPermission,
                )}
              </View>
            </View>
          )}
        </Modal.Content>
      </Modal>

      <Modal
        title="人工确认委派给 Agent"
        open={!!delegating}
        onOpenChange={(open) => {
          if (!open) setDelegating(null);
        }}
      >
        <Modal.Content scrollable>
          {delegating && (
            <DelegateConfirmModal
              key={`${delegating.projectId}:${delegating.taskId}`}
              host={host}
              theme={theme}
              task={delegating}
              project={projectById.get(delegating.projectId)}
              globalRules={globalRules}
              onClose={() => setDelegating(null)}
              onDelegated={() => void query.refetch()}
            />
          )}
        </Modal.Content>
      </Modal>
    </View>
  );
}
