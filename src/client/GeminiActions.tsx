import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { management, pairing } from "../shared/types";
import { beginPairingCopy, copyToClipboard } from "./web";

type Feedback = {
  message: string;
  error?: boolean;
  fallback?: string;
  expiresAt?: number;
};
async function withTimeout<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("操作超时")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export function GeminiActions({
  theme,
  origin,
}: Pick<PluginSurfaceProps, "theme"> & { origin: string }) {
  const pair = useRpc(pairing);
  const manage = useRpc(management);
  const [info, setInfo] = useState<Feedback>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const inFlight = useRef(false);
  const c = theme.colors;
  const fontSize = theme.fontSize?.base ?? 14;
  const row = {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  } as const;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (!info?.expiresAt) return;
    const timer = setTimeout(
      () => setInfo({ message: "配对码已过期，请重新获取。" }),
      Math.max(0, info.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [info]);

  async function copy(
    value: string,
    expiresAt?: number,
    pending?: Promise<boolean>,
  ): Promise<Feedback> {
    try {
      if (!pending || !(await withTimeout(pending, 4000))) {
        await withTimeout(copyToClipboard(value), 4000);
      }
      return {
        message: expiresAt
          ? "一次性配对码已复制，5 分钟内有效。"
          : "MCP 地址已复制。",
        expiresAt,
      };
    } catch (error) {
      return {
        message:
          error instanceof Error && error.name === "NotAllowedError"
            ? "浏览器未允许复制，请检查 Paseo 页面的剪贴板权限或手动复制。"
            : "自动复制失败，请重试或选中下方内容复制。",
        error: true,
        fallback: value,
        expiresAt,
      };
    }
  }

  async function run(kind: "address" | "pair" | "revoke" | "retry") {
    if (inFlight.current) return;
    if (
      kind === "retry" &&
      (!info?.fallback || (info.expiresAt && info.expiresAt <= Date.now()))
    )
      return;
    inFlight.current = true;
    setBusy(true);
    setConfirm(false);
    setInfo({
      message: {
        address: "正在复制地址…",
        pair: "正在获取配对码…",
        revoke: "正在撤销授权…",
        retry: "正在复制…",
      }[kind],
    });
    try {
      if (kind === "revoke") {
        await withTimeout(manage({ action: "revoke" }), 15000);
        setInfo({ message: "已撤销 Gemini 授权，旧令牌和配对码已失效。" });
      } else if (kind === "address") {
        setInfo(await copy(origin + "/mcp"));
      } else if (kind === "retry") {
        if (info?.fallback) setInfo(await copy(info.fallback, info.expiresAt));
      } else {
        const request = withTimeout(pair({}), 15000);
        const pending = beginPairingCopy(async () => {
          const result = await request;
          if (!active.current) throw new Error("面板已关闭");
          return result.code;
        });
        void pending.catch(() => {});
        const result = await request;
        if (active.current)
          setInfo(await copy(result.code, result.expiresAt, pending));
      }
    } catch {
      setInfo({
        error: true,
        message:
          kind === "revoke"
            ? "撤销未确认，请检查 Paseo 连接后重试。"
            : "获取配对码失败，请检查 OAuth 入口和 Paseo 连接。",
      });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  function button(
    name: string,
    label: string,
    press: () => void,
    danger = false,
  ) {
    const color = danger ? c.statusDanger : c.foreground;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={busy}
        onPress={press}
        style={({ pressed }) => ({
          ...row,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 6,
          opacity: busy ? 0.6 : 1,
          backgroundColor: pressed ? c.surface2 : c.surface1,
        })}
      >
        <Icon name={name} size={16} color={color} />
        <Text style={{ fontSize, color, flexShrink: 1 }}>{label}</Text>
      </Pressable>
    );
  }
  return (
    <View style={{ gap: 8 }}>
      {confirm ? (
        <View style={{ gap: 8 }}>
          <Text style={{ fontSize, color: c.foreground }}>
            撤销后，Gemini 需要重新配对。确认撤销？
          </Text>
          <View style={row}>
            {button("X", "取消", () => setConfirm(false))}
            {button("Unlink", "确认撤销", () => void run("revoke"), true)}
          </View>
        </View>
      ) : (
        <View style={row}>
          {button("Link", "复制 MCP 地址", () => void run("address"))}
          {button("KeyRound", "复制一次性配对码", () => void run("pair"))}
          {button(
            "Unlink",
            "撤销 Gemini 授权",
            () => {
              setInfo(undefined);
              setConfirm(true);
            },
            true,
          )}
        </View>
      )}
      {info && (
        <View style={{ gap: 6 }}>
          <Text
            accessibilityLiveRegion="polite"
            style={{
              fontSize,
              color: info.error
                ? c.statusDanger
                : busy
                  ? c.foregroundMuted
                  : c.statusSuccess,
            }}
          >
            {info.message}
          </Text>
          {info.fallback && (
            <>
              <Text
                selectable
                style={{
                  fontSize: theme.fontSize?.code ?? 13,
                  color: c.foreground,
                }}
              >
                {info.fallback}
              </Text>
              <View style={row}>
                {button("Copy", "重试复制", () => void run("retry"))}
                {button("EyeOff", "隐藏", () => setInfo(undefined))}
              </View>
            </>
          )}
        </View>
      )}
    </View>
  );
}
