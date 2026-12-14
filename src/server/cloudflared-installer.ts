import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { Denied } from "./sandbox";
import { dialSocks5, type Socks5ProxyConfig } from "./socks5-bridge";

export const CLOUDFLARED_VERSION = "2026.12.0";

export type CloudflaredAsset = {
  filename: string;
  sha256: string;
  tgz: boolean;
};

export const CLOUDFLARED_ASSETS: Record<string, CloudflaredAsset> = {
  "linux-x64": {
    filename: "cloudflared-linux-amd64",
    sha256: "55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef",
    tgz: false,
  },
  "linux-arm64": {
    filename: "cloudflared-linux-arm64",
    sha256: "113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373",
    tgz: false,
  },
  "darwin-x64": {
    filename: "cloudflared-darwin-amd64.tgz",
    sha256: "09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7",
    tgz: true,
  },
  "darwin-arm64": {
    filename: "cloudflared-darwin-arm64.tgz",
    sha256: "898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60",
    tgz: true,
  },
};

export type InstallProgress = {
  stage: "downloading" | "verifying" | "extracting";
  downloaded: number;
  total?: number;
};

export type InstallCloudflaredOptions = {
  proxy?: Socks5ProxyConfig;
  onProgress?: (progress: InstallProgress) => void;
  platform?: string;
  arch?: string;
  assets?: Record<string, CloudflaredAsset>;
  baseUrl?: string;
  allowLocalTestUrl?: boolean;
  verifyExecutable?: boolean;
};

const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_TAR_BYTES = 128 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const IDLE_TIMEOUT_MS = 30_000;
const OVERALL_TIMEOUT_MS = 300_000;

const versionCache = new Map<string, string | undefined>();

export function isPlatformSupported(
  platform: string = process.platform,
  arch: string = process.arch,
  assets: Record<string, CloudflaredAsset> = CLOUDFLARED_ASSETS,
): boolean {
  return Object.hasOwn(assets, `${platform}-${arch}`);
}

export function isAllowedDownloadUrl(
  rawUrl: string,
  allowLocalTestUrl = false,
): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (allowLocalTestUrl) {
    return (
      (u.protocol === "https:" || u.protocol === "http:") &&
      u.hostname === "127.0.0.1"
    );
  }
  return (
    u.protocol === "https:" &&
    (u.hostname === "github.com" || u.hostname.endsWith(".githubusercontent.com"))
  );
}

export function parseProxyUrl(raw: string): Socks5ProxyConfig {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Denied("代理地址格式无效");
  }
  if (u.protocol !== "socks5:" && u.protocol !== "socks5h:") {
    throw new Denied("仅支持 socks5:// 或 socks5h:// 代理地址");
  }
  if (!u.hostname || (u.pathname && u.pathname !== "/") || u.search || u.hash) {
    throw new Denied("代理地址包含无效路径或参数");
  }
  const port = u.port ? Number(u.port) : 1080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Denied("代理端口无效");
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const username = u.username ? decodeURIComponent(u.username) : undefined;
  const password = u.password ? decodeURIComponent(u.password) : undefined;
  if (username !== undefined && Buffer.byteLength(username) > 255) {
    throw new Denied("代理用户名超过 255 字节");
  }
  if (password !== undefined && Buffer.byteLength(password) > 255) {
    throw new Denied("代理密码超过 255 字节");
  }
  return { host, port, username, password };
}

type DownloadOptions = {
  proxy?: Socks5ProxyConfig;
  onProgress?: (progress: InstallProgress) => void;
  allowLocalTestUrl?: boolean;
  overallTimeoutMs?: number;
  idleTimeoutMs?: number;
};

