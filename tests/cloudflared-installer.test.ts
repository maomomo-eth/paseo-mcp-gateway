import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import zlib from "node:zlib";
import { parseInstallArgs } from "../scripts/install-cloudflared";
import {
  CLOUDFLARED_VERSION,
  installCloudflared,
  isAllowedDownloadUrl,
  parseProxyUrl,
  type CloudflaredAsset,
} from "../src/server/cloudflared-installer";
import { Store } from "../src/server/config-store";
import { Gateway } from "../src/server/mcp-server";
import { MockAdapter } from "../src/server/paseo-bridge";

function tarHeader(
  name: string,
  size: number,
  typeflag: number,
  linkname = "",
): Buffer {
  const buf = Buffer.alloc(512, 0);
  buf.write(name, 0, 100, "utf8");
  buf.write("0000755\0", 100, 8, "ascii");
  buf.write("0000000\0", 108, 8, "ascii");
  buf.write("0000000\0", 116, 8, "ascii");
  buf.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  buf.write("00000000000\0", 136, 12, "ascii");
  buf.fill(0x20, 148, 156);
  buf[156] = typeflag;
  if (linkname) buf.write(linkname, 157, 100, "utf8");
  buf.write("ustar\0", 257, 6, "ascii");
  buf.write("00", 263, 2, "ascii");

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return buf;
}

