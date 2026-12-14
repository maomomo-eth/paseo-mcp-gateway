import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { storageManagement, type Project } from "../shared/types";

type Snapshot = RpcOutput<typeof storageManagement>;
type Props = Pick<PluginSurfaceProps, "theme"> & { projects: Project[] };

function size(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) {
    bytes /= 1024;
    i++;
  }
  return bytes.toFixed(i ? 1 : 0) + " " + units[i];
}

function WorktreeUsage({
  theme, projects, worktrees,
}: Props & Pick<Snapshot, "worktrees">) {
  const groups = useMemo(() => {
    const byProject = new Map<string, Snapshot["worktrees"]>();
    for (const item of worktrees) {
      const group = byProject.get(item.projectId);
      if (group) group.push(item);
      else byProject.set(item.projectId, [item]);
    }
    return Array.from(byProject, ([id, items]) => ({
      id,
      name: projects.find(p => p.id === id)?.name ?? id,
      items,
      total: items.reduce((sum, item) => sum + item.bytes, 0),
      partial: items.some(item => item.partial),
    }));
  }, [worktrees, projects]);
  const c = theme.colors;
  const normal = { color: c.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ ...normal, fontWeight: "600" }}>工作树用量</Text>
      <Text style={muted}>
        用量按可读取的普通文件统计，不含 .git。工作树不会自动删除，无活跃任务也可能有未提交的更改。
      </Text>
      {!groups.length && <Text style={muted}>暂无可统计的工作树</Text>}
      {groups.map(({ id, name, items, total, partial }) => (
        <View key={id} style={{ gap: 8, paddingTop: 8, borderTopWidth: 1, borderColor: c.border }}>
          <Text style={{ ...normal, fontWeight: "600" }}>
            {name} · {items.length} 个工作树 · 合计 {size(total)}{partial && "（统计不完整）"}
          </Text>
          {items.map(item => (
            <View key={item.workspaceId} style={{ gap: 3 }}>
              <Text selectable style={normal}>
                {item.main ? "主工作树" : "关联工作树"} · {item.branch ?? (item.partial ? "分支未知" : "分离 HEAD")} · {size(item.bytes)}
                {item.partial && "（统计不完整）"}
              </Text>
              <Text selectable style={muted}>{item.workspaceId}</Text>
              <Text style={muted}>
                {item.openTasks ? "活跃任务 " + item.openTasks : "无活跃任务"} · 已关闭 {item.closedTasks}
              </Text>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

export function StoragePanel({ theme, projects }: Props) {
  const call = useRpc(storageManagement);
  // 仅由用户操作触发扫描，不跟随任务轮询或窗口聚焦刷新。
  const request = useMutation({
    mutationFn: call,
    gcTime: 0,
    retry: false,
    networkMode: "always", // 离线时也立即尝试，避免恢复网络后才执行清理。
  });
  const [dialog, setDialog] = useState<"cleanup" | "retention" | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [input, setInput] = useState("");
  const days = enabled ? Number(input) : 0;
  const valid = !enabled || (/^[1-9]\d{0,3}$/.test(input) && days <= 3650);
  const { data, isPending, variables } = request;
  const cleaned = variables?.action === "cleanup";
  const c = theme.colors;
  const normal = { color: c.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const row = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 } as const;
  const action = (icon: string, label: string, onPress: () => void, disabled = false) => {
    const color = icon === "Trash2" ? c.statusDanger : c.foreground;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={disabled || isPending}
        onPress={onPress}
        style={({ pressed }) => ({
          flexDirection: "row",
          maxWidth: "100%",
          alignItems: "center",
          gap: 6,
          padding: 10,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: c.border,
          opacity: disabled || isPending ? 0.5 : 1,
          backgroundColor: pressed ? c.surface2 : c.surface0,
        })}
      >
        <Icon name={icon} size={15} color={color} />
        <Text style={{ ...muted, color, flexShrink: 1 }}>{label}</Text>
      </Pressable>
    );
  };
  const stats = (title: string, item: Snapshot["runs"]) => (
    <View style={{ gap: 3 }}>
      <Text style={normal}>
        {title} · {cleaned ? "已清理 " + item.removed : "可回收 " + item.eligible} 项
        {" · "}{size(cleaned ? item.freed : item.bytes)}
      </Text>
      <Text style={{ ...muted, color: item.errors ? c.statusDanger : c.foregroundMuted }}>
        跳过 {item.skipped} 项 · 错误 {item.errors} 项
      </Text>
    </View>
  );
  return (
    <View style={{ gap: 12 }}>
      <View style={row}>
        {action("RefreshCw", isPending ? "处理中..." : "刷新存储统计",
          () => request.mutate({ action: "inspect" }))}
        <Text style={muted}>按已保存配置统计</Text>
      </View>
      {request.isError && (
        <Text style={{ ...normal, color: c.statusDanger }}>
          {variables?.action === "inspect" ? "读取失败，请重试。" : "无法确认操作结果，请刷新存储统计。"}
        </Text>
      )}
      {data && (
        <>
          <Text selectable style={muted}>生效目录：{data.worktreeRoot}</Text>
          <View style={row}>
            <Text style={{ ...normal, flexShrink: 1 }}>
              回收站到期清理 · {data.days ? "保留 " + data.days + " 天" : "已关闭"}
            </Text>
            {action("Settings", "设置保留期限", () => {
              setEnabled(data.days > 0);
              setInput(String(data.days || 7));
              setDialog("retention");
            })}
          </View>
          <Text style={{ ...normal, fontWeight: "600" }}>
            {cleaned
              ? "本次释放 " + size(data.runs.freed + data.trash.freed)
              : "可回收 " + size(data.runs.bytes + data.trash.bytes)}
          </Text>
          {stats("隔离验证残留", data.runs)}
          {stats("回收站", data.trash)}
          {!cleaned && (
            <View style={row}>
              {action("Trash2", "清理可回收项", () => setDialog("cleanup"),
                data.runs.eligible + data.trash.eligible === 0)}
            </View>
          )}
          <WorktreeUsage theme={theme} projects={projects} worktrees={data.worktrees} />
          <Modal
            title={dialog === "cleanup" ? "确认清理" : "回收站保留期限"}
            open={!!dialog}
            onOpenChange={open => { if (!open) setDialog(null); }}
          >
            <Modal.Content scrollable>
              <View style={{ gap: 12 }}>
                {dialog === "cleanup" ? (
                  <>
                    {stats("隔离验证残留", data.runs)}
                    {stats("回收站", data.trash)}
                    <Text style={{ ...normal, color: c.statusDanger }}>
                      将永久删除执行时符合条件的全部残留和过期回收项，实际数量可能变化。不可撤销，不删除工作树。
                    </Text>
                  </>
                ) : (
                  <>
                    <SettingsSwitch
                      label="启用回收站到期清理"
                      value={enabled}
                      onValueChange={setEnabled}
                    />
                    {enabled && (
                      <>
                        <Text style={normal}>保留天数（1 至 3650，建议 7 天）</Text>
                        <TextInput
                          accessibilityLabel="保留天数"
                          keyboardType="number-pad"
                          value={input}
                          onChangeText={setInput}
                          style={{ ...normal, padding: 10, borderRadius: 6, backgroundColor: c.surface2 }}
                        />
                        {!valid && <Text style={{ color: c.statusDanger }}>请输入 1 至 3650 的整数</Text>}
                      </>
                    )}
                    <Text style={normal}>
                      {enabled
                        ? "仅适用于本次启用后进入回收站的文件。到期后，网关启动或手动清理时可永久删除。缩短期限也会影响本次启用期间已有的文件。"
                        : "关闭后不再清理回收站，重新启用时仅对新回收的文件生效。"}
                    </Text>
                  </>
                )}
                <View style={{ ...row, justifyContent: "flex-end" }}>
                  {action("X", "取消", () => setDialog(null))}
                  {dialog === "cleanup"
                    ? action("Trash2", "确认永久清理", () => {
                        setDialog(null);
                        request.mutate({ action: "cleanup", confirmed: true });
                      })
                    : action("CircleCheck", enabled ? "确认保留期限" : "确认关闭", () => {
                        setDialog(null);
                        request.mutate({ action: "retention", days, confirmed: true });
                      }, !valid || data.days === days)}
                </View>
              </View>
            </Modal.Content>
          </Modal>
        </>
      )}
    </View>
  );
}