function requestOnce(
  u: URL,
  proxy: Socks5ProxyConfig | undefined,
  idleTimeoutMs: number,
  onResponse: (res: http.IncomingMessage) => void,
  onError: (err: Error) => void,
): () => void {
  let cancelled = false;
  let activeSocket: net.Socket | tls.TLSSocket | undefined;
  let req: http.ClientRequest;

  const abort = () => {
    cancelled = true;
    activeSocket?.destroy();
    req?.destroy();
  };

  const headers = {
    Host: u.host,
    "User-Agent": "paseo-mcp-gateway",
  };

  if (proxy) {
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    // Do not pass `agent: false` alongside `createConnection`, or Node's Agent ignores `createConnection`.
    req = http.request(
      {
        method: "GET",
        hostname: u.hostname,
        port,
        path: u.pathname + u.search,
        headers,
        createConnection(_opts, cb) {
          void dialSocks5(proxy, { host: u.hostname, port }, idleTimeoutMs)
            .then(({ socket, leftover }) => {
              if (cancelled) {
                socket.destroy();
                return;
              }
              activeSocket = socket;
              if (leftover.length > 0) socket.unshift(leftover);
              if (u.protocol === "https:") {
                const tlsSocket = tls.connect(
                  {
                    socket,
                    ...(net.isIP(u.hostname) ? {} : { servername: u.hostname }),
                    rejectUnauthorized: true,
                  },
                  () => {
                    if (cancelled) {
                      tlsSocket.destroy();
                      return;
                    }
                    cb(null, tlsSocket);
                  },
                );
                activeSocket = tlsSocket;
                tlsSocket.once("error", (err) => {
                  tlsSocket.destroy();
                  cb(err, undefined as unknown as net.Socket);
                });
              } else {
                cb(null, socket);
              }
            })
            .catch((err) => {
              cb(
                err instanceof Error ? err : new Error(String(err)),
                undefined as unknown as net.Socket,
              );
            });
          return undefined as unknown as net.Socket;
        },
      },
      onResponse,
    );
  } else {
    const mod = u.protocol === "https:" ? https : http;
    req = mod.request(
      u,
      {
        method: "GET",
        agent: false,
        headers,
      },
      onResponse,
    );
  }

  req.setTimeout(idleTimeoutMs, () => {
    req.destroy(new Error("Download timeout"));
  });
  req.on("error", onError);
  req.end();
  return abort;
}

async function downloadToFile(
  initialUrl: string,
  destPath: string,
  opts: DownloadOptions = {},
): Promise<{ sha256: string; bytes: number }> {
  const allowLocalTestUrl = !!opts.allowLocalTestUrl;
  const idleTimeoutMs = opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const overallTimeoutMs = opts.overallTimeoutMs ?? OVERALL_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let finished = false;
    let currentAbort: (() => void) | undefined;
    let fileStream: fs.WriteStream | undefined;

    const cleanupFile = () => {
      try {
        fs.rmSync(destPath, { force: true });
      } catch {
        // ignore
      }
    };

    const overallTimer = setTimeout(() => {
      fail(new Error("Download timeout"));
    }, overallTimeoutMs);

    const fail = (err: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(overallTimer);
      currentAbort?.();
      fileStream?.destroy();
      cleanupFile();
      reject(err);
    };

    const succeed = (sha256: string, bytes: number) => {
      if (finished) return;
      finished = true;
      clearTimeout(overallTimer);
      resolve({ sha256, bytes });
    };

    const follow = (rawUrl: string, redirects: number) => {
      if (finished) return;
      if (!isAllowedDownloadUrl(rawUrl, allowLocalTestUrl)) {
        fail(new Error("Disallowed download URL"));
        return;
      }
      const u = new URL(rawUrl);
      currentAbort = requestOnce(
        u,
        opts.proxy,
        idleTimeoutMs,
        (res) => {
          if (finished) {
            res.resume();
            return;
          }
          const status = res.statusCode ?? 0;
          if ([301, 302, 303, 307, 308].includes(status)) {
            res.resume();
            const location = res.headers.location;
            if (!location || redirects >= MAX_REDIRECTS) {
              fail(new Error("Too many or invalid redirects"));
              return;
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(location, u).href;
            } catch {
              fail(new Error("Invalid redirect URL"));
              return;
            }
            follow(nextUrl, redirects + 1);
            return;
          }
          if (status !== 200) {
            res.resume();
            fail(new Error(`HTTP ${status}`));
            return;
          }

          const rawLength = res.headers["content-length"];
          const total =
            rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
          if (total !== undefined && total > MAX_DOWNLOAD_BYTES) {
            res.resume();
            fail(new Error("Download size exceeds limit"));
            return;
          }

          const hash = createHash("sha256");
          const out = fs.createWriteStream(destPath, {
            mode: 0o600,
            flags: "wx",
          });
          fileStream = out;

          let downloaded = 0;
          let streamEnded = false;
          let fileClosed = false;

          const maybeComplete = () => {
            if (streamEnded && fileClosed) {
              succeed(hash.digest("hex"), downloaded);
            }
          };

          out.on("error", (err) => fail(err));
          out.on("close", () => {
            fileClosed = true;
            maybeComplete();
          });

          res.on("data", (chunk: Buffer) => {
            if (finished) return;
            downloaded += chunk.length;
            if (downloaded > MAX_DOWNLOAD_BYTES) {
              fail(new Error("Download size exceeds limit"));
              return;
            }
            hash.update(chunk);
            opts.onProgress?.({
              stage: "downloading",
              downloaded,
              total,
            });
            if (!out.write(chunk)) {
              res.pause();
              out.once("drain", () => {
                if (!finished) res.resume();
              });
            }
          });

          res.on("error", (err) => fail(err));
          res.on("end", () => {
            if (finished) return;
            if (!res.complete) {
              fail(new Error("Download truncated"));
              return;
            }
            streamEnded = true;
            out.end();
          });
          res.on("close", () => {
            if (!finished && !streamEnded) {
              fail(new Error("Download stream closed early"));
            }
          });
        },
        (err) => fail(err),
      );
    };

    follow(initialUrl, 0);
  });
}

