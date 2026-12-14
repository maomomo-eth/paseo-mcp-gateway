import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLOUDFLARED_VERSION,
  installCloudflared,
  parseProxyUrl,
  sanitizeInstallError,
} from "../src/server/cloudflared-installer";
import { Store } from "../src/server/config-store";
import { Denied } from "../src/server/sandbox";

export type InstallArgs = {
  dir: string;
  proxy?: string;
  useConfigProxy: boolean;
};

export function parseInstallArgs(
  argv: string[],
  envDir = process.env.PASEO_GATEWAY_DIR,
): InstallArgs {
  let dir = envDir ?? path.join(os.homedir(), ".paseo-mcp-gateway");
  let proxy: string | undefined;
  let useConfigProxy = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--use-config-proxy") {
      useConfigProxy = true;
    } else if (arg === "--dir") {
      const next = argv[++i];
      if (!next) throw new Denied("缺少 --dir 参数值");
      dir = next;
    } else if (arg.startsWith("--dir=")) {
      dir = arg.slice(6);
      if (!dir) throw new Denied("缺少 --dir 参数值");
    } else if (arg === "--proxy") {
      const next = argv[++i];
      if (!next) throw new Denied("缺少 --proxy 参数值");
      proxy = next;
    } else if (arg.startsWith("--proxy=")) {
      proxy = arg.slice(8);
      if (!proxy) throw new Denied("缺少 --proxy 参数值");
    } else {
      throw new Denied("未知参数：" + arg);
    }
  }

  return { dir, proxy, useConfigProxy };
}

async function main() {
  const args = parseInstallArgs(process.argv.slice(2));
  const proxy = args.proxy
    ? parseProxyUrl(args.proxy)
    : args.useConfigProxy
      ? new Store(args.dir).cloudflaredSocksProxy()
      : undefined;

  if (args.useConfigProxy && !proxy) {
    console.log("网关配置中未启用 SOCKS5 前置代理，将直连下载。");
  } else if (proxy) {
    console.log("将通过 SOCKS5 代理下载官方 cloudflared...");
  }

  console.log(`正在准备安装官方 cloudflared ${CLOUDFLARED_VERSION}...`);
  let lastPercent = -1;
  const result = await installCloudflared(args.dir, {
    proxy,
    onProgress: (progress) => {
      if (progress.stage === "downloading" && progress.total) {
        const pct = Math.floor((progress.downloaded * 100) / progress.total);
        if (pct >= lastPercent + 20 || pct === 100) {
          lastPercent = pct;
          console.log(`下载进度: ${pct}%`);
        }
      } else if (progress.stage === "verifying") {
        console.log("正在校验 SHA-256...");
      } else if (progress.stage === "extracting") {
        console.log("正在解压 macOS 安装包...");
      }
    },
  });

  console.log(
    `安装完成：${result.path}${result.version ? ` (版本 ${result.version})` : ""}`,
  );
}

const isEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntry) {
  main().catch((err) => {
    console.error("安装失败：" + sanitizeInstallError(err));
    process.exitCode = 1;
  });
}
