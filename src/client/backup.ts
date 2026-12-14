import { configSchema, type Config } from "../shared/types";

export type DownloadBrowser = {
  document?: {
    body?: { appendChild(node: unknown): void };
    createElement(tag: "a"): {
      download?: string;
      href: string;
      click(): void;
      remove?(): void;
    };
  };
  Blob?: new (text: string[], options: { type: string }) => unknown;
  URL?: {
    createObjectURL?(blob: unknown): string;
    revokeObjectURL?(url: string): void;
  };
};

// 使用管理面板的公开配置格式，禁止将服务端私有字段带入备份。
export function serializeBackup(saved: Config) {
  const config = configSchema.parse(saved);
  config.relay.hasPassword = false;
  config.relay.socks.hasPassword = false;
  config.cloudflared.hasToken = false;
  config.cloudflared.socks.hasPassword = false;
  return JSON.stringify(config, null, 2) + "\n";
}

export function triggerBrowserDownload(
  json: string,
  browser: DownloadBrowser,
  schedule: (fn: () => void, ms: number) => void = (fn, ms) => {
    setTimeout(fn, ms);
  },
) {
  const { document, URL, Blob } = browser;
  if (
    !document?.createElement ||
    typeof URL?.createObjectURL !== "function" ||
    typeof URL?.revokeObjectURL !== "function" ||
    typeof Blob !== "function"
  )
    return false;
  const link = document.createElement("a");
  if (!("download" in link)) return false;
  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
  link.download = `paseo-mcp-gateway-${stamp}.json`;
  const url = URL.createObjectURL(
    new Blob([json], { type: "application/json;charset=utf-8" }),
  );
  try {
    link.href = url;
    document.body?.appendChild(link);
    link.click();
    return true;
  } finally {
    link.remove?.();
    schedule(() => URL.revokeObjectURL?.(url), 30000);
  }
}