function buildTgz(
  entries: {
    name: string;
    content?: Buffer;
    typeflag?: number;
    linkname?: string;
  }[],
): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const content = entry.content ?? Buffer.alloc(0);
    const typeflag = entry.typeflag ?? 0x30;
    parts.push(tarHeader(entry.name, content.length, typeflag, entry.linkname));
    if (content.length > 0) {
      parts.push(content);
      const rem = content.length % 512;
      if (rem !== 0) parts.push(Buffer.alloc(512 - rem, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(parts));
}

function makeStubScript(extra = "") {
  return Buffer.from(
    `#!${process.execPath}
const arg = process.argv[2];
if (arg === "--version") {
  console.log("cloudflared version ${CLOUDFLARED_VERSION} (built test)");
  process.exit(0);
}
${extra}
`,
    "utf8",
  );
}

function startAssetServer(files: Record<string, Buffer>, redirectFrom?: string) {
  const server = http.createServer((req, res) => {
    const reqPath = req.url ?? "/";
    if (redirectFrom && reqPath === redirectFrom) {
      const target = Object.keys(files)[0];
      res.writeHead(302, { Location: target }).end();
      return;
    }
    const body = files[reqPath];
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "Content-Length": String(body.length),
      "Content-Type": "application/octet-stream",
    });
    res.end(body);
  });
  return {
    server,
    async listen() {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      return addr.port;
    },
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function startMockAuthSocks5(opts: {
  username: string;
  password: string;
  targetPort: number;
}) {
  const sockets = new Set<net.Socket>();
  const seenHosts: string[] = [];
  const server = net.createServer((client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    let stage: "greeting" | "auth" | "request" | "tunnel" = "greeting";
    let buf = Buffer.alloc(0);
    let remote: net.Socket | undefined;

    client.on("error", () => remote?.destroy());
    client.once("close", () => remote?.destroy());

    const onData = (chunk: Buffer) => {
      if (stage === "tunnel") return;
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (stage === "greeting") {
          if (buf.length < 2) return;
          const n = buf[1];
          if (buf.length < 2 + n) return;
          const methods = buf.subarray(2, 2 + n);
          buf = buf.subarray(2 + n);
          if (!methods.includes(0x02)) {
            client.end(Buffer.from([0x05, 0xff]));
            return;
          }
          client.write(Buffer.from([0x05, 0x02]));
          stage = "auth";
          continue;
        }
        if (stage === "auth") {
          if (buf.length < 2) return;
          const uLen = buf[1];
          if (buf.length < 3 + uLen) return;
          const pLen = buf[2 + uLen];
          if (buf.length < 3 + uLen + pLen) return;
          const user = buf.subarray(2, 2 + uLen).toString("utf8");
          const pass = buf
            .subarray(3 + uLen, 3 + uLen + pLen)
            .toString("utf8");
          buf = buf.subarray(3 + uLen + pLen);
          if (user !== opts.username || pass !== opts.password) {
            client.end(Buffer.from([0x01, 0x01]));
            return;
          }
          client.write(Buffer.from([0x01, 0x00]));
          stage = "request";
          continue;
        }
        if (stage === "request") {
          if (buf.length < 5) return;
          const atyp = buf[3];
          if (atyp !== 0x03) {
            client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          const host = buf.subarray(5, 5 + len).toString("ascii");
          const extra = buf.subarray(5 + len + 2);
          buf = Buffer.alloc(0);
          seenHosts.push(host);
          stage = "tunnel";
          client.off("data", onData);
          const sock = net.createConnection({
            host: "127.0.0.1",
            port: opts.targetPort,
          });
          remote = sock;
          sockets.add(sock);
          sock.once("close", () => sockets.delete(sock));
          sock.on("error", () => client.destroy());
          sock.once("close", () => client.destroy());
          sock.once("connect", () => {
            client.write(
              Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]),
            );
            if (extra.length > 0) sock.write(extra);
            client.pipe(sock);
            sock.pipe(client);
          });
          return;
        }
      }
    };
    client.on("data", onData);
  });

  return {
    seenHosts,
    async listen() {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      return addr.port;
    },
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test("isAllowedDownloadUrl、parseProxyUrl 与 parseInstallArgs 校验", () => {
  assert.equal(
    isAllowedDownloadUrl(
      "https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-linux-amd64",
    ),
    true,
  );
  assert.equal(
    isAllowedDownloadUrl(
      "https://release-assets.githubusercontent.com/github-production-release-asset/123",
    ),
    true,
  );
  assert.equal(
    isAllowedDownloadUrl(
      "https://objects.githubusercontent.com/github-production-release-asset/123",
    ),
    true,
  );
  assert.equal(
    isAllowedDownloadUrl("http://github.com/cloudflare/cloudflared"),
    false,
  );
  assert.equal(isAllowedDownloadUrl("https://github.com.example.com/x"), false);
  assert.equal(
    isAllowedDownloadUrl("https://user:pass@github.com/x"),
    false,
  );
  assert.equal(
    isAllowedDownloadUrl("http://127.0.0.1:8080/cloudflared", false),
    false,
  );
  assert.equal(
    isAllowedDownloadUrl("http://127.0.0.1:8080/cloudflared", true),
    true,
  );
  assert.equal(
    isAllowedDownloadUrl("http://localhost:8080/cloudflared", true),
    false,
  );

  const p1 = parseProxyUrl("socks5://127.0.0.1:1080");
  assert.deepEqual(p1, {
    host: "127.0.0.1",
    port: 1080,
    username: undefined,
    password: undefined,
  });
  const p2 = parseProxyUrl("socks5h://u%3A1:p%402@[::1]:9050");
  assert.deepEqual(p2, {
    host: "::1",
    port: 9050,
    username: "u:1",
    password: "p@2",
  });
  assert.throws(() => parseProxyUrl("http://127.0.0.1:8080"), /socks5/);
  assert.throws(() => parseProxyUrl("socks5://127.0.0.1:1080/bad"), /路径/);

  const parsed = parseInstallArgs(
    ["--dir", "/tmp/gw", "--proxy", "socks5://127.0.0.1:1080", "--use-config-proxy"],
    "/tmp/ignored",
  );
  assert.deepEqual(parsed, {
    dir: "/tmp/gw",
    proxy: "socks5://127.0.0.1:1080",
    useConfigProxy: true,
  });
  assert.throws(() => parseInstallArgs(["--unknown"]), /未知参数/);
});

test("installCloudflared 支持直连重定向、macOS .tgz 解压、校验失败清理与 SOCKS5 下载", async (t) => {
  const root = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const binBytes = makeStubScript();
  const binHash = createHash("sha256").update(binBytes).digest("hex");
  const tgzBytes = buildTgz([
    { name: "README.txt", content: Buffer.from("ignore me") },
    { name: "./cloudflared", content: binBytes },
  ]);
  const tgzHash = createHash("sha256").update(tgzBytes).digest("hex");

  const assetSrv = startAssetServer(
    {
      "/cdn/cloudflared-linux-amd64": binBytes,
      "/releases/cloudflared-darwin-arm64.tgz": tgzBytes,
    },
    "/releases/cloudflared-linux-amd64",
  );
  const port = await assetSrv.listen();
  t.after(() => assetSrv.close());

  const assets: Record<string, CloudflaredAsset> = {
    "linux-x64": {
      filename: "cloudflared-linux-amd64",
      sha256: binHash,
      tgz: false,
    },
    "darwin-arm64": {
      filename: "cloudflared-darwin-arm64.tgz",
      sha256: tgzHash,
      tgz: true,
    },
  };

  // 1. 直连 + 302 重定向 + 原始二进制安装
  const dir1 = path.join(root, "dir1");
  const stages1: string[] = [];
  const res1 = await installCloudflared(dir1, {
    platform: "linux",
    arch: "x64",
    assets,
    baseUrl: `http://127.0.0.1:${port}/releases`,
    allowLocalTestUrl: true,
    onProgress: (p) => {
      if (!stages1.includes(p.stage)) stages1.push(p.stage);
    },
  });
  assert.equal(res1.version, CLOUDFLARED_VERSION);
  assert.equal(fs.statSync(res1.path).mode & 0o777, 0o700);
  assert.deepEqual(stages1, ["downloading", "verifying"]);
  assert.deepEqual(fs.readdirSync(dir1), ["cloudflared"]);

  // 2. macOS .tgz 下载与纯 Node 解压（含 ./cloudflared 与额外条目）
  const dir2 = path.join(root, "dir2");
  const stages2: string[] = [];
  const res2 = await installCloudflared(dir2, {
    platform: "darwin",
    arch: "arm64",
    assets,
    baseUrl: `http://127.0.0.1:${port}/releases`,
    allowLocalTestUrl: true,
    onProgress: (p) => {
      if (!stages2.includes(p.stage)) stages2.push(p.stage);
    },
  });
  assert.equal(res2.version, CLOUDFLARED_VERSION);
  assert.equal(fs.statSync(res2.path).mode & 0o777, 0o700);
  assert.deepEqual(stages2, ["downloading", "verifying", "extracting"]);
  assert.deepEqual(fs.readdirSync(dir2), ["cloudflared"]);

  // 3. 拒绝包含符号链接 cloudflared 的恶意 .tgz
  const badTgz = buildTgz([
    { name: "cloudflared", typeflag: 0x32, linkname: "/bin/sh" },
  ]);
  const badTgzHash = createHash("sha256").update(badTgz).digest("hex");
  const badSrv = startAssetServer({ "/releases/bad.tgz": badTgz });
  const badPort = await badSrv.listen();
  t.after(() => badSrv.close());

  const dirBadTar = path.join(root, "dir-bad-tar");
  await assert.rejects(
    installCloudflared(dirBadTar, {
      platform: "darwin",
      arch: "arm64",
      assets: {
        "darwin-arm64": {
          filename: "bad.tgz",
          sha256: badTgzHash,
          tgz: true,
        },
      },
      baseUrl: `http://127.0.0.1:${badPort}/releases`,
      allowLocalTestUrl: true,
    }),
    /Invalid tar entry type/,
  );
  assert.deepEqual(fs.readdirSync(dirBadTar), []);

  // 4. SHA-256 不匹配时中止且不留临时文件
  const dirMismatch = path.join(root, "dir-mismatch");
  await assert.rejects(
    installCloudflared(dirMismatch, {
      platform: "linux",
      arch: "x64",
      assets: {
        "linux-x64": {
          filename: "cloudflared-linux-amd64",
          sha256: "0".repeat(64),
          tgz: false,
        },
      },
      baseUrl: `http://127.0.0.1:${port}/releases`,
      allowLocalTestUrl: true,
    }),
    /checksum/i,
  );
  assert.deepEqual(fs.readdirSync(dirMismatch), []);

  // 5. 经带认证 SOCKS5 代理下载（含 302 重定向与错误密码清理）
  const user = "cf-dl";
  const pass = randomBytes(16).toString("hex");
  const socks5 = startMockAuthSocks5({
    username: user,
    password: pass,
    targetPort: port,
  });
  const socksPort = await socks5.listen();
  t.after(() => socks5.close());

  const dirProxy = path.join(root, "dir-proxy");
  const resProxy = await installCloudflared(dirProxy, {
    platform: "linux",
    arch: "x64",
    assets,
    proxy: { host: "127.0.0.1", port: socksPort, username: user, password: pass },
    baseUrl: `http://127.0.0.1:${port}/releases`,
    allowLocalTestUrl: true,
  });
  assert.equal(resProxy.version, CLOUDFLARED_VERSION);
  assert.equal(socks5.seenHosts.length, 2);

  const dirBadAuth = path.join(root, "dir-bad-auth");
  await assert.rejects(
    installCloudflared(dirBadAuth, {
      platform: "linux",
      arch: "x64",
      assets,
      proxy: {
        host: "127.0.0.1",
        port: socksPort,
        username: user,
        password: "wrong",
      },
      baseUrl: `http://127.0.0.1:${port}/releases`,
      allowLocalTestUrl: true,
    }),
    /SOCKS5/,
  );
  assert.deepEqual(fs.readdirSync(dirBadAuth), []);
});

test("Gateway.startCloudflaredInstall 自动安装并拉起隧道", async (t) => {
  const root = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const binBytes = makeStubScript(`
const metrics = process.argv[process.argv.indexOf("--metrics") + 1];
const port = Number(metrics.split(":")[1]);
import("node:http").then(({ createServer }) => createServer((req, res) => {
  res.writeHead(req.url === "/ready" ? 200 : 404).end();
}).listen(port, "127.0.0.1"));
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => process.exit(0));
}
`);
  const binHash = createHash("sha256").update(binBytes).digest("hex");

  const assetSrv = startAssetServer({
    "/releases/cloudflared-test": binBytes,
  });
  const assetPort = await assetSrv.listen();
  t.after(() => assetSrv.close());

  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = probe.address();
  assert.ok(addr && typeof addr !== "string");
  probe.close();
  await once(probe, "close");

  const token = randomBytes(32).toString("base64url");
  const store = new Store(dataDir);
  const cfg = structuredClone(store.config);
  cfg.server.enabled = true;
  cfg.server.proxyPort = addr.port;
  cfg.server.cloudflared = true;
  store.save(store.validate(cfg), { cloudflaredToken: token });

  const gateway = new Gateway(store, new MockAdapter(), {
    cloudflared: { systemPaths: [], pollIntervalMs: 50 },
    installer: {
      platform: "test",
      arch: "x64",
      assets: {
        "test-x64": {
          filename: "cloudflared-test",
          sha256: binHash,
          tgz: false,
        },
      },
      baseUrl: `http://127.0.0.1:${assetPort}/releases`,
      allowLocalTestUrl: true,
    },
  });
  t.after(() => gateway.stop());

  await gateway.start();
  assert.equal(gateway.cloudflared.status, "missing");

  const before = await gateway.cloudflaredBinaryInfo();
  assert.equal(before.installed, false);
  assert.equal(before.source, "none");
  assert.equal(before.supported, true);
  assert.equal(before.installing, false);

  const started = await gateway.startCloudflaredInstall();
  assert.equal(started.installing, true);

  // 禁止并发重复触发安装
  await assert.rejects(gateway.startCloudflaredInstall(), /正在安装中/);

  let info = await gateway.cloudflaredBinaryInfo();
  for (let i = 0; i < 100 && info.installing; i++) {
    await sleep(30);
    info = await gateway.cloudflaredBinaryInfo();
  }
  assert.equal(info.installing, false);
  assert.equal(info.error, undefined);
  assert.equal(info.installed, true);
  assert.equal(info.source, "data");
  assert.equal(info.version, CLOUDFLARED_VERSION);

  for (
    let i = 0;
    i < 100 && (gateway.cloudflared.status as string) !== "connected";
    i++
  ) {
    await sleep(30);
  }
  assert.equal(gateway.cloudflared.status, "connected");
});
