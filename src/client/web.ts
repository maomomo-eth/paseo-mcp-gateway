import { Platform } from "react-native";
import { copyText } from "@getpaseo/plugin/client/ui";

type CopyEvent = {
  clipboardData?: { setData(type: string, value: string): void };
  preventDefault(): void;
};

// 插件同时在原生端运行，只声明本文件实际用到的浏览器接口。
type Browser = {
  document?: {
    createElement(tag: "a"): { download: string; href: string; click(): void };
    addEventListener(
      type: "copy",
      fn: (event: CopyEvent) => void,
      capture: boolean,
    ): void;
    removeEventListener(
      type: "copy",
      fn: (event: CopyEvent) => void,
      capture: boolean,
    ): void;
    execCommand(command: "copy"): boolean;
  };
  navigator?: {
    clipboard?: {
      writeText?(text: string): Promise<void>;
      write?(items: unknown[]): Promise<void>;
    };
  };
  ClipboardItem?: new (data: { "text/plain": Promise<Blob> }) => unknown;
  Blob: new (text: string[], options: { type: string }) => Blob;
  URL?: {
    createObjectURL(blob: Blob): string;
    revokeObjectURL(url: string): void;
  };
};

export function downloadBackup(json: string) {
  if (Platform.OS !== "web") return false;
  const { document, URL, Blob } = globalThis as unknown as Browser;
  if (!document?.createElement || !URL?.createObjectURL || !Blob) return false;
  const link = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
  link.download = `paseo-mcp-gateway-${stamp}.json`;
  const url = URL.createObjectURL(
    new Blob([json], { type: "application/json;charset=utf-8" }),
  );
  try {
    link.href = url;
    link.click();
    return true;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

function copyViaEvent(text: string, doc: Browser["document"]) {
  if (!doc?.execCommand) return false;
  let supplied = false;
  function onCopy(event: CopyEvent) {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
    supplied = true;
  }
  // HTTP 页面可能没有异步剪贴板。只处理本次同步复制，不在 DOM 中插入配对码。
  doc.addEventListener("copy", onCopy, true);
  try {
    return doc.execCommand("copy") && supplied;
  } finally {
    doc.removeEventListener("copy", onCopy, true);
  }
}

export async function copyToClipboard(text: string) {
  if (Platform.OS !== "web") return copyText(text);
  const { navigator, document } = globalThis as unknown as Browser;
  const clipboard = navigator?.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return;
    } catch (error) {
      if (error instanceof Error && error.name === "NotAllowedError")
        throw error;
    }
  }
  if (!copyViaEvent(text, document)) throw new Error("浏览器无法复制");
}

// 在点击时就启动写入，避免等待配对 RPC 后浏览器不再认可用户手势。
export async function beginPairingCopy(
  getCode: () => Promise<string>,
): Promise<boolean> {
  if (Platform.OS !== "web") return false;
  const { navigator, ClipboardItem, Blob } = globalThis as unknown as Browser;
  const clipboard = navigator?.clipboard;
  if (!clipboard?.write || !ClipboardItem) return false;
  const blob = getCode().then(
    (text) => new Blob([text], { type: "text/plain" }),
  );
  // 浏览器可能在读取异步内容之前就拒绝写入。
  void blob.catch(() => {});
  await clipboard.write([new ClipboardItem({ "text/plain": blob })]);
  return true;
}