function parseOctal(buf: Buffer, start: number, end: number): number {
  let str = "";
  for (let i = start; i < end; i++) {
    const b = buf[i];
    if (b === 0) break;
    str += String.fromCharCode(b);
  }
  const trimmed = str.trim();
  if (!trimmed) return 0;
  if (!/^[0-7]+$/.test(trimmed)) {
    throw new Error("Invalid tar octal field");
  }
  return Number.parseInt(trimmed, 8);
}

function readCString(buf: Buffer, start: number, end: number): string {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop++;
  return buf.subarray(start, stop).toString("utf8");
}

function parsePaxPath(data: Buffer): string | undefined {
  const text = data.toString("utf8");
  let idx = 0;
  while (idx < text.length) {
    const space = text.indexOf(" ", idx);
    if (space <= idx) break;
    const len = Number(text.slice(idx, space));
    if (!Number.isInteger(len) || len <= 0) break;
    const record = text.slice(space + 1, idx + len);
    if (record.startsWith("path=")) {
      return record.slice(5).replace(/\n$/, "");
    }
    idx += len;
  }
  return undefined;
}

/** Extract the `cloudflared` regular file entry from a `.tgz` archive into `destPath`. */
export function extractCloudflaredFromTgz(tgzPath: string, destPath: string) {
  const tar = zlib.gunzipSync(fs.readFileSync(tgzPath), {
    maxOutputLength: MAX_TAR_BYTES,
  });

  let offset = 0;
  let nextPaxPath: string | undefined;

  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512);
    if (block.every((b) => b === 0)) break;

    const expectedSum = parseOctal(block, 148, 156);
    let actualSum = 0;
    for (let i = 0; i < 512; i++) {
      actualSum += i >= 148 && i < 156 ? 0x20 : block[i];
    }
    if (actualSum !== expectedSum) {
      throw new Error("Invalid tar header checksum");
    }

    const size = parseOctal(block, 124, 136);
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > MAX_TAR_BYTES ||
      offset + 512 + size > tar.length
    ) {
      throw new Error("Invalid tar entry size");
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedBlocks = Math.ceil(size / 512) * 512;
    const typeflag = block[156];

    if (typeflag === 0x78) {
      nextPaxPath = parsePaxPath(tar.subarray(dataStart, dataEnd));
      offset = dataStart + paddedBlocks;
      continue;
    }
    if (typeflag === 0x67) {
      offset = dataStart + paddedBlocks;
      continue;
    }

    const rawName = readCString(block, 0, 100);
    const magic = block.subarray(257, 262).toString("ascii");
    const prefix = magic === "ustar" ? readCString(block, 345, 500) : "";
    const entryName =
      nextPaxPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    nextPaxPath = undefined;

    const normalized = entryName.startsWith("./")
      ? entryName.slice(2)
      : entryName;

    if (normalized === "cloudflared") {
      if (typeflag !== 0 && typeflag !== 0x30) {
        throw new Error("Invalid tar entry type for cloudflared");
      }
      if (size === 0) {
        throw new Error("Empty cloudflared binary in archive");
      }
      fs.writeFileSync(destPath, tar.subarray(dataStart, dataEnd), {
        mode: 0o700,
        flag: "wx",
      });
      return;
    }

    offset = dataStart + paddedBlocks;
  }

  throw new Error("Archive missing cloudflared binary");
}

export async function detectCloudflaredVersion(
  binaryPath: string,
): Promise<string | undefined> {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(binaryPath);
  } catch {
    return undefined;
  }
  const key = `${binaryPath}:${stat.mtimeMs}:${stat.size}`;
  if (versionCache.has(key)) return versionCache.get(key);

  const version = await new Promise<string | undefined>((resolve) => {
    execFile(
      binaryPath,
      ["--version"],
      { env: { LANG: "C.UTF-8" }, timeout: 3000 },
      (err, stdout, stderr) => {
        if (err) {
          resolve(undefined);
          return;
        }
        const match = /\b(\d{4}\.\d+\.\d+)\b/.exec(
          `${stdout ?? ""}\n${stderr ?? ""}`,
        );
        resolve(match?.[1]);
      },
    );
  });

  if (versionCache.size >= 64) {
    const oldest = versionCache.keys().next().value;
    if (oldest) versionCache.delete(oldest);
  }
  versionCache.set(key, version);
  return version;
}

