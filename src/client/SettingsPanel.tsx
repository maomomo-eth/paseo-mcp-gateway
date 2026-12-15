import { useEffect, useMemo, useState, useRef, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import {
  type PluginSurfaceProps,
  usePaseo,
  useRpc,
} from "@getpaseo/plugin/client";
import {
  FlatList,
  Icon,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsInput,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  projectDraft,
  projectOptions,
  type ProjectOption,
} from "./project-options";
import {
  checkMemoryOptions,
  checkMemorySchema,
  configSchema,
  management,
  relayStatus,
  cloudflaredStatus,
  cloudflaredBinary,
  recent,
  type Config,
  type CloudflaredSettings,
  type RelayPasswords,
  type RelaySettings,
  type Permission,
  type Project,
  type Rules,
} from "../shared/types";
import { GeminiActions } from "./GeminiActions";
import { StoragePanel } from "./StoragePanel";
import { TaskBoard } from "./TaskBoard";
import { version } from "../shared/version";
import { serializeBackup } from "./backup";
import {
  clearStaleCloudflaredSecrets,
  clearStaleRelayPasswords,
} from "./relay-draft";
import { copyToClipboard, downloadBackup } from "./web";

const tabs = [
  { id: "tasks", label: "任务", icon: "ListChecks" },
  { id: "projects", label: "项目", icon: "FolderGit2" },
  { id: "gateway", label: "接入", icon: "Network" },
  { id: "storage", label: "存储", icon: "HardDrive" },
  { id: "logs", label: "日志", icon: "Activity" },
] as const;
type Tab = (typeof tabs)[number]["id"];

function Section({
  theme,
  visible,
  primary,
  title,
  summary,
  trailing,
  expanded,
  toggle,
  children,
}: {
  theme: PluginSurfaceProps["theme"];
  visible: boolean;
  primary: boolean;
  title: string;
  summary?: string;
  trailing?: ReactNode;
  expanded: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  const c = theme.colors;
  return (
    <View style={{
      display: visible ? "flex" : "none", gap: 10,
      borderTopWidth: primary ? 0 : 1, borderColor: c.border,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Pressable
          disabled={primary}
          accessibilityRole={primary ? "header" : "button"}
          accessibilityLabel={title}
          accessibilityState={{ expanded }}
          onPress={toggle}
          style={({ pressed }) => ({
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingVertical: 10,
            backgroundColor: pressed ? c.surface2 : "transparent",
          })}
        >
          {!primary && <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            size={16}
            color={c.foregroundMuted}
          />}
          <Text
            style={{
              color: c.foreground,
              fontSize: (theme.fontSize?.base ?? 14) + (primary ? 3 : 0),
              fontWeight: "600",
              flexShrink: 1,
            }}
          >
            {title}
          </Text>
          {summary && (
            <Text
              numberOfLines={2}
              style={{
                color: c.foregroundMuted,
                flexShrink: 1,
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            >
              {summary}
            </Text>
          )}
        </Pressable>
        {trailing}
      </View>
      {expanded && children}
    </View>
  );
}

const names: Record<Permission, string> = {
  fsRead: "读取与搜索",
  fsWrite: "新建与修改",
  fsDelete: "删除与移动",
  gitRead: "查看 Git",
  gitWrite: "分支、暂存与提交",
  gitPush: "推送到远端",
  allowWorktreeAccess: "访问已核验的 Git 工作树",
  runChecks: "执行隔离验证",
  allowAgentOrchestration: "调度 Paseo Agent",
};

function RuleFields({
  theme,
  rules,
  defaults,
  update,
}: {
  theme: PluginSurfaceProps["theme"];
  rules: Rules;
  defaults?: Rules;
  update: (delta: Partial<Rules>) => void;
}) {
  const c = theme.colors;
  const fontSize = theme.fontSize?.base ?? 14;
  const lineHeight = fontSize + 6;
  const field = (key: keyof Rules, label: string, placeholder: string) => (
    <View style={{ gap: 6 }}>
      <Text style={{ fontSize, color: c.foreground }}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        textAlignVertical="top"
        defaultValue={rules[key].join("\n")}
        placeholder={placeholder}
        placeholderTextColor={c.foregroundMuted}
        onChangeText={(text) =>
          update({
            [key]: text
              .split(/[,，\r\n]/)
              .map((s) => s.trim())
              .filter(Boolean),
          })
        }
        style={{
          width: "100%",
          height: lineHeight * (key === "denyGlobs" ? 5 : 3) + 22,
          padding: 10,
          fontSize,
          lineHeight,
          color: c.foreground,
          backgroundColor: c.surface2,
          borderWidth: 1,
          borderColor: c.border,
          borderRadius: 6,
        }}
      />
    </View>
  );
  return (
    <View style={{ gap: 14, paddingVertical: 8 }}>
      {field(
        "allowedProviders",
        "Provider 或 Provider/模型",
        defaults
          ? "继承全局：" + (defaults.allowedProviders.join("，") || "允许全部")
          : "留空允许全部",
      )}
      {field(
        "allowedModes",
        "允许的 Agent 模式（modeId 或 Provider/modeId）",
        defaults
          ? "继承全局：" + (defaults.allowedModes.join("，") || "禁止覆盖模式")
          : "留空禁止覆盖模式，例如 codex/auto-review",
      )}
      {field(
        "defaultModes",
        "默认 Agent 模式（请求未指定时使用）",
        defaults
          ? "继承全局：" + (defaults.defaultModes.join("，") || "沿用宿主模式")
          : "例如 codex/auto-review，每个 Provider 一项，需在允许列表内",
      )}
      {field(
        "denyGlobs",
        defaults ? "项目追加拒绝规则" : "拒绝规则",
        defaults ? "与全局和内置规则叠加" : "适用于所有项目，内置规则始终生效",
      )}
    </View>
  );
}

export function SettingsPanel(props: PluginSurfaceProps) {
  return <HostSettings key={props.host.id} {...props} />;
}

function ProjectChoices({
  host,
  theme,
  configured,
  onSelect,
}: Pick<PluginSurfaceProps, "host" | "theme"> & {
  configured: Project[];
  onSelect: (option: ProjectOption) => void;
}) {
  const paseo = usePaseo();
  const [search, setSearch] = useState("");
  const list = useQuery({
    queryKey: ["gateway", host.id, "project-options"],
    queryFn: async () => (await paseo.projects.list()).projects,
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
  });
  const options = useMemo(
    () => projectOptions(list.data ?? [], configured),
    [list.data, configured],
  );
  const c = theme.colors;
  const muted = {
    color: c.foregroundMuted,
    fontSize: theme.fontSize?.sm ?? 12,
  };
  if (list.isPending || list.isFetching)
    return <Text style={muted}>正在读取 Paseo 项目...</Text>;
  if (list.isError)
    return (
      <SettingsAction
        label="无法读取当前主机的项目"
        actionLabel="重试"
        onPress={() => void list.refetch()}
      />
    );
  if (!options.length)
    return (
      <Text style={muted}>
        {list.data.length ? "没有可新增的项目" : "当前主机暂无 Paseo 项目"}
      </Text>
    );
  const keyword = search.trim().toLowerCase();
  const filtered = options.filter(
    ({ name, rootPath }) =>
      name.toLowerCase().includes(keyword) ||
      rootPath.toLowerCase().includes(keyword),
  );
  return (
    <>
      <TextInput
        accessibilityLabel="搜索项目名或路径"
        placeholder="搜索项目名或路径"
        placeholderTextColor={c.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        value={search}
        onChangeText={setSearch}
        style={{
          color: c.foreground,
          padding: 10,
          borderWidth: 1,
          borderColor: c.border,
          borderRadius: 6,
        }}
      />
      <FlatList
        style={{ flex: 1, minHeight: 0 }}
        data={filtered}
        keyboardShouldPersistTaps="handled"
        keyExtractor={(item) => item.rootPath}
        ListEmptyComponent={<Text style={muted}>没有匹配的项目</Text>}
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            onPress={() => onSelect(item)}
            style={({ pressed }) => ({
              padding: 10,
              gap: 4,
              borderBottomWidth: 1,
              borderColor: c.border,
              backgroundColor: pressed ? c.surface2 : "transparent",
            })}
          >
            <Text style={{ color: c.foreground, fontWeight: "600" }}>
              {item.name}
            </Text>
            <Text style={muted}>{item.rootPath}</Text>
          </Pressable>
        )}
      />
    </>
  );
}

function HostSettings({ theme, layout, host }: PluginSurfaceProps) {
  const [tab, setTab] = useState<Tab>("tasks");
  const scroll = useRef<NativeScrollView>(null);
  const call = useRpc(management);
  const status = useRpc(relayStatus);
  const relay = useQuery({
    queryKey: ["gateway", host.id, "relay"],
    queryFn: () => status({}),
    enabled: tab === "gateway",
    refetchInterval: 3000,
  });
  const cfStatusRpc = useRpc(cloudflaredStatus);
  const cloudflaredQuery = useQuery({
    queryKey: ["gateway", host.id, "cloudflared"],
    queryFn: () => cfStatusRpc({}),
    enabled: tab === "gateway",
    refetchInterval: 3000,
  });
  const cfBinaryRpc = useRpc(cloudflaredBinary);
  const logs = useRpc(recent);
  const [draft, setDraft] = useState<Config>();
  const passwords = useRef<RelayPasswords>({});
  const [open, setOpen] = useState("");
  const [expanded, setExpanded] = useState({
    tasks: true,
    globalRules: false,
    projects: true,
    storage: true,
    gateway: true,
    gost: false,
    cloudflared: false,
    logs: true,
    backup: false,
  });
  const section = (key: keyof typeof expanded, page: Tab) => ({
    theme,
    visible: tab === page,
    primary: key === page,
    expanded: expanded[key],
    toggle: () => setExpanded((prev) => ({ ...prev, [key]: !prev[key] })),
  });
  const [picking, setPicking] = useState(false);
  const [notice, setNotice] = useState("");
  const [epoch, setEpoch] = useState(0);
  const [secretEpoch, setSecretEpoch] = useState({
    relay: 0,
    socks: 0,
    cfToken: 0,
    cfSocks: 0,
  });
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
    enabled: tab === "logs",
    refetchInterval: 3000,
  });
  const cfBinary = useQuery({
    queryKey: ["gateway", host.id, "cloudflared-binary"],
    queryFn: () => cfBinaryRpc({ action: "info" }),
    enabled: (q) => !!q.state.data?.installing || (tab === "gateway" &&
        (expanded.cloudflared || !!(draft ?? current.data?.config)?.server.cloudflared)),
    refetchInterval: (q) => (q.state.data?.installing ? 1000 : 5000),
  });
  const installCf = useMutation({
    mutationFn: () => cfBinaryRpc({ action: "install" }),
    gcTime: 0,
    onSuccess: async () => {
      await cfBinary.refetch();
      setNotice("已开始安装 cloudflared...");
    },
    onError: () => setNotice("无法启动 cloudflared 安装，请检查状态与网络"),
  });
  const wasCfInstalling = useRef(false);
  useEffect(() => {
    const installing = !!cfBinary.data?.installing;
    if (wasCfInstalling.current && !installing) {
      void cloudflaredQuery.refetch();
    }
    wasCfInstalling.current = installing;
  }, [cfBinary.data?.installing]);
  const change = useMutation({
    mutationFn: (input: Parameters<typeof call>[0]) =>
      call(
        input.action === "save"
          ? { ...input, passwords: passwords.current }
          : input,
      ),
    gcTime: 0,
    onSuccess: async (result) => {
      await current.refetch();
      setDraft(undefined);
      passwords.current = {};
      setEpoch((x) => x + 1);
      setNotice(result.error ?? "已更新");
    },
    onError: () => setNotice("更新失败，请检查地址、端口、密码与目录权限"),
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
      disabled={change.isPending || installCf.isPending}
      onHoverIn={() => !show && setHover(label)}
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
  };
  const server = (update: Partial<Config["server"]>) =>
    edit({ server: { ...cfg.server, ...update } });
  const r = cfg.relay;
  const profile = (update: Partial<RelaySettings>) => {
    const next = { ...r, ...update };
    const cleared = clearStaleRelayPasswords(r, next, passwords.current);
    if (cleared.clearRelay || cleared.clearSocks) {
      setSecretEpoch((prev) => ({
        ...prev,
        relay: prev.relay + (cleared.clearRelay ? 1 : 0),
        socks: prev.socks + (cleared.clearSocks ? 1 : 0),
      }));
    }
    edit({ relay: next });
  };
  const socks = (update: Partial<RelaySettings["socks"]>) =>
    profile({ socks: { ...r.socks, ...update } });
  const cfCfg = cfg.cloudflared;
  const cfProfile = (update: Partial<CloudflaredSettings>) => {
    const next = { ...cfCfg, ...update };
    const cleared = clearStaleCloudflaredSecrets(
      cfCfg,
      next,
      passwords.current,
    );
    if (cleared.clearSocks) {
      setSecretEpoch((prev) => ({ ...prev, cfSocks: prev.cfSocks + 1 }));
    }
    edit({ cloudflared: next });
  };
  const cfSocks = (update: Partial<CloudflaredSettings["socks"]>) =>
    cfProfile({ socks: { ...cfCfg.socks, ...update } });
  const password = (
    key: "relay" | "socks" | "cloudflaredToken" | "cloudflaredSocks",
    value: string,
  ) => {
    passwords.current[key] = value;
    edit({});
  };
  const clearCfToken = () => {
    delete passwords.current.cloudflaredToken;
    passwords.current.clearCloudflaredToken = true;
    setSecretEpoch((prev) => ({ ...prev, cfToken: prev.cfToken + 1 }));
    edit({});
  };
  const save = () => {
    if (
      cfg.server.gostRelay &&
      (!r.host || (r.socks.enabled && !r.socks.host))
    ) {
      setNotice("请填写 Relay 和已启用的 SOCKS5 主机");
      return;
    }
    const prev = saved.relay;
    const changed = (
      a: RelaySettings | RelaySettings["socks"],
      b: RelaySettings | RelaySettings["socks"],
    ) => a.host !== b.host || a.port !== b.port || a.username !== b.username;
    const proxyChanged = changed(r.socks, prev.socks);
    if (
      prev.socks.hasPassword &&
      r.socks.username &&
      proxyChanged &&
      !passwords.current.socks
    ) {
      setNotice("SOCKS5 身份或地址已改变，请重新输入代理密码");
      return;
    }
    if (
      prev.hasPassword &&
      r.username &&
      !passwords.current.relay &&
      (changed(r, prev) ||
        r.transport !== prev.transport ||
        r.serverName !== prev.serverName ||
        (r.transport === "tcp" &&
          r.socks.enabled &&
          (proxyChanged || !prev.socks.enabled)))
    ) {
      setNotice("连接目标已改变，请重新输入 Relay 密码");
      return;
    }
    const prevCf = saved.cloudflared;
    const rawCfToken = passwords.current.cloudflaredToken?.trim();
    if (rawCfToken && !/^[A-Za-z0-9+/_=-]{16,4096}$/.test(rawCfToken)) {
      setNotice("Cloudflared Token 格式无效，请只填写纯 Token 字符串");
      return;
    }
    const cfTokenAvailable =
      !!rawCfToken ||
      (prevCf.hasToken && !passwords.current.clearCloudflaredToken);
    if (cfg.server.cloudflared && !cfTokenAvailable) {
      setNotice("启用 Cloudflared 时需要填写 Tunnel Token");
      return;
    }
    if (cfg.server.cloudflared && cfCfg.socks.enabled && !cfCfg.socks.host) {
      setNotice("请填写已启用的 Cloudflared SOCKS5 主机");
      return;
    }
    const cfSocksMoved = changed(cfCfg.socks, prevCf.socks);
    if (
      prevCf.socks.hasPassword &&
      cfCfg.socks.username &&
      cfSocksMoved &&
      !passwords.current.cloudflaredSocks
    ) {
      setNotice("Cloudflared SOCKS5 身份或地址已改变，请重新输入代理密码");
      return;
    }
    const result = configSchema.safeParse(cfg);
    if (!result.success) {
      const issue = result.error.issues[0];
      setNotice(
        issue.path.includes("defaultModes")
          ? "默认 Agent 模式：" + issue.message
          : "请检查：" + issue.path.join("."),
      );
      return;
    }
    change.mutate({ action: "save", config: result.data });
  };
  const add = (option?: ProjectOption) => {
    const project = projectDraft(cfg.projects, option);
    edit({ projects: [project, ...cfg.projects] });
    setExpanded((prev) => ({ ...prev, projects: true }));
    setOpen(project.id);
    setPicking(false);
  };
  const running = current.data?.running;
  const relaySummary = !cfg.server.gostRelay
    ? "未启用"
    : relay.data
      ? {
          off: "隧道已停止",
          connecting: "正在连接",
          connected: "远端映射已建立",
          retrying: "连接中断，正在重试",
          invalid: "连接参数无效，请检查主机和端口",
          failed: "Relay 未启动，请检查程序与目录权限",
        }[relay.data]
      : relay.isError
        ? "状态读取失败"
        : "正在读取隧道状态";
  const cfSummary = !cfg.server.cloudflared
    ? "未启用"
    : cloudflaredQuery.data
      ? {
          off: "隧道已停止",
          connecting: "正在连接",
          connected: "隧道已连接",
          retrying: "连接中断，正在重试",
          invalid: "Tunnel Token 无效，请检查后重新保存",
          missing: "未找到 cloudflared 可执行文件",
          failed: "Cloudflared 未启动，请检查程序与目录权限",
        }[cloudflaredQuery.data]
      : cloudflaredQuery.isError
        ? "状态读取失败"
        : "正在读取隧道状态";
  const cfTokenCleared =
    !!passwords.current.clearCloudflaredToken &&
    !passwords.current.cloudflaredToken?.trim();
  const binaryInfo = cfBinary.data;
  const formatMb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
  const binaryHint = !binaryInfo
    ? "正在检查 cloudflared 程序状态..."
    : binaryInfo.installing
      ? binaryInfo.progress?.stage === "verifying"
        ? "正在校验 SHA-256..."
        : binaryInfo.progress?.stage === "extracting"
          ? "正在解压 macOS 安装包..."
          : binaryInfo.progress?.total
            ? `正在下载 cloudflared (${formatMb(binaryInfo.progress.downloaded)} / ${formatMb(binaryInfo.progress.total)} MB)...`
            : `正在下载 cloudflared (${formatMb(binaryInfo.progress?.downloaded ?? 0)} MB)...`
      : binaryInfo.installed
        ? binaryInfo.source === "data"
          ? `已安装内置托管版${binaryInfo.version ? ` · ${binaryInfo.version}` : ""}`
          : `已检测到系统版${binaryInfo.version ? ` · ${binaryInfo.version}` : ""}`
        : `未安装 cloudflared（内置托管固定版本 ${binaryInfo.pinnedVersion}）`;
  const installLabel = !binaryInfo
    ? ""
    : !binaryInfo.installed
      ? `一键安装 cloudflared (${binaryInfo.pinnedVersion})`
      : binaryInfo.source === "system"
        ? `安装插件托管版 (${binaryInfo.pinnedVersion})`
        : binaryInfo.version && binaryInfo.version !== binaryInfo.pinnedVersion
          ? `更新至 ${binaryInfo.pinnedVersion}`
          : `重新安装 (${binaryInfo.pinnedVersion})`;
  const backup = async (download: boolean) => {
    try {
      const json = serializeBackup(saved);
      if (download) {
        setNotice(
          downloadBackup(json)
            ? "已请求下载配置备份"
            : "当前环境不支持下载，请复制 JSON",
        );
      } else {
        await copyToClipboard(json);
        setNotice("已复制配置备份");
      }
    } catch {
      setNotice(
        download ? "导出失败，请尝试复制 JSON" : "复制失败，请检查剪贴板权限",
      );
    }
  };
  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      <View style={{
        ...row, paddingHorizontal: layout.compact ? 12 : 24,
        paddingVertical: 12, backgroundColor: c.surface1,
      }}>
        <Icon name="Network" size={21} color={c.foreground} />
        <View style={{ flex: 1, minWidth: 110, gap: 3 }}>
          <View style={row}>
            <Text style={{ ...normal, fontSize: base + 2, fontWeight: "600" }}>MCP Gateway</Text>
            <Text style={muted}>{version === "dev" ? version : "v" + version}</Text>
            <Text style={{ ...muted, color: running ? c.statusSuccess : c.foregroundMuted }}>
              {running ? "运行中" : "已停止"}
            </Text>
          </View>
          <Text numberOfLines={1} ellipsizeMode="middle" selectable style={muted}>
            {hover || (saved.server.publicOrigin ? saved.server.publicOrigin + "/mcp" : "未配置 HTTPS 域名")}
          </Text>
        </View>
        {!draft && (
          <Text style={muted}>{saved.webFirst ? "网页优先" : "常规模式"} · {saved.projects.length} 个项目</Text>
        )}
        {draft &&
          action("Undo2", "放弃修改", () => {
            setDraft(undefined);
            passwords.current = {};
            setEpoch((x) => x + 1);
            setNotice("");
          })}
        {(draft || current.data?.error) && action("Save", "保存", save, true)}
      </View>
      {(notice || current.data?.error || draft) && (
        <Text accessibilityLiveRegion="polite" style={{
          ...muted, paddingHorizontal: layout.compact ? 12 : 24, paddingVertical: 6,
          color: current.data?.error ? c.statusDanger : c.foregroundMuted,
        }}>
          {notice || current.data?.error || "有未保存的修改"}
        </Text>
      )}
      <View style={{
        flexDirection: "row", paddingHorizontal: layout.compact ? 4 : 16,
        borderBottomWidth: 1, borderColor: c.border,
      }}>
        {tabs.map(item => {
          const selected = item.id === tab;
          const color = selected ? c.foreground : c.foregroundMuted;
          return (
            <Pressable key={item.id} accessibilityRole="tab" accessibilityState={{ selected }}
              onPress={() => {
                scroll.current?.scrollTo({ y: 0, animated: false });
                setTab(item.id);
              }}
              style={({ pressed }) => ({
                flex: 1, maxWidth: 126, flexDirection: layout.compact ? "column" : "row",
                alignItems: "center", justifyContent: "center", gap: layout.compact ? 3 : 7,
                minHeight: layout.compact ? 56 : 46, borderBottomWidth: 2,
                borderBottomColor: selected ? c.accent : "transparent",
                backgroundColor: pressed ? c.surface2 : "transparent",
              })}
            >
              <Icon name={item.icon} color={color} size={16} />
              <Text style={{ color, fontSize: layout.compact ? small : base, fontWeight: selected ? "600" : "400" }}>
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <ScrollView
        ref={scroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: layout.compact ? 12 : 24, paddingTop: 10, paddingBottom: 32,
          alignSelf: "center", width: "100%", maxWidth: 1120, gap: 12,
        }}
        key={epoch}
      >
        <Section
          {...section("tasks", "tasks")}
          title="任务中心"
        >
          <TaskBoard
            host={host}
            theme={theme}
            projects={saved.projects}
            globalRules={saved.globalRules}
            enabled={tab === "tasks"}
          />
        </Section>
        <Section
          {...section("projects", "projects")}
          title={"授权项目 · " + cfg.projects.length}
          trailing={action("Plus", "添加项目", () => setPicking(true), true)}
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
                    {p.permissions.runChecks && (
                      <>
                        <SettingsInput
                          label="隔离验证镜像（本地 Docker）"
                          initialValue={p.checkImage ?? ""}
                          onChangeText={checkImage => update({ checkImage })}
                        />
                        <SettingsSelect
                          label="验证容器内存上限"
                          value={String(p.checkMemoryMiB)}
                          options={checkMemoryOptions.map(mib => ({
                            value: String(mib),
                            label: mib < 1024 ? `${mib} MiB` : `${mib / 1024} GiB`,
                          }))}
                          onValueChange={v => update({ checkMemoryMiB: checkMemorySchema.parse(Number(v)) })}
                        />
                      </>
                    )}
                    <RuleFields
                      theme={theme}
                      rules={p}
                      defaults={cfg.globalRules}
                      update={update}
                    />
                  </>
                )}
              </View>
            );
          })}
        </Section>
        <Section
          {...section("globalRules", "projects")}
          title="全局配置"
          summary="Provider、Agent 模式与拒绝规则"
        >
          <Text style={muted}>
            每行一项，也可用逗号分隔。项目可单独覆盖 Provider 和 Agent 模式，拒绝规则始终叠加。
          </Text>
          <RuleFields
            theme={theme}
            rules={cfg.globalRules}
            update={(delta) =>
              edit({ globalRules: { ...cfg.globalRules, ...delta } })
            }
          />
        </Section>
        <Section
          {...section("storage", "storage")}
          title="存储管理"
        >
          <SettingsInput
            label="工作树根目录"
            hint="留空使用默认目录。新路径须为项目和插件数据目录之外的独立绝对路径，无符号链接，权限 0700。保存后不迁移已有工作树。"
            initialValue={cfg.worktreeRoot}
            placeholder="默认目录"
            onChangeText={(worktreeRoot) => edit({ worktreeRoot })}
          />
          <StoragePanel theme={theme} projects={saved.projects} />
        </Section>
        <Section {...section("gateway", "gateway")} title="Gemini 与网关">
          {tab === "gateway" && running && !draft && (
            <GeminiActions
              key={saved.server.publicOrigin}
              theme={theme}
              origin={saved.server.publicOrigin}
            />
          )}
          <SettingsSwitch
            label="启用 OAuth MCP 服务"
            value={cfg.server.enabled}
            onValueChange={(enabled) => server({ enabled })}
          />
          <SettingsSwitch
            label="网页优先（关闭 MCP 直接调度 Agent）"
            value={cfg.webFirst}
            onValueChange={(webFirst) => edit({ webFirst })}
          />
          <SettingsInput
            label="并发 Agent 上限"
            initialValue={String(cfg.maxConcurrentAgents)}
            onChangeText={(s) => edit({ maxConcurrentAgents: Number(s) })}
          />

          <SettingsInput
            label="公网 HTTPS 域名"
            placeholder="https://mcp.example.com"
            initialValue={cfg.server.publicOrigin}
            onChangeText={(s) =>
              server({ publicOrigin: s.trim().replace(/\/$/, "") })
            }
          />
          <SettingsInput
            label="本机反向代理端口"
            initialValue={String(cfg.server.proxyPort)}
            onChangeText={(s) => server({ proxyPort: Number(s) })}
          />
          <Text style={muted}>
            {running
              ? "入口已监听 · 127.0.0.1:" + saved.server.proxyPort
              : "公网入口未启用"}
          </Text>
        </Section>
        <Section {...section("gost", "gateway")} title="GOST Relay" summary={relaySummary}>
          <SettingsSwitch
            label="启用 GOST Relay"
            value={cfg.server.gostRelay}
            onValueChange={(gostRelay) => {
              delete passwords.current.relay;
              delete passwords.current.socks;
              server({ gostRelay });
            }}
          />
          {cfg.server.gostRelay && (
            <>
              {!cfg.server.publicOrigin && (
                <Text style={muted}>待配置 HTTPS 域名，外部访问已阻止</Text>
              )}
              <SettingsInput
                label="远端回环端口"
                initialValue={String(cfg.server.gostRemotePort)}
                onChangeText={(s) => server({ gostRemotePort: Number(s) })}
              />
              <SettingsInput
                label="Relay 主机"
                placeholder="relay.example.com"
                initialValue={r.host}
                onChangeText={(host) => profile({ host })}
              />
              <SettingsInput
                label="Relay 端口"
                initialValue={String(r.port)}
                onChangeText={(s) => profile({ port: Number(s) })}
              />
              <SettingsInput
                label="Relay 用户名"
                placeholder="匿名"
                initialValue={r.username}
                onChangeText={(username) => profile({ username })}
              />
              <SettingsInput
                key={"relay-pw-" + secretEpoch.relay}
                label="Relay 密码"
                initialValue={passwords.current.relay}
                secureTextEntry
                placeholder={r.hasPassword ? "已设置，留空不变" : "未设置"}
                onChangeText={(s) => password("relay", s)}
              />
              <SettingsSelect
                label="传输协议"
                value={r.transport}
                options={[
                  { label: "TLS", value: "tls" },
                  { label: "TCP", value: "tcp" },
                ]}
                onValueChange={(transport) => profile({ transport })}
              />
              {r.transport === "tls" && (
                <SettingsInput
                  label="TLS 证书域名"
                  initialValue={r.serverName}
                  placeholder="默认使用 Relay 主机"
                  onChangeText={(serverName) => profile({ serverName })}
                />
              )}
              <SettingsSelect
                label="smux 版本"
                value={String(r.mux)}
                options={[
                  { label: "v1", value: "1" },
                  { label: "v2", value: "2" },
                ]}
                onValueChange={(v) => profile({ mux: v === "1" ? 1 : 2 })}
              />
              <SettingsSwitch
                label="SOCKS5 前置代理"
                value={r.socks.enabled}
                onValueChange={(enabled) => socks({ enabled })}
              />
              {r.socks.enabled && (
                <>
                  <SettingsInput
                    label="SOCKS5 主机"
                    initialValue={r.socks.host}
                    onChangeText={(host) => socks({ host })}
                  />
                  <SettingsInput
                    label="SOCKS5 端口"
                    initialValue={String(r.socks.port)}
                    onChangeText={(s) => socks({ port: Number(s) })}
                  />
                  <SettingsInput
                    label="SOCKS5 用户名"
                    initialValue={r.socks.username}
                    placeholder="匿名"
                    onChangeText={(username) => socks({ username })}
                  />
                  <SettingsInput
                    key={"socks-pw-" + secretEpoch.socks}
                    label="SOCKS5 密码"
                    initialValue={passwords.current.socks}
                    secureTextEntry
                    placeholder={
                      r.socks.hasPassword ? "已设置，留空不变" : "未设置"
                    }
                    onChangeText={(s) => password("socks", s)}
                  />
                </>
              )}
            </>
          )}
        </Section>
        <Section
          {...section("cloudflared", "gateway")}
          title="Cloudflared 隧道"
          summary={cfSummary}
        >
          <Text style={muted}>{binaryHint}</Text>
          {binaryInfo?.error && !binaryInfo.installing && (
            <Text style={{ fontSize: small, color: c.statusDanger }}>
              {binaryInfo.error}
            </Text>
          )}
          {binaryInfo?.supported && !binaryInfo.installing && (
            <View style={row}>
              {action("Download", installLabel, () => installCf.mutate(), true)}
            </View>
          )}
          {binaryInfo && !binaryInfo.supported && (
            <Text style={muted}>
              当前系统架构暂不支持自动下载，请手动放置 cloudflared
              到数据目录或系统路径。
            </Text>
          )}
          {saved.cloudflared.socks.enabled && saved.cloudflared.socks.host && (
            <Text style={muted}>下载将复用已保存的 SOCKS5 前置代理</Text>
          )}
          <SettingsSwitch
            label="启用 Cloudflared 隧道"
            value={cfg.server.cloudflared}
            onValueChange={(cloudflared) => {
              delete passwords.current.cloudflaredToken;
              delete passwords.current.cloudflaredSocks;
              delete passwords.current.clearCloudflaredToken;
              server({ cloudflared });
            }}
          />
          {cfg.server.cloudflared && (
            <>
              {!cfg.server.publicOrigin && (
                <Text style={muted}>待配置 HTTPS 域名，外部访问已阻止</Text>
              )}
              <Text style={muted}>
                请在 Cloudflare Zero Trust 创建 Remotely-managed Tunnel，并将 Public
                Hostname 指向 http://127.0.0.1:{cfg.server.proxyPort}，保持 Host
                透传并启用 HTTPS。
              </Text>
              <SettingsInput
                key={"cf-token-" + secretEpoch.cfToken}
                label="Tunnel Token"
                initialValue={passwords.current.cloudflaredToken}
                secureTextEntry
                placeholder={
                  cfTokenCleared
                    ? "已标记清除，可粘贴新 Token"
                    : cfCfg.hasToken
                      ? "已设置，留空不变"
                      : "粘贴 Cloudflare Tunnel Token"
                }
                onChangeText={(s) => password("cloudflaredToken", s)}
              />
              {saved.cloudflared.hasToken && !passwords.current.clearCloudflaredToken && (
                <View style={row}>
                  {action(
                    "Trash2",
                    "清除已保存 Token",
                    clearCfToken,
                    true,
                    true,
                  )}
                </View>
              )}
              {cfTokenCleared && (
                <Text style={muted}>
                  已标记清除已保存 Token，保存后生效（可点击顶部撤销）。
                </Text>
              )}
              <SettingsSelect
                label="传输协议"
                value={cfCfg.socks.enabled ? "http2" : cfCfg.protocol}
                disabled={cfCfg.socks.enabled}
                options={
                  cfCfg.socks.enabled
                    ? [{ label: "HTTP/2（SOCKS5 已锁定）", value: "http2" }]
                    : [
                        { label: "自动（优先 QUIC）", value: "auto" },
                        { label: "QUIC", value: "quic" },
                        { label: "HTTP/2", value: "http2" },
                      ]
                }
                onValueChange={(protocol) => cfProfile({ protocol })}
              />
              {!cfCfg.socks.enabled && (
                <SettingsSelect
                  label="边缘节点 IP 版本"
                  value={cfCfg.edgeIpVersion}
                  options={[
                    { label: "自动", value: "auto" },
                    { label: "仅 IPv4", value: "4" },
                    { label: "仅 IPv6", value: "6" },
                  ]}
                  onValueChange={(edgeIpVersion) =>
                    cfProfile({ edgeIpVersion })
                  }
                />
              )}
              <SettingsSwitch
                label="SOCKS5 前置代理（实验性，仅 HTTP/2）"
                value={cfCfg.socks.enabled}
                onValueChange={(enabled) => cfSocks({ enabled })}
              />
              {cfCfg.socks.enabled && (
                <>
                  <Text style={muted}>
                    官方 cloudflared 原生不支持出站 SOCKS5（且会忽略
                    HTTP_PROXY / ALL_PROXY）。启用后插件会通过本机 TCP→SOCKS5
                    转发器与测试版边缘参数强制走 HTTP/2，不支持 QUIC；如需原生代理建议使用
                    GOST Relay 或宿主机 TUN 透明代理。
                  </Text>
                  <SettingsInput
                    label="SOCKS5 主机"
                    initialValue={cfCfg.socks.host}
                    onChangeText={(host) => cfSocks({ host })}
                  />
                  <SettingsInput
                    label="SOCKS5 端口"
                    initialValue={String(cfCfg.socks.port)}
                    onChangeText={(s) => cfSocks({ port: Number(s) })}
                  />
                  <SettingsInput
                    label="SOCKS5 用户名"
                    initialValue={cfCfg.socks.username}
                    placeholder="匿名"
                    onChangeText={(username) => cfSocks({ username })}
                  />
                  <SettingsInput
                    key={"cf-socks-pw-" + secretEpoch.cfSocks}
                    label="SOCKS5 密码"
                    initialValue={passwords.current.cloudflaredSocks}
                    secureTextEntry
                    placeholder={
                      cfCfg.socks.hasPassword ? "已设置，留空不变" : "未设置"
                    }
                    onChangeText={(s) => password("cloudflaredSocks", s)}
                  />
                </>
              )}
            </>
          )}
        </Section>
        <Section {...section("backup", "gateway")} title="配置备份">
          <Text style={muted}>
            仅导出已保存的配置，包含项目路径与权限，不含密码和 OAuth 凭据。
          </Text>
          <View style={row}>
            {Platform.OS === "web" &&
              action("Download", "导出 JSON", () => void backup(true), true)}
            {action("Copy", "复制 JSON", () => void backup(false), true)}
          </View>
        </Section>
        <Section
          {...section("logs", "logs")}
          title="最近调用"
          trailing={
            expanded.logs &&
            action("RefreshCw", "刷新日志", () => void history.refetch())
          }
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
        </Section>
      </ScrollView>
      <Modal title="选择 Paseo 项目" open={picking} onOpenChange={setPicking}>
        <Modal.Content scrollable={false}>
          {picking && (
            <ProjectChoices
              host={host}
              theme={theme}
              configured={cfg.projects}
              onSelect={add}
            />
          )}
          <View style={{ ...row, justifyContent: "space-between" }}>
            {action("Pencil", "手动填写", () => add(), true)}
            {action("X", "取消", () => setPicking(false), true)}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
