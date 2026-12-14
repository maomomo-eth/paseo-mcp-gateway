import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { serializeBackup } from "../src/client/backup";
import { clearStaleCloudflaredSecrets } from "../src/client/relay-draft";
import {
  CloudflaredTunnel,
  resolveCloudflaredBinary,
} from "../src/server/cloudflared";
import { Store } from "../src/server/config-store";
import { Gateway } from "../src/server/mcp-server";
import { MockAdapter } from "../src/server/paseo-bridge";
import { Socks5EdgeBridge } from "../src/server/socks5-bridge";
import { cloudflaredSchema } from "../src/shared/types";

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  label = "condition",
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function freePort(): Promise<number> {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = probe.address();
  assert.ok(addr && typeof addr !== "string");
  probe.close();
  await once(probe, "close");
  return addr.port;
}

function startMockSocks5(opts: {
  username?: string;
  password?: string;
  onTarget?: (host: string, port: number) => number;
}) {
  const sockets = new Set<net.Socket>();
  const requests: { host: string; port: number; authUsed: number }[] = [];
  const server = net.createServer((client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    let stage: "greeting" | "auth" | "request" | "tunnel" = "greeting";
    let buf = Buffer.alloc(0);
    let upstream: net.Socket | undefined;
    let authUsed = 0;

    client.on("error", () => upstream?.destroy());
    client.once("close", () => upstream?.destroy());

    const onData = (chunk: Buffer) => {
      if (stage === "tunnel") return;
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (stage === "greeting") {
          if (buf.length < 2) return;
          const nmethods = buf[1];
          if (buf.length < 2 + nmethods) return;
          const methods = buf.subarray(2, 2 + nmethods);
          buf = buf.subarray(2 + nmethods);
          if (opts.username !== undefined) {
            if (!methods.includes(0x02)) {
              client.end(Buffer.from([0x05, 0xff]));
              return;
            }
            authUsed = 0x02;
            client.write(Buffer.from([0x05, 0x02]));
            stage = "auth";
          } else {
            if (!methods.includes(0x00)) {
              client.end(Buffer.from([0x05, 0xff]));
              return;
            }
            authUsed = 0x00;
            client.write(Buffer.from([0x05, 0x00]));
            stage = "request";
          }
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
          if (user !== opts.username || pass !== (opts.password ?? "")) {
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
          let host = "";
          let portOffset = 0;
          if (atyp === 0x03) {
            const len = buf[4];
            if (buf.length < 5 + len + 2) return;
            host = buf.subarray(5, 5 + len).toString("ascii");
            portOffset = 5 + len;
          } else if (atyp === 0x01) {
            if (buf.length < 10) return;
            host = Array.from(buf.subarray(4, 8)).join(".");
            portOffset = 8;
          } else {
            client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const port = buf.readUInt16BE(portOffset);
          const extra = buf.subarray(portOffset + 2);
          buf = Buffer.alloc(0);
          requests.push({ host, port, authUsed });
          const targetPort = opts.onTarget ? opts.onTarget(host, port) : port;
          stage = "tunnel";
          client.off("data", onData);
          const remote = net.createConnection({
            host: "127.0.0.1",
            port: targetPort,
          });
          upstream = remote;
          sockets.add(remote);
          remote.once("close", () => sockets.delete(remote));
          remote.on("error", () => client.destroy());
          remote.once("close", () => client.destroy());
          remote.once("connect", () => {
            const reply = Buffer.from([
              0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0,
            ]);
            client.write(reply);
            if (extra.length > 0) remote.write(extra);
            client.pipe(remote);
            remote.pipe(client);
          });
          return;
        }
      }
    };
    client.on("data", onData);
  });

  return {
    server,
    requests,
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
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function writeStubBinary(filePath: string, body: string, mode = 0o700) {
  fs.writeFileSync(filePath, `#!${process.execPath}\n${body}\n`, {
    encoding: "utf8",
    mode,
  });
  fs.chmodSync(filePath, mode);
}

test("Cloudflared 配置持久化、凭据隔离、清除 Token 与备份脱敏", async (t) => {
  const dir = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new Store(dir);
  const cfToken = randomBytes(32).toString("base64url");
  const cfSocks = randomBytes(24).toString("hex");
  const input = structuredClone(store.config);
  input.server.enabled = false;
  input.server.cloudflared = true;
  Object.assign(input.cloudflared, {
    protocol: "http2",
    edgeIpVersion: "4",
  });
  Object.assign(input.cloudflared.socks, {
    enabled: true,
    host: "127.0.0.1",
    port: 1080,
    username: "cf-proxy",
  });

  store.save(store.validate(input), {
    cloudflaredToken: cfToken,
    cloudflaredSocks: cfSocks,
  });

  const reopened = new Store(dir);
  const gateway = new Gateway(reopened, new MockAdapter());
  const state = gateway.state();
  assert.equal(state.config.cloudflared.hasToken, true);
  assert.equal(state.config.cloudflared.socks.hasPassword, true);

  const stateJson = JSON.stringify(state);
  for (const secret of [cfToken, cfSocks, "clearCloudflaredToken"]) {
    assert.ok(!stateJson.includes(secret));
  }

  const backup = serializeBackup(state.config);
  for (const secret of [
    cfToken,
    cfSocks,
    "relaySecrets",
    "oauthSession",
    "clearCloudflaredToken",
  ]) {
    assert.ok(!backup.includes(secret));
  }

  const restored = store.validate(JSON.parse(backup));
  assert.equal(restored.cloudflared.protocol, "http2");
  assert.equal(restored.cloudflared.edgeIpVersion, "4");
  assert.equal(restored.cloudflared.hasToken, false);
  assert.equal(restored.cloudflared.socks.hasPassword, false);

  // 空提交保留已有凭据
  await gateway.update(reopened.config, {
    cloudflaredToken: "",
    cloudflaredSocks: "",
  });
  assert.equal(reopened.cloudflaredPayload()?.token, cfToken);
  assert.equal(reopened.cloudflaredPayload()?.socks?.password, cfSocks);

  // 非法 Token 格式（例如粘贴整条命令）被拒绝
  await assert.rejects(
    gateway.update(reopened.config, {
      cloudflaredToken: "cloudflared tunnel run --token bad",
    }),
    /Token 格式无效/,
  );

  // 变更 SOCKS5 目标时需要重新输入 SOCKS5 密码
  const movedSocks = structuredClone(reopened.config);
  movedSocks.cloudflared.socks.port = 1081;
  await assert.rejects(gateway.update(movedSocks), /密码/);
  assert.equal(reopened.config.cloudflared.socks.port, 1080);

  // 启用状态下仅清除 Token 而不提供新 Token 时拒绝
  await assert.rejects(
    gateway.update(reopened.config, { clearCloudflaredToken: true }),
    /需要填写 Tunnel Token/,
  );

  // 停用状态下清除 Token
  const disabled = structuredClone(reopened.config);
  disabled.server.cloudflared = false;
  await gateway.update(disabled, { clearCloudflaredToken: true });
  assert.equal(reopened.config.cloudflared.hasToken, false);
  assert.equal(reopened.cloudflaredPayload(), undefined);

  const rawDisk = JSON.parse(
    fs.readFileSync(path.join(dir, "config.json"), "utf8"),
  );
  assert.equal(fs.statSync(path.join(dir, "config.json")).mode & 0o777, 0o600);
  assert.equal(rawDisk.relaySecrets?.clearCloudflaredToken, undefined);

  // 清除后重新启用必须提供新 Token
  const reenable = structuredClone(reopened.config);
  reenable.server.cloudflared = true;
  await assert.rejects(gateway.update(reenable), /需要填写 Tunnel Token/);

  // 若 config.json 中人为删除 Token，启动不崩溃，Gateway.start() 将状态标记为 invalid
  const port = await freePort();
  rawDisk.server.enabled = true;
  rawDisk.server.cloudflared = true;
  rawDisk.server.proxyPort = port;
  delete rawDisk.relaySecrets.cloudflaredToken;
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(rawDisk), {
    mode: 0o600,
  });
  const recoveredStore = new Store(dir);
  assert.equal(recoveredStore.config.cloudflared.hasToken, false);
  const recoveredGateway = new Gateway(recoveredStore, new MockAdapter());
  t.after(() => recoveredGateway.stop());
  await recoveredGateway.start();
  assert.equal(recoveredGateway.cloudflared.status, "invalid");

  // 客户端草稿隔离测试
  const baseCf = cloudflaredSchema.parse({});
  const drafts = { cloudflaredSocks: randomBytes(16).toString("hex") };
  assert.deepEqual(
    clearStaleCloudflaredSecrets(baseCf, { ...baseCf, protocol: "http2" }, drafts),
    { clearSocks: false },
  );
  assert.ok(drafts.cloudflaredSocks);
  assert.deepEqual(
    clearStaleCloudflaredSecrets(
      baseCf,
      { ...baseCf, socks: { ...baseCf.socks, host: "127.0.0.2" } },
      drafts,
    ),
    { clearSocks: true },
  );
  assert.equal(drafts.cloudflaredSocks, undefined);
});

test("Socks5EdgeBridge 支持认证、分片与合并响应及清理", async (t) => {
  // 1. 测试带认证的 SOCKS5 与双向转发
  const echoSockets = new Set<net.Socket>();
  const echoServer = net.createServer((s) => {
    echoSockets.add(s);
    s.once("close", () => echoSockets.delete(s));
    s.pipe(s);
  });
  echoServer.listen(0, "127.0.0.1");
  await once(echoServer, "listening");
  const echoAddr = echoServer.address();
  assert.ok(echoAddr && typeof echoAddr !== "string");

  const user = "u-" + randomBytes(4).toString("hex");
  const pass = randomBytes(16).toString("hex");
  const socks5 = startMockSocks5({
    username: user,
    password: pass,
    onTarget: () => echoAddr.port,
  });
  const socksPort = await socks5.listen();

  t.after(async () => {
    for (const s of echoSockets) s.destroy();
    await new Promise<void>((r) => echoServer.close(() => r()));
    await socks5.close();
  });

  const bridge = await Socks5EdgeBridge.start(
    { host: "127.0.0.1", port: socksPort, username: user, password: pass },
    [{ host: "edge-1.example.test", port: 7844 }],
  );
  t.after(() => bridge.close());

  const [host, portStr] = bridge.addrs[0].split(":");
  const client = net.createConnection({ host, port: Number(portStr) });
  await once(client, "connect");
  client.write("PING-EDGE-PAYLOAD");
  const echoed = await new Promise<string>((resolve, reject) => {
    client.once("data", (d) => resolve(d.toString("utf8")));
    client.once("error", reject);
  });
  assert.equal(echoed, "PING-EDGE-PAYLOAD");
  assert.deepEqual(socks5.requests, [
    { host: "edge-1.example.test", port: 7844, authUsed: 0x02 },
  ]);
  client.destroy();

  // 2. 错误密码应断开连接
  const badBridge = await Socks5EdgeBridge.start(
    { host: "127.0.0.1", port: socksPort, username: user, password: "wrong" },
    [{ host: "edge-1.example.test", port: 7844 }],
  );
  t.after(() => badBridge.close());
  const [bh, bp] = badBridge.addrs[0].split(":");
  const badClient = net.createConnection({ host: bh, port: Number(bp) });
  badClient.on("error", () => {});
  await once(badClient, "close");

  // 3. 测试无认证与服务端将 SOCKS5 回复和首包合并写入同一 TCP 块
  const coalescedSockets = new Set<net.Socket>();
  const coalescedSocks = net.createServer((s) => {
    coalescedSockets.add(s);
    s.once("close", () => coalescedSockets.delete(s));
    let step = 0;
    s.on("data", (chunk) => {
      if (step === 0) {
        step = 1;
        s.write(Buffer.from([0x05, 0x00]));
      } else if (step === 1) {
        step = 2;
        assert.equal(chunk[3], 0x03);
        const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
        s.write(Buffer.concat([reply, Buffer.from("SERVER-FIRST-CHUNK")]));
      } else {
        s.write(chunk);
      }
    });
  });
  coalescedSocks.listen(0, "127.0.0.1");
  await once(coalescedSocks, "listening");
  const cAddr = coalescedSocks.address();
  assert.ok(cAddr && typeof cAddr !== "string");
  t.after(async () => {
    for (const s of coalescedSockets) s.destroy();
    await new Promise<void>((r) => coalescedSocks.close(() => r()));
  });

  const cBridge = await Socks5EdgeBridge.start(
    { host: "127.0.0.1", port: cAddr.port },
    [{ host: "edge-2.example.test", port: 7844 }],
  );
  const [ch, cp] = cBridge.addrs[0].split(":");
  const cClient = net.createConnection({ host: ch, port: Number(cp) });
  cClient.on("error", () => {});
  const received = await new Promise<string>((resolve, reject) => {
    cClient.once("data", (d) => resolve(d.toString("utf8")));
    cClient.once("error", reject);
  });
  assert.equal(received, "SERVER-FIRST-CHUNK");
  const closed = once(cClient, "close");
  await cBridge.close();
  await closed;
  assert.equal(cClient.destroyed || cClient.closed, true);
});

test("resolveCloudflaredBinary 优先级与权限检查", (t) => {
  const root = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const sysDir = path.join(root, "sysbin");
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  fs.mkdirSync(sysDir, { mode: 0o755 });
  fs.chmodSync(sysDir, 0o755);

  const sysBin = path.join(sysDir, "cloudflared");
  const localBin = path.join(dataDir, "cloudflared");

  // 不存在 -> missing
  assert.deepEqual(resolveCloudflaredBinary(dataDir, [sysBin]), {
    ok: false,
    reason: "missing",
  });

  // 系统路径文件权限过宽（0o777）-> failed
  writeStubBinary(sysBin, "process.exit(0);", 0o777);
  assert.deepEqual(resolveCloudflaredBinary(dataDir, [sysBin]), {
    ok: false,
    reason: "failed",
  });

  // 安全系统路径（包含指向安全目标的符号链接）-> ok
  const realTarget = path.join(sysDir, "cloudflared-real");
  writeStubBinary(realTarget, "process.exit(0);", 0o755);
  fs.unlinkSync(sysBin);
  fs.symlinkSync(realTarget, sysBin);
  assert.deepEqual(resolveCloudflaredBinary(dataDir, [sysBin]), {
    ok: true,
    path: fs.realpathSync(realTarget),
    source: "system",
  });

  // 数据目录内存在权限不安全的副本（0o755）-> failed（不得回退到系统二进制）
  writeStubBinary(localBin, "process.exit(0);", 0o755);
  assert.deepEqual(resolveCloudflaredBinary(dataDir, [sysBin]), {
    ok: false,
    reason: "failed",
  });

  // 数据目录内存在符号链接 -> failed
  fs.unlinkSync(localBin);
  fs.symlinkSync(realTarget, localBin);
  assert.deepEqual(resolveCloudflaredBinary(dataDir, [sysBin]), {
    ok: false,
    reason: "failed",
  });

  // 数据目录内 0o700 副本优先于系统路径
  fs.unlinkSync(localBin);
  writeStubBinary(localBin, "process.exit(0);", 0o700);
  assert.deepEqual(resolveCloudflaredBinary(dataDir, [sysBin]), {
    ok: true,
    path: localBin,
    source: "data",
  });
});

test("CloudflaredTunnel 进程管理、SOCKS5 边缘穿透与 Gateway 集成", async (t) => {
  const root = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);

  const runsFile = path.join(root, "runs.jsonl");
  const modeFile = path.join(root, "mode.json");
  const stubBin = path.join(dataDir, "cloudflared");

  writeStubBinary(
    stubBin,
    `
import fs from "node:fs";
import http from "node:http";
import net from "node:net";

const argv = process.argv.slice(2);
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, "utf8"));
fs.appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify({
  argv,
  envKeys: Object.keys(process.env),
  token: process.env.TUNNEL_TOKEN,
}) + "\\n");

const runCount = fs.readFileSync(${JSON.stringify(runsFile)}, "utf8").trim().split("\\n").length;

if (mode.behavior === "invalid") {
  console.error("Provided Tunnel token is not valid");
  process.exit(1);
}

if (mode.behavior === "crash-then-ok" && runCount === 1) {
  console.error("connection lost");
  process.exit(1);
}

let metricsPort = 0;
const edges = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--metrics") metricsPort = Number(argv[++i].split(":")[1]);
  if (argv[i] === "--edge") edges.push(argv[++i]);
}

let readyStatus = mode.initialReady ?? 503;
const srv = http.createServer((req, res) => {
  if (req.url === "/ready") {
    const cur = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, "utf8"));
    const code = cur.readyOverride ?? readyStatus;
    res.writeHead(code).end(code === 200 ? "ok" : "not ready");
    return;
  }
  res.writeHead(404).end();
});
srv.listen(metricsPort, "127.0.0.1");

if (mode.behavior === "echo-edge" && edges.length > 0) {
  const [eh, ep] = edges[0].split(":");
  const sock = net.createConnection({ host: eh, port: Number(ep) });
  sock.once("connect", () => sock.write("CF-STUB-EDGE-CHECK"));
  sock.once("data", (d) => {
    if (d.toString("utf8") === "CF-STUB-EDGE-CHECK") {
      readyStatus = 200;
    }
    sock.destroy();
  });
} else if (mode.logConnected) {
  console.log("Registered tunnel connection");
}

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    srv.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 200).unref();
  });
}
`,
    0o700,
  );

  // 临时设置环境代理变量，确保不会被传给子进程
  const prevAllProxy = process.env.ALL_PROXY;
  process.env.ALL_PROXY = "http://127.0.0.1:9";
  t.after(() => {
    if (prevAllProxy === undefined) delete process.env.ALL_PROXY;
    else process.env.ALL_PROXY = prevAllProxy;
  });

  const token = randomBytes(32).toString("base64url");

  // 1. 直连模式：参数校验、最小 env 与 /ready 200 <-> 503 状态转换
  fs.writeFileSync(modeFile, JSON.stringify({ behavior: "ready", initialReady: 503 }));
  const tunnel = new CloudflaredTunnel(dataDir, {
    systemPaths: [],
    pollIntervalMs: 30,
    baseRetryMs: 50,
    maxRetryMs: 200,
    connectGraceMs: 1000,
  });
  t.after(() => tunnel.stop());

  await tunnel.sync({
    token,
    protocol: "quic",
    edgeIpVersion: "4",
  });
  assert.equal(tunnel.status, "connecting");
  await waitFor(() => fs.existsSync(runsFile), 3000, "stub invocation");
  const run1 = JSON.parse(fs.readFileSync(runsFile, "utf8").trim());
  assert.ok(!run1.argv.includes(token));
  assert.ok(run1.argv.includes("--no-autoupdate"));
  assert.ok(run1.argv.includes("--protocol"));
  assert.equal(run1.argv[run1.argv.indexOf("--protocol") + 1], "quic");
  assert.equal(run1.argv[run1.argv.indexOf("--edge-ip-version") + 1], "4");
  assert.equal(run1.argv.at(-1), "run");
  assert.equal(run1.token, token);
  assert.ok(!run1.envKeys.includes("HOME"));
  assert.ok(!run1.envKeys.includes("ALL_PROXY"));

  fs.writeFileSync(
    modeFile,
    JSON.stringify({ behavior: "ready", readyOverride: 200 }),
  );
  await waitFor(() => tunnel.status === "connected", 3000, "connected");

  fs.writeFileSync(
    modeFile,
    JSON.stringify({ behavior: "ready", readyOverride: 503 }),
  );
  await waitFor(() => tunnel.status === "retrying", 3000, "retrying on 503");

  // 2. SOCKS5 模式：强制 http2 + 双 --edge，且 stub 经 Socks5EdgeBridge -> 认证 SOCKS5 -> echo
  const echoSockets = new Set<net.Socket>();
  const echoServer = net.createServer((s) => {
    echoSockets.add(s);
    s.once("close", () => echoSockets.delete(s));
    s.pipe(s);
  });
  echoServer.listen(0, "127.0.0.1");
  await once(echoServer, "listening");
  const echoAddr = echoServer.address();
  assert.ok(echoAddr && typeof echoAddr !== "string");

  const socksUser = "cf";
  const socksPass = randomBytes(16).toString("hex");
  const socks5 = startMockSocks5({
    username: socksUser,
    password: socksPass,
    onTarget: () => echoAddr.port,
  });
  const socksPort = await socks5.listen();
  t.after(async () => {
    for (const s of echoSockets) s.destroy();
    await new Promise<void>((r) => echoServer.close(() => r()));
    await socks5.close();
  });

  fs.rmSync(runsFile, { force: true });
  fs.writeFileSync(
    modeFile,
    JSON.stringify({ behavior: "echo-edge", initialReady: 503 }),
  );
  const edgeTunnel = new CloudflaredTunnel(dataDir, {
    systemPaths: [],
    edgeTargets: [
      { host: "edge1.example.test", port: 7844 },
      { host: "edge2.example.test", port: 7844 },
    ],
    pollIntervalMs: 30,
    baseRetryMs: 50,
    maxRetryMs: 200,
    connectGraceMs: 1000,
  });
  t.after(() => edgeTunnel.stop());
  await tunnel.stop();

  await edgeTunnel.sync({
    token,
    protocol: "quic",
    edgeIpVersion: "4",
    socks: {
      host: "127.0.0.1",
      port: socksPort,
      username: socksUser,
      password: socksPass,
    },
  });
  await waitFor(
    () => edgeTunnel.status === "connected",
    3000,
    "socks5 edge connected",
  );
  const edgeRun = JSON.parse(fs.readFileSync(runsFile, "utf8").trim());
  assert.equal(edgeRun.argv[edgeRun.argv.indexOf("--protocol") + 1], "http2");
  assert.ok(!edgeRun.argv.includes("--edge-ip-version"));
  const edgeFlags = edgeRun.argv.filter((a: string) => a === "--edge");
  assert.equal(edgeFlags.length, 2);
  assert.equal(socks5.requests[0]?.host, "edge1.example.test");
  assert.equal(socks5.requests[0]?.port, 7844);
  await edgeTunnel.stop();

  // 3. 无效 Token 输出后变为 invalid，且不循环重启
  fs.rmSync(runsFile, { force: true });
  fs.writeFileSync(modeFile, JSON.stringify({ behavior: "invalid" }));
  await tunnel.sync({ token, protocol: "auto", edgeIpVersion: "auto" });
  await waitFor(() => tunnel.status === "invalid", 3000, "invalid status");
  await sleep(150);
  assert.equal(
    fs.readFileSync(runsFile, "utf8").trim().split("\n").length,
    1,
  );

  // 4. 异常退出后自动退避重连并恢复为 connected
  fs.rmSync(runsFile, { force: true });
  fs.writeFileSync(
    modeFile,
    JSON.stringify({ behavior: "crash-then-ok", initialReady: 200 }),
  );
  await tunnel.sync({ token, protocol: "auto", edgeIpVersion: "auto" });
  await waitFor(
    () => tunnel.status === "connected",
    3000,
    "recover after crash",
  );
  assert.equal(
    fs.readFileSync(runsFile, "utf8").trim().split("\n").length,
    2,
  );
  await tunnel.stop();
  assert.equal(tunnel.status, "off");

  // 5. Gateway 集成：仅启用 cloudflared（无 publicOrigin）返回 503，启停同步
  fs.rmSync(runsFile, { force: true });
  fs.writeFileSync(
    modeFile,
    JSON.stringify({ behavior: "ready", logConnected: true }),
  );
  const gwPort = await freePort();
  const store = new Store(dataDir);
  const cfg = structuredClone(store.config);
  cfg.server.enabled = true;
  cfg.server.publicOrigin = "";
  cfg.server.proxyPort = gwPort;
  cfg.server.cloudflared = true;
  store.save(store.validate(cfg), { cloudflaredToken: token });

  const gateway = new Gateway(store, new MockAdapter());
  t.after(() => gateway.stop());
  await gateway.start();

  assert.equal(gateway.state().running, false);
  const res = await fetch(`http://127.0.0.1:${gwPort}/mcp`);
  assert.equal(res.status, 503);
  await waitFor(
    () => gateway.cloudflared.status === "connected",
    3000,
    "gateway cloudflared connected",
  );

  // 关闭 cloudflared 开关后停止进程
  const offCfg = structuredClone(store.config);
  offCfg.server.cloudflared = false;
  await gateway.update(offCfg);
  assert.equal(gateway.cloudflared.status, "off");

  // 重新打开后再停用整个网关
  const onCfg = structuredClone(store.config);
  onCfg.server.cloudflared = true;
  await gateway.update(onCfg);
  await waitFor(
    () => gateway.cloudflared.status === "connected",
    3000,
    "gateway cloudflared re-enabled",
  );

  const disableServer = structuredClone(store.config);
  disableServer.server.enabled = false;
  await gateway.update(disableServer);
  assert.equal(gateway.cloudflared.status, "off");

  await gateway.stop();
  assert.equal(gateway.cloudflared.status, "off");
});