async function runVersionSmokeCheck(binaryPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(
      binaryPath,
      ["--version"],
      { env: { LANG: "C.UTF-8" }, timeout: 3000 },
      (err) => {
        if (err) reject(new Error("Downloaded binary failed version check"));
        else resolve();
      },
    );
  });
}

export async function installCloudflared(
  dataDir: string,
  options: InstallCloudflaredOptions = {},
): Promise<{ path: string; version?: string; pinnedVersion: string }> {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(dataDir);
  const uid = process.getuid?.();
  if (
    !dirStat.isDirectory() ||
    (uid !== undefined && dirStat.uid !== uid) ||
    (dirStat.mode & 0o777) !== 0o700
  ) {
    throw new Denied("网关数据目录权限不安全（需要当前用户所有且权限为 0700）");
  }

  const finalBin = path.join(dataDir, "cloudflared");
  const existing = fs.lstatSync(finalBin, { throwIfNoEntry: false });
  if (existing?.isDirectory()) {
    throw new Denied("目标位置是目录，无法安装 cloudflared");
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const assets = options.assets ?? CLOUDFLARED_ASSETS;
  const asset = assets[`${platform}-${arch}`];
  if (!asset) {
    throw new Denied("当前系统架构暂不支持自动下载 cloudflared");
  }

  const base = (
    options.baseUrl ??
    `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}`
  ).replace(/\/$/, "");
  const url = `${base}/${asset.filename}`;
  if (!isAllowedDownloadUrl(url, !!options.allowLocalTestUrl)) {
    throw new Error("Disallowed download URL");
  }

  const tempDownload = path.join(
    dataDir,
    `.cloudflared-dl-${randomBytes(8).toString("hex")}`,
  );
  const tempBin = path.join(
    dataDir,
    `.cloudflared-bin-${randomBytes(8).toString("hex")}`,
  );

  try {
    const result = await downloadToFile(url, tempDownload, {
      proxy: options.proxy,
      onProgress: options.onProgress,
      allowLocalTestUrl: options.allowLocalTestUrl,
    });

    options.onProgress?.({
      stage: "verifying",
      downloaded: result.bytes,
      total: result.bytes,
    });
    if (result.sha256.toLowerCase() !== asset.sha256.toLowerCase()) {
      throw new Error("SHA-256 checksum mismatch");
    }

    if (asset.tgz) {
      options.onProgress?.({
        stage: "extracting",
        downloaded: result.bytes,
        total: result.bytes,
      });
      extractCloudflaredFromTgz(tempDownload, tempBin);
      fs.rmSync(tempDownload, { force: true });
    } else {
      fs.chmodSync(tempDownload, 0o700);
      fs.renameSync(tempDownload, tempBin);
    }

    if (options.verifyExecutable !== false) {
      await runVersionSmokeCheck(tempBin);
    }

    fs.renameSync(tempBin, finalBin);
    const version = await detectCloudflaredVersion(finalBin);
    return { path: finalBin, version, pinnedVersion: CLOUDFLARED_VERSION };
  } finally {
    fs.rmSync(tempDownload, { force: true });
    fs.rmSync(tempBin, { force: true });
  }
}

export function sanitizeInstallError(err: unknown): string {
  if (err instanceof Denied) return err.message;
  const msg = err instanceof Error ? err.message : String(err);
  if (/checksum/i.test(msg)) return "文件 SHA-256 校验失败，已中止安装";
  if (/SOCKS5/i.test(msg)) return "SOCKS5 代理连接或认证失败";
  if (/timeout/i.test(msg)) return "下载超时，请检查网络或代理设置";
  if (/HTTP \d+|redirect|size|truncated|stream/i.test(msg)) {
    return "下载失败，请检查网络或代理设置";
  }
  if (/Archive|tar|gunzip|header|entry|Empty cloudflared/i.test(msg)) {
    return "安装包解压或完整性校验失败";
  }
  if (/version check/i.test(msg)) return "下载后的程序无法正常运行";
  if (/Disallowed download URL/i.test(msg)) return "下载地址不受信任";
  return "安装失败，请检查网络、代理与目录权限";
}
