import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  ScrollView,
  SettingsInput,
  SettingsSelect,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  configSchema,
  management,
  recent,
  defaultDeny,
  endpoint,
  permissionsSchema,
  type Config,
  type Permission,
  type Project,
} from "../shared/types";

const names: Record<Permission, string> = {
  fsRead: "读取与搜索",
  fsWrite: "新建与修改",
  fsDelete: "删除与移动",
  gitRead: "查看 Git",
  gitWrite: "分支、暂存与提交",
  gitPush: "推送到远端",
  allowAgentOrchestration: "调度 Paseo Agent",
};
const split = (value: string) =>
  value
    .split(/[,，\n]/)
    .map((x) => x.trim())
    .filter(Boolean);

export function SettingsPanel(props: PluginSurfaceProps) {
  return <HostSettings key={props.host.id} {...props} />;
}

function HostSettings({ theme, layout, host }: PluginSurfaceProps) {
  const call = useRpc(management);
  const logs = useRpc(recent);
  const [draft, setDraft] = useState<Config>();
  const [open, setOpen] = useState("");
  const [visible, reveal] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState("");
  const [epoch, setEpoch] = useState(0);
  const [hover, setHover] = useState("");
  const current = useQuery({
    queryKey: ["gateway", host.id, "config"],
    queryFn: () => call({ action: "get" }),
    refetchOnWindowFocus: false,
    gcTime: 0,
  });
  const history = useQuery({
    queryKey: ["gateway", host.id, "recent"],
    queryFn: () => logs({}),
    refetchInterval: 3000,
  });
  const change = useMutation({
    mutationFn: call,
    onSuccess: async (result) => {
      setDraft(undefined);
      setConfirm(false);
      reveal(false);
      setEpoch((x) => x + 1);
      setNotice(result.error ?? "已更新");
      await current.refetch();
    },
    onError: () => setNotice("更新失败，请检查绝对路径、端口及目录是否重叠"),
  });
  const c = theme.colors,
    small = theme.fontSize?.sm ?? 12,
    base = theme.fontSize?.base ?? 14;
  const row = {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  } as const;
  const muted = { fontSize: small, color: c.foregroundMuted };
  const normal = { fontSize: base, color: c.foreground };
  const action = (
    icon: string,
    label: string,
    fn: () => void,
    show = false,
    danger = false,
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={change.isPending}
      onHoverIn={() => setHover(label)}
      onHoverOut={() => setHover("")}
      onPress={fn}
      style={({ pressed }) => ({
        ...row,
        padding: 8,
        borderRadius: 6,
        backgroundColor: pressed || hover === label ? c.surface2 : c.surface1,
      })}
    >
      <Icon
        name={icon}
        size={16}
        color={danger ? c.statusDanger : c.foreground}
      />
      {show && (
        <Text
          style={{ ...normal, color: danger ? c.statusDanger : c.foreground }}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );
  const saved = current.data?.config;
  const cfg = draft ?? saved;
  if (!cfg || !saved)
    return (
      <View style={{ padding: 16 }}>
        <Text style={normal}>
          {current.isError ? "无法读取网关配置" : "正在连接 Paseo..."}
        </Text>
        {current.isError &&
          action("RefreshCw", "重试", () => void current.refetch(), true)}
      </View>
    );
  const edit = (update: Partial<Config>) => {
    setDraft({ ...cfg, ...update });
    setNotice("");
    setConfirm(false);
  };
  const server = (update: Partial<Config["server"]>) =>
    edit({ server: { ...cfg.server, ...update } });
  const save = () => {
    const result = configSchema.safeParse(cfg);
    if (!result.success) {
      setNotice("请检查：" + result.error.issues[0].path.join("."));
      return;
    }
    change.mutate({ action: "save", config: result.data });
  };
  const copy = async (text: string) => {
    try {
      await copyText(text);
      setNotice("已复制到剪贴板");
    } catch {
      setNotice("无法访问剪贴板");
    }
  };
  const token = saved.server.authToken;
  const gemini = JSON.stringify(
    {
      mcpServers: {
        "paseo-gateway": {
          httpUrl: endpoint(saved.server),
          headers: { Authorization: "Bearer " + token },
          timeout: 130000,
        },
      },
    },
    null,
    2,
  );
  const add = () => {
    const id = "p-" + Date.now().toString(36);
    edit({
      projects: [
        ...cfg.projects,
        {
          id,
          name: "",
          rootPath: "",
          permissions: permissionsSchema.parse({}),
          allowedProviders: [],
          denyGlobs: defaultDeny,
        },
      ],
    });
    setOpen(id);
  };
  const running = current.data?.running;
  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      <View
        style={{
          ...row,
          padding: 12,
          borderBottomWidth: 1,
          borderColor: c.border,
        }}
      >
        <Text
          style={{
            ...normal,
            fontWeight: "600",
            color: running ? c.statusSuccess : c.foregroundMuted,
          }}
        >
          {running ? "运行中" : "已停止"}
        </Text>
        <Text style={{ ...muted, flexGrow: 1, flexShrink: 1 }}>
          {hover ||
            notice ||
            current.data?.error ||
            (draft ? "未保存" : endpoint(saved.server))}
        </Text>
        {draft &&
          action("Undo2", "放弃修改", () => {
            setDraft(undefined);
            setEpoch((x) => x + 1);
            setNotice("");
          })}
        {(draft || current.data?.error) && action("Save", "保存", save, true)}
      </View>
      <ScrollView
        contentContainerStyle={{ padding: layout.compact ? 12 : 24, gap: 20 }}
        key={epoch}
      >
        <SettingsSection title="MCP 连接">
          <SettingsSwitch
            label="启用服务"
            value={cfg.server.enabled}
            onValueChange={(enabled) => server({ enabled })}
          />
          <SettingsSelect
            label="监听地址"
            value={cfg.server.host}
            options={[
              { label: "127.0.0.1", value: "127.0.0.1" },
              { label: "::1", value: "::1" },
            ]}
            onValueChange={(host) => server({ host })}
          />
          <SettingsInput
            label="端口"
            initialValue={String(cfg.server.port)}
            onChangeText={(s) => server({ port: Number(s) })}
          />
          <SettingsInput
            label="并发 Agent 上限"
            initialValue={String(cfg.maxConcurrentAgents)}
            onChangeText={(s) => edit({ maxConcurrentAgents: Number(s) })}
          />
          <View style={{ gap: 8, paddingVertical: 8 }}>
            <View style={row}>
              <Text style={{ ...normal, flexGrow: 1 }}>Bearer Token</Text>
              {action(
                visible ? "EyeOff" : "Eye",
                visible ? "隐藏密钥" : "显示密钥",
                () => reveal(!visible),
              )}
              {action("Copy", "复制密钥", () => void copy(token))}
              {!draft &&
                action("RotateCcw", "重置密钥", () => setConfirm(!confirm))}
            </View>
            <Text selectable={visible} style={muted}>
              {visible ? token : "••••••••••••  " + token.slice(-4)}
            </Text>
            {confirm && (
              <View style={row}>
                <Text style={normal}>旧密钥将立即失效</Text>
                {action(
                  "Check",
                  "确认重置",
                  () => change.mutate({ action: "reset" }),
                  true,
                  true,
                )}
                {action("X", "取消", () => setConfirm(false))}
              </View>
            )}
            <View style={row}>
              {action(
                "ClipboardCopy",
                "复制 Gemini 配置",
                () => void copy(gemini),
                true,
              )}
            </View>
          </View>
        </SettingsSection>
        <SettingsSection
          title={"授权项目 · " + cfg.projects.length}
          trailing={action("Plus", "添加项目", add, true)}
        >
          {cfg.projects.length === 0 && <Text style={muted}>暂无授权目录</Text>}
          {cfg.projects.map((p) => {
            const update = (delta: Partial<Project>) =>
              edit({
                projects: cfg.projects.map((item) =>
                  item === p ? { ...item, ...delta } : item,
                ),
              });
            return (
              <View
                key={p.id}
                style={{
                  gap: 8,
                  paddingVertical: 10,
                  borderTopWidth: 1,
                  borderColor: c.border,
                }}
              >
                <View style={row}>
                  <Pressable
                    onPress={() => setOpen(open === p.id ? "" : p.id)}
                    style={{ ...row, flex: 1 }}
                  >
                    <Icon
                      name={open === p.id ? "ChevronDown" : "ChevronRight"}
                      color={c.foregroundMuted}
                      size={16}
                    />
                    <View style={{ flex: 1 }}>
                      <Text style={{ ...normal, fontWeight: "600" }}>
                        {p.name || "新项目"}
                      </Text>
                      <Text style={muted}>{p.rootPath || p.id}</Text>
                    </View>
                  </Pressable>
                  {action(
                    "Trash2",
                    "移除授权",
                    () =>
                      edit({
                        projects: cfg.projects.filter((item) => item !== p),
                      }),
                    false,
                    true,
                  )}
                </View>
                {open === p.id && (
                  <>
                    <SettingsInput
                      label="项目名称"
                      initialValue={p.name}
                      onChangeText={(name) => update({ name })}
                    />
                    <SettingsInput
                      label="绝对路径"
                      initialValue={p.rootPath}
                      onChangeText={(rootPath) => update({ rootPath })}
                    />
                    {(Object.keys(names) as Permission[]).map((key) => (
                      <SettingsSwitch
                        key={key}
                        label={names[key]}
                        value={p.permissions[key]}
                        onValueChange={(v) =>
                          update({
                            permissions: { ...p.permissions, [key]: v },
                          })
                        }
                      />
                    ))}
                    <SettingsInput
                      label="Provider 或 Provider/模型"
                      placeholder="留空允许全部，逗号分隔"
                      initialValue={p.allowedProviders.join(", ")}
                      onChangeText={(s) =>
                        update({ allowedProviders: split(s) })
                      }
                    />
                    <SettingsInput
                      label="拒绝规则"
                      placeholder="逗号分隔，内置规则始终生效"
                      initialValue={p.denyGlobs.join(", ")}
                      onChangeText={(s) => update({ denyGlobs: split(s) })}
                    />
                  </>
                )}
              </View>
            );
          })}
        </SettingsSection>
        <SettingsSection
          title="最近调用"
          trailing={action(
            "RefreshCw",
            "刷新日志",
            () => void history.refetch(),
          )}
        >
          {history.isError ? (
            <Text style={{ color: c.statusDanger }}>日志读取失败</Text>
          ) : (
            !history.data?.length && <Text style={muted}>暂无调用</Text>
          )}
          {history.data?.map((e, i) => (
            <View
              key={e.timestamp + i}
              style={{
                paddingVertical: 9,
                borderTopWidth: 1,
                borderColor: c.border,
                gap: 4,
              }}
            >
              <View style={row}>
                <Text
                  style={{
                    ...normal,
                    color: e.ok ? c.statusSuccess : c.statusDanger,
                  }}
                >
                  {e.ok ? "成功" : "失败"}
                </Text>
                <Text style={{ ...normal, flexShrink: 1 }}>{e.tool}</Text>
                <Text style={muted}>{e.durationMs} ms</Text>
              </View>
              <Text style={muted}>
                {new Date(e.timestamp).toLocaleString()} ·{" "}
                {e.projectId ?? "全局"} · {e.error ?? e.summary}
              </Text>
            </View>
          ))}
        </SettingsSection>
      </ScrollView>
    </View>
  );
}
