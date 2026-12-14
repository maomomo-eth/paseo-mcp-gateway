import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Store } from "../src/server/config-store";
import { Gateway } from "../src/server/mcp-server";
import { MockAdapter } from "../src/server/paseo-bridge";
import type { DockerRunOutcome, DockerRunRequest, DockerRunner } from "../src/server/checks";
import { host, oauthClient, origin, resource } from "./oauth";

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = probe.address();
  assert.ok(addr && typeof addr !== "string");
  probe.close();
  await once(probe, "close");
  return addr.port;
}

function initGitRepo(root: string, homeDir: string, files: Record<string, string>) {
  fs.mkdirSync(root, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: homeDir, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Example");
  git("config", "user.email", "test@example.com");
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  git("add", ".");
  git("commit", "-qm", "initial");
  return git;
}

function parseRpc(body: string): any {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  return dataLines.length ? JSON.parse(dataLines[dataLines.length - 1]) : undefined;
}

function mcpHttp(
  port: number,
  payload: object,
  token?: string,
  extraHeaders: Record<string, string> = {},
) {
  return new Promise<{
    status: number;
    body: string;
    headers: Record<string, string | string[] | undefined>;
  }>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        agent: false,
        headers: {
          Host: host,
          "X-Forwarded-Proto": "https",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...extraHeaders,
        },
      },
      (res) => {
        let body = "";
        res
          .setEncoding("utf8")
          .on("data", (c) => (body += c))
          .on("end", () =>
            resolve({
              status: res.statusCode!,
              body,
              headers: res.headers,
            }),
          );
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

async function callTool(
  port: number,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id: string | number = 1,
): Promise<{ status: number; isError: boolean; data: any; raw: any; headers: Record<string, string | string[] | undefined> }> {
  const res = await mcpHttp(
    port,
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    },
    token,
  );
  if (res.status !== 200) {
    return { status: res.status, isError: true, data: res.body, raw: undefined, headers: res.headers };
  }
  const rpc = parseRpc(res.body);
  const text: string = rpc?.result?.content?.[0]?.text ?? "";
  const isError = !!rpc?.result?.isError || !!rpc?.error;
  let data: any = text;
  if (!isError && text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: res.status, isError, data, raw: rpc, headers: res.headers };
}

class ControlledAdapter extends MockAdapter {
  gate: Promise<void> = Promise.resolve();
  arrivals = 0;
  private onArrive?: () => void;

  pause(): { waitArrivals: (n: number) => Promise<void>; release: () => void } {
    let release!: () => void;
    this.arrivals = 0;
    this.gate = new Promise<void>((r) => {
      release = r;
    });
    const waitArrivals = (n: number) =>
      new Promise<void>((resolve) => {
        if (this.arrivals >= n) return resolve();
        const prev = this.onArrive;
        this.onArrive = () => {
          prev?.();
          if (this.arrivals >= n) resolve();
        };
      });
    return { waitArrivals, release };
  }

  override async list() {
    this.arrivals += 1;
    this.onArrive?.();
    await this.gate;
    return super.list();
  }
}

class ControlledDockerRunner implements DockerRunner {
  nextGate: Promise<void> = Promise.resolve();
  nextOutcome: Partial<DockerRunOutcome> = { exitCode: 0, stdout: "ok", stderr: "" };
  runCount = 0;

  holdNext(): () => void {
    let release!: () => void;
    this.nextGate = new Promise<void>((r) => {
      release = r;
    });
    return release;
  }

  async verifyLocalImage() {
    return { imageId: "sha256:" + "a".repeat(64) };
  }

  async runCheck(req: DockerRunRequest): Promise<DockerRunOutcome> {
    this.runCount += 1;
    await this.nextGate;
    if (req.signal.aborted) {
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: true,
        truncated: false,
      };
    }
    return {
      exitCode: this.nextOutcome.exitCode ?? 0,
      stdout: this.nextOutcome.stdout ?? "ok",
      stderr: this.nextOutcome.stderr ?? "",
      timedOut: this.nextOutcome.timedOut ?? false,
      cancelled: this.nextOutcome.cancelled ?? false,
      truncated: false,
    };
  }
}

async function setupEnv(
  t: TestContext,
  opts?: { leaseMs?: number; adapter?: ControlledAdapter; runner?: ControlledDockerRunner },
) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "web2c-")));
  const dataDir = path.join(tmp, "data");
  const projA = path.join(tmp, "proj-a");
  const projB = path.join(tmp, "proj-b");
  const gitA = initGitRepo(projA, tmp, {
    "package.json": JSON.stringify({ name: "proj-a", scripts: { test: "echo ok", typecheck: "echo ok" } }),
    "shared.txt": "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n",
    "only-a.txt": "alpha-v1\n",
  });
  const gitB = initGitRepo(projB, tmp, {
    "package.json": JSON.stringify({ name: "proj-b", scripts: { test: "echo ok" } }),
    "service.txt": "beta-v1\n",
  });

  const store = new Store(dataDir);
  const adapter = opts?.adapter ?? new ControlledAdapter();
  const runner = opts?.runner ?? new ControlledDockerRunner();
  const port = await freePort();
  let gateway = new Gateway(store, adapter, {
    leaseMs: opts?.leaseMs ?? 60_000,
    checks: { runner },
  });
  t.after(async () => {
    await gateway.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await gateway.start();
  const fullPerms = {
    fsRead: true,
    fsWrite: true,
    fsDelete: true,
    gitRead: true,
    gitWrite: true,
    gitPush: false,
    allowWorktreeAccess: true,
    runChecks: true,
    allowAgentOrchestration: false,
  };
  await gateway.update({
    ...store.config,
    worktreeRoot: path.join(tmp, "managed"),
    server: { ...store.config.server, enabled: true, proxyPort: port, publicOrigin: origin },
    projects: [
      { id: "proj-a", name: "Project A", rootPath: projA, checkImage: "node:20-alpine", checkMemoryMiB: 512, permissions: fullPerms, denyGlobs: [] },
      { id: "proj-b", name: "Project B", rootPath: projB, checkImage: "node:20-alpine", checkMemoryMiB: 512, permissions: fullPerms, denyGlobs: [] },
    ],
  });
  const oauth = oauthClient(port, gateway);
  const tokens = await oauth.authorize();
  return {
    tmp,
    dataDir,
    projA,
    projB,
    gitA,
    gitB,
    store,
    adapter,
    runner,
    port,
    gateway,
    oauth,
    tokens,
    restartGateway: async () => {
      await gateway.stop();
      gateway = new Gateway(new Store(dataDir), adapter, {
        leaseMs: opts?.leaseMs ?? 60_000,
        checks: { runner },
      });
      await gateway.start();
      return gateway;
    },
  };
}

test("跨工具快照：三次 MCP 调用完成十文件读改验，独立核对任务板", async (t) => {
  const { port, tokens, projA, runner, gateway } = await setupEnv(t);
  const projectId = "proj-a";
  const paths = Array.from({ length: 10 }, (_, i) => `file-${i}.txt`);
  for (const file of paths) fs.writeFileSync(path.join(projA, file), "原文\n", "utf8");
  let calls = 0;
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await callTool(port, tokens.access_token, name, args, ++calls);
    assert.equal(res.isError, false, String(res.data));
    return res.data;
  };
  const { workspaceId } = await call("git_worktree_list", { projectId }).then(
    result => result.worktrees.find((w: { main: boolean }) => w.main),
  );
  const { taskId } = await call("task_create", { projectId, workspaceId, goal: "验证统一替换" });
  const scope = { projectId, taskId };
  const start = calls;
  const [pack] = await call("context_pack", {
    targets: [{ ...scope, createSnapshot: true, files: paths.map(path => ({ path })) }],
  });
  assert.ok(pack.snapshotId);
  const common = { ...scope, checks: ["test"], background: true, operationId: "ten-file-edit" };
  const edit = { oldText: "原文", newText: "新文" };
  const compact = { ...common, paths, snapshotId: pack.snapshotId, ...edit };
  const legacy = {
    ...common, operations: pack.files.map((f: { path: string; sha256: string }) => ({
      action: "edit", path: f.path, expectedHash: f.sha256, edits: [edit],
    })),
  };
  const bytes = (args: unknown) => Buffer.byteLength(JSON.stringify(args), "utf8");
  assert.equal(legacy.operations.length, 10);
  for (const op of legacy.operations) assert.match(op.expectedHash, /^[a-f0-9]{64}$/);
  t.diagnostic(`UTF-8 参数字节数：${bytes(legacy)} -> ${bytes(compact)}`);
  assert.ok(bytes(compact) <= bytes(legacy) * 0.4);
  const release = runner.holdNext();
  const started = await call("apply_and_verify", compact);
  assert.equal(started.status, "running");
  release();
  const batch = await call("check_status", {
    ...scope, checkIds: [started.checkId], waitMs: 5000, includeContent: true,
  });
  assert.equal(calls - start, 3);
  assert.equal(batch.items[0].status, "passed");
  assert.equal(batch.items[0].currentFiles.length, 10);
  for (const file of batch.items[0].currentFiles) {
    assert.equal(file.matchesVerified, true);
    assert.equal(file.content, "新文\n");
  }
  const { tasks } = await call("task_board", { projectId });
  const task = tasks.find((item: { taskId: string }) => item.taskId === taskId);
  assert.equal(task.agentCalls, 0);
  assert.equal(task.stats.writes, 1);
  assert.equal(task.lastCheckId, started.checkId);
  assert.equal(task.lastCheck, "passed");
  assert.equal(task.changedFiles.length, 10);
  const before = task.stats.calls;
  const older = { checkId: "chk_old_00000", status: "failed" };
  const latest = { checkId: "chk_new_00000", status: "running" };
  gateway.tasks.record(taskId, "project_run_check", scope, true, latest);
  gateway.tasks.record(taskId, "check_status", scope, true, {
    items: [{ ...latest, status: "passed" }, older],
  });
  const updated = gateway.tasks.board().find(item => item.taskId === taskId)!;
  assert.equal(updated.lastCheckId, latest.checkId);
  assert.equal(updated.lastCheck, "passed");
  assert.equal(updated.stats.calls, before + 2);
  assert.equal(updated.stats.writes, 1);
});

test("1 & 2. 同号请求并发隔离与歧义取消拒绝", async (t) => {
  const { adapter, port, tokens, gateway } = await setupEnv(t);
  const { waitArrivals, release } = adapter.pause();

  const req1 = callTool(port, tokens.access_token, "paseo_list_providers", {}, 42);
  const req2 = callTool(port, tokens.access_token, "paseo_list_providers", {}, 42);
  await waitArrivals(2);

  // 发送跨请求取消 notifications/cancelled（目标 id=42 有 2 个在途请求，属歧义取消，不得误杀）
  const cancelRes = await mcpHttp(
    port,
    {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 42, reason: "ambiguous-cancel-test" },
    },
    tokens.access_token,
  );
  assert.ok(cancelRes.status >= 200 && cancelRes.status < 300);

  release();
  const [r1, r2] = await Promise.all([req1, req2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.isError, false);
  assert.equal(r2.isError, false);
  assert.ok(gateway.metrics.snapshot().concurrencyRejections >= 1);
});

test("3, 4 & 5. 双项目三聊天模拟开发、双工作树同时写入与同工作树竞争", async (t) => {
  const { port, tokens, gateway } = await setupEnv(t);

  // 在 proj-a 创建两个独立工作树
  const wt1 = (await callTool(port, tokens.access_token, "git_worktree_create", {
    projectId: "proj-a",
    branchName: "feat/chat1",
    fromRef: "main",
  })).data;
  const wt2 = (await callTool(port, tokens.access_token, "git_worktree_create", {
    projectId: "proj-a",
    branchName: "feat/chat2",
    fromRef: "main",
  })).data;

  // 三个聊天各自创建持久任务：Chat1->proj-a/wt1, Chat2->proj-a/wt2, Chat3->proj-b/main
  const t1 = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    workspaceId: wt1.workspaceId,
    goal: "Chat1 开发",
  })).data;
  const t2 = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    workspaceId: wt2.workspaceId,
    goal: "Chat2 开发",
  })).data;
  const t3 = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-b",
    goal: "Chat3 跨项目开发",
  })).data;

  // 三个聊天并发写入（双工作树同名文件 + 跨项目写入互不阻塞）
  const [w1, w2, w3] = await Promise.all([
    callTool(port, tokens.access_token, "fs_write_file", {
      projectId: "proj-a",
      taskId: t1.taskId,
      path: "shared.txt",
      content: "from-chat-1\n",
    }, 1),
    callTool(port, tokens.access_token, "fs_write_file", {
      projectId: "proj-a",
      taskId: t2.taskId,
      path: "shared.txt",
      content: "from-chat-2\n",
    }, 1),
    callTool(port, tokens.access_token, "fs_write_file", {
      projectId: "proj-b",
      taskId: t3.taskId,
      path: "service.txt",
      content: "from-chat-3\n",
    }, 1),
  ]);
  assert.equal(w1.isError, false);
  assert.equal(w2.isError, false);
  assert.equal(w3.isError, false);

  // 验证工作树隔离内容
  const read1 = (await callTool(port, tokens.access_token, "fs_read_file", {
    projectId: "proj-a",
    taskId: t1.taskId,
    path: "shared.txt",
  })).data;
  const read2 = (await callTool(port, tokens.access_token, "fs_read_file", {
    projectId: "proj-a",
    taskId: t2.taskId,
    path: "shared.txt",
  })).data;
  assert.equal(read1.content, "from-chat-1\n");
  assert.equal(read2.content, "from-chat-2\n");

  // 同工作树竞争：在 wt1 创建另一个任务 t1b，尝试写入应被写租约拒绝
  const t1b = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    workspaceId: wt1.workspaceId,
    goal: "同工作树竞争者",
  })).data;
  const conflictWrite = await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a",
    taskId: t1b.taskId,
    path: "other.txt",
    content: "blocked",
  });
  assert.equal(conflictWrite.isError, true);
  assert.match(String(conflictWrite.data), /写租约/);
  const m = gateway.metrics.snapshot();
  assert.ok(m.concurrencyRejections >= 1);
  assert.ok(m.writeConflicts >= 1);
});

test("6. 写租约过期、任务关闭释放及后台事务未结束时禁止抢占", async (t) => {
  const runner = new ControlledDockerRunner();
  const { port, tokens } = await setupEnv(t, { leaseMs: 120, runner });

  const tA = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    goal: "租约持有者 A",
  })).data;
  const tB = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    goal: "租约竞争者 B",
  })).data;

  // 启动后台 apply_and_verify 并阻塞容器执行超过 leaseMs (120ms)
  const releaseCheck = runner.holdNext();
  const bg = await callTool(port, tokens.access_token, "apply_and_verify", {
    projectId: "proj-a",
    taskId: tA.taskId,
    operations: [{ action: "write", path: "only-a.txt", content: "alpha-v2\n" }],
    checks: ["test"],
    background: true,
    operationId: "lease-hold-op-1",
  });
  assert.equal(bg.isError, false);

  // 等待超过 leaseMs，此时 leaseUntil 已过期，但后台事务尚未结束，仍不得放行 tB
  await new Promise((r) => setTimeout(r, 180));
  const blockedDuringBg = await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a",
    taskId: tB.taskId,
    path: "only-a.txt",
    content: "steal-attempt",
  });
  assert.equal(blockedDuringBg.isError, true);
  assert.match(String(blockedDuringBg.data), /正在写入|后台验证事务|写租约/);

  // 后台事务未结束时，禁止关闭持有事务的任务
  const closeDuringBg = await callTool(port, tokens.access_token, "task_close", {
    projectId: "proj-a",
    taskId: tA.taskId,
    summary: "提前关闭应被拒",
  });
  assert.equal(closeDuringBg.isError, true);
  assert.match(String(closeDuringBg.data), /后台验证事务/);

  // 结束后台事务
  releaseCheck();
  for (let i = 0; i < 20; i++) {
    const st = (await callTool(port, tokens.access_token, "check_status", {
      projectId: "proj-a",
      taskId: tA.taskId,
      operationId: "lease-hold-op-1",
    })).data;
    if (st.status === "passed") break;
    await new Promise((r) => setTimeout(r, 20));
  }

  // 任务关闭立即释放租约，tB 可立即写入
  await callTool(port, tokens.access_token, "task_close", {
    projectId: "proj-a",
    taskId: tA.taskId,
    summary: "完成关闭",
  });
  const afterClose = await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a",
    taskId: tB.taskId,
    path: "only-a.txt",
    content: "alpha-v3\n",
  });
  assert.equal(afterClose.isError, false);

  // 等待租约 TTL 自然过期后，匿名写入或新任务可写入
  await new Promise((r) => setTimeout(r, 160));
  const afterExpire = await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a",
    path: "only-a.txt",
    content: "alpha-v4\n",
  });
  assert.equal(afterExpire.isError, false);
});

test("7 & 8. OAuth 刷新不中断在途请求/4类401诊断头与精确计数/断线续查", async (t) => {
  const runner = new ControlledDockerRunner();
  const { adapter, port, oauth, tokens, gateway, store } = await setupEnv(t, { runner });

  // 1) 缺少令牌 -> 401 token_missing
  const missingRes = await mcpHttp(port, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.equal(missingRes.status, 401);
  assert.equal(missingRes.headers["x-gateway-auth-reason"], "token_missing");

  // 2) 未知令牌 -> 401 session_mismatch
  const mismatchRes = await callTool(port, "unknown-token-value", "task_board", {});
  assert.equal(mismatchRes.status, 401);
  assert.equal(mismatchRes.headers["x-gateway-auth-reason"], "session_mismatch");

  // 刷新前先创建快照，验证刷新后主体未变快照仍可命中
  const preRefreshPack = (await callTool(port, tokens.access_token, "context_pack", {
    targets: [{ projectId: "proj-a", createSnapshot: true, files: [{ path: "only-a.txt" }] }],
  })).data[0];
  assert.ok(preRefreshPack.snapshotId?.startsWith("snp_"));

  // 启动后台检查保存 operationId
  const releaseCheck = runner.holdNext();
  const started = await callTool(port, tokens.access_token, "project_run_check", {
    projectId: "proj-a",
    check: "test",
    background: true,
    operationId: "reconnect-op-1",
  });
  assert.equal(started.isError, false);
  const checkId = started.data.checkId;

  // 启动两路同号并发在途请求，在其运行期间执行正常 OAuth 刷新，不得中断已鉴权的在途请求
  const { waitArrivals, release: releaseInflight } = adapter.pause();
  const inflightA = callTool(port, tokens.access_token, "paseo_list_providers", {}, 99);
  const inflightB = callTool(port, tokens.access_token, "paseo_list_providers", {}, 99);
  await waitArrivals(2);

  // 3) 刷新令牌 -> 旧令牌必须立即失效（新请求 401 token_rotated），但在途请求不中断
  const refreshed = await oauth.send(
    "/token",
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: tokens.client_id,
      client_secret: tokens.client_secret,
      resource,
    }),
  );
  assert.equal(refreshed.status, 200);
  const { access_token: newAccess } = JSON.parse(refreshed.body);

  const oldTokenRes = await callTool(port, tokens.access_token, "task_board", {});
  assert.equal(oldTokenRes.status, 401);
  assert.equal(oldTokenRes.headers["x-gateway-auth-reason"], "token_rotated");

  // 放行并发在途请求，确认全部成功完成未被误杀
  releaseInflight();
  const [resA, resB] = await Promise.all([inflightA, inflightB]);
  assert.equal(resA.status, 200);
  assert.equal(resA.isError, false);
  assert.equal(resB.status, 200);
  assert.equal(resB.isError, false);

  // 刷新后凭新令牌复用刷新前快照，应依然有效并命中 unchanged
  const postRefreshPack = (await callTool(port, newAccess, "context_pack", {
    targets: [{
      projectId: "proj-a",
      sinceSnapshotId: preRefreshPack.snapshotId,
      files: [{ path: "only-a.txt" }],
    }],
  })).data[0];
  assert.equal(postRefreshPack.files[0].unchanged, true);

  // 释放后台检查并用新令牌断线续查回执（幂等重放不重跑）
  releaseCheck();
  let statusRes: any;
  for (let i = 0; i < 20; i++) {
    statusRes = await callTool(port, newAccess, "check_status", {
      projectId: "proj-a",
      operationId: "reconnect-op-1",
    });
    if (!statusRes.isError && statusRes.data.status === "passed") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(statusRes.data.checkId, checkId);
  assert.equal(statusRes.data.status, "passed");

  // 幂等重放不会重新运行容器
  const replay = await callTool(port, newAccess, "project_run_check", {
    projectId: "proj-a",
    check: "test",
    background: true,
    operationId: "reconnect-op-1",
  });
  assert.equal(replay.data.deduplicated, true);
  assert.equal(runner.runCount, 1);

  // 4) 撤销令牌 -> 新令牌立即失效，归类为 token_revoked 且带响应头
  gateway.revoke();
  const revokedRes = await callTool(port, newAccess, "task_board", {});
  assert.equal(revokedRes.status, 401);
  assert.equal(revokedRes.headers["x-gateway-auth-reason"], "token_revoked");

  // 重新配对成功后可继续查询历史持久化回执
  const rePaired = await oauth.authorize();
  const afterRepair = await callTool(port, rePaired.access_token, "check_status", {
    projectId: "proj-a",
    checkId,
  });
  assert.equal(afterRepair.isError, false);
  assert.equal(afterRepair.data.status, "passed");

  // 5) 模拟令牌过期 -> 401 token_expired 且带响应头
  const sess = store.getSession()!;
  store.saveSession({ ...sess, expiresAt: Math.floor(Date.now() / 1000) - 10 });
  const expiredRes = await callTool(port, rePaired.access_token, "task_board", {});
  assert.equal(expiredRes.status, 401);
  assert.equal(expiredRes.headers["x-gateway-auth-reason"], "token_expired");

  // 核查脱敏诊断分类精确计数（无重复计数）且不泄露真实令牌
  const metrics = gateway.metrics.snapshot();
  assert.equal(metrics.authFailures.byReason.token_missing, 1);
  assert.equal(metrics.authFailures.byReason.session_mismatch, 1);
  assert.equal(metrics.authFailures.byReason.token_rotated, 1);
  assert.equal(metrics.authFailures.byReason.token_revoked, 1);
  assert.equal(metrics.authFailures.byReason.token_expired, 1);
  assert.equal(metrics.authFailures.total, 5);
  const serialized = JSON.stringify(metrics);
  assert.ok(!serialized.includes(tokens.access_token));
  assert.ok(!serialized.includes(newAccess));
  assert.ok(!serialized.includes(rePaired.access_token));
});

test("9 & 10. 持久任务重启恢复、跨聊天交接与跨项目依赖/循环检测", async (t) => {
  const { port, tokens, restartGateway } = await setupEnv(t);

  // proj-a 任务 A 与 proj-b 任务 B（B 依赖 A）
  const taskA = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    goal: "完成公共接口",
    progress: "已完成初稿",
    completedItems: ["定义契约"],
    pendingItems: ["补全单测"],
    nextSteps: ["运行 typecheck"],
  })).data;

  const taskB = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-b",
    goal: "接入公共接口",
    dependencies: [{ projectId: "proj-a", taskId: taskA.taskId }],
  })).data;

  // B 恢复时显示被 A 阻塞
  const resumeB1 = (await callTool(port, tokens.access_token, "task_resume", {
    projectId: "proj-b",
    taskId: taskB.taskId,
  })).data;
  assert.equal(resumeB1.handoff.dependencyStatus, "blocked");
  assert.equal(resumeB1.handoff.dependencies[0].status, "open");
  assert.ok(resumeB1.handoff.blockers.some((b: string) => b.includes(taskA.taskId)));

  // 循环依赖检测：让 A 依赖 B 应被拒绝
  const cycleAttempt = await callTool(port, tokens.access_token, "task_update", {
    projectId: "proj-a",
    taskId: taskA.taskId,
    dependencies: [{ projectId: "proj-b", taskId: taskB.taskId }],
  });
  assert.equal(cycleAttempt.isError, true);
  assert.match(String(cycleAttempt.data), /循环/);

  // 写入变更后重启网关，验证持久任务恢复与交接字段完整
  await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a",
    taskId: taskA.taskId,
    path: "only-a.txt",
    content: "persisted-change\n",
  });
  await restartGateway();

  const resumeA = (await callTool(port, tokens.access_token, "task_resume", {
    projectId: "proj-a",
    taskId: taskA.taskId,
  })).data;
  assert.equal(resumeA.handoff.goal, "完成公共接口");
  assert.equal(resumeA.handoff.progress, "已完成初稿");
  assert.deepEqual(resumeA.handoff.completedItems, ["定义契约"]);
  assert.deepEqual(resumeA.handoff.pendingItems, ["补全单测"]);
  assert.ok(resumeA.handoff.latestChangedFiles.includes("only-a.txt"));

  // 关闭 A 后，B 依赖满足变为 ready，且已关闭任务 A 不可被意外复用
  await callTool(port, tokens.access_token, "task_close", {
    projectId: "proj-a",
    taskId: taskA.taskId,
    summary: "已交付",
  });
  const reuseClosed = await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a",
    taskId: taskA.taskId,
    path: "only-a.txt",
    content: "should-fail",
  });
  assert.equal(reuseClosed.isError, true);

  const resumeB2 = (await callTool(port, tokens.access_token, "task_resume", {
    projectId: "proj-b",
    taskId: taskB.taskId,
  })).data;
  assert.equal(resumeB2.handoff.dependencyStatus, "ready");
  assert.equal(resumeB2.handoff.dependencies[0].status, "satisfied");
});

test("11. 增量 context_pack（按任务/基线/快照、预算续读与撤销失效）", async (t) => {
  const { port, tokens, gateway, oauth } = await setupEnv(t);

  const task = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    goal: "增量上下文测试",
  })).data;

  await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a",
    taskId: task.taskId,
    path: "only-a.txt",
    content: "hello-incremental-world\n",
  });

  // 按任务 + 基线读取并创建快照
  const pack1 = (await callTool(port, tokens.access_token, "context_pack", {
    targets: [{
      projectId: "proj-a",
      taskId: task.taskId,
      sinceBaseline: true,
      includeDiff: true,
      createSnapshot: true,
    }],
  })).data[0];
  assert.ok(pack1.snapshotId?.startsWith("snp_"));
  assert.ok(pack1.files.some((f: any) => f.path === "only-a.txt" && f.content.includes("hello-incremental-world")));
  assert.ok(typeof pack1.diff === "string" && pack1.diff.includes("hello-incremental-world"));

  // 未改动时凭 sinceSnapshotId 增量读取，文件应标记 unchanged: true 且省略正文
  const pack2 = (await callTool(port, tokens.access_token, "context_pack", {
    targets: [{
      projectId: "proj-a",
      taskId: task.taskId,
      sinceBaseline: true,
      sinceSnapshotId: pack1.snapshotId,
    }],
  })).data[0];
  const unchangedFile = pack2.files.find((f: any) => f.path === "only-a.txt");
  assert.equal(unchangedFile.unchanged, true);
  assert.equal(unchangedFile.content, undefined);

  // 预算截断与 fileCursor / nextOffset 续读
  const budgeted = (await callTool(port, tokens.access_token, "context_pack", {
    targets: [{
      projectId: "proj-a",
      maxChars: 10,
      files: [
        { path: "only-a.txt", offset: 0, length: 100 },
        { path: "shared.txt", offset: 0, length: 100 },
      ],
    }],
  })).data[0];
  assert.equal(budgeted.files[0].nextOffset, 10);
  assert.equal(budgeted.nextFileIndex, 1);

  // 撤销会话后原快照失效
  gateway.revoke();
  const newTokens = await oauth.authorize();
  const staleSnap = await callTool(port, newTokens.access_token, "context_pack", {
    targets: [{
      projectId: "proj-a",
      taskId: task.taskId,
      sinceSnapshotId: pack1.snapshotId,
      files: [{ path: "only-a.txt" }],
    }],
  });
  assert.equal(staleSnap.isError, true);
  assert.match(String(staleSnap.data), /快照/);
});

test("生命周期按工作树筛选，匿名后台检查结束前禁止建议清理", async (t) => {
  const { port, tokens, runner } = await setupEnv(t);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await callTool(port, tokens.access_token, name, { projectId: "proj-a", ...args });
    assert.equal(result.isError, false, String(result.data));
    return result.data;
  };
  const { workspaceId } = await call("git_worktree_create", {
    branchName: "feat/lifecycle", fromRef: "main",
  });
  const inspect = () => call("worktree_lifecycle", { workspaceIds: [workspaceId] });
  const release = runner.holdNext();
  const { checkId } = await call("project_run_check", {
    workspaceId, check: "test", background: true,
  });
  try {
    const during = await inspect();
    assert.equal(during.summary.total, 1);
    assert.equal(during.summary.manualCandidates, 0);
    assert.equal(during.worktrees[0].workspaceId, workspaceId);
    assert.deepEqual(during.worktrees[0].cleanupBlockers, ["active_check"]);
  } finally {
    release();
  }
  const final = await call("check_status", { workspaceId, checkId, waitMs: 5000 });
  assert.equal(final.status, "passed");
  assert.equal((await inspect()).summary.manualCandidates, 1);
});

test("12. 工作树只读冲突预测与生命周期巡检（不合并、不删除）", async (t) => {
  const { port, tokens, projA, gitA } = await setupEnv(t);

  const wt1 = (await callTool(port, tokens.access_token, "git_worktree_create", {
    projectId: "proj-a",
    branchName: "feat/conflict-1",
    fromRef: "main",
  })).data;
  const wt2 = (await callTool(port, tokens.access_token, "git_worktree_create", {
    projectId: "proj-a",
    branchName: "feat/conflict-2",
    fromRef: "main",
  })).data;

  // 主分支向前推进制造 baseline_drift
  fs.writeFileSync(path.join(projA, "main-only.txt"), "drift\n", "utf8");
  gitA("add", "main-only.txt");
  gitA("commit", "-qm", "advance main");

  const t1 = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    workspaceId: wt1.workspaceId,
    goal: "冲突任务 1",
  })).data;
  const t2 = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    workspaceId: wt2.workspaceId,
    goal: "冲突任务 2",
  })).data;

  // 制造：1) 同路径不同内容新增；2) 重叠行修改；3) 删除与修改冲突
  await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a", taskId: t1.taskId, path: "dup.txt", content: "v1\n",
  });
  await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a", taskId: t2.taskId, path: "dup.txt", content: "v2\n",
  });
  await callTool(port, tokens.access_token, "fs_edit_file", {
    projectId: "proj-a", taskId: t1.taskId, path: "shared.txt", oldText: "line2", newText: "line2-wt1",
  });
  await callTool(port, tokens.access_token, "fs_edit_file", {
    projectId: "proj-a", taskId: t2.taskId, path: "shared.txt", oldText: "line2", newText: "line2-wt2",
  });
  await callTool(port, tokens.access_token, "fs_delete_file", {
    projectId: "proj-a", taskId: t1.taskId, path: "only-a.txt",
  });
  await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a", taskId: t2.taskId, path: "only-a.txt", content: "modified-by-wt2\n",
  });

  // 主工作树的任务未显式指定 workspaceId，也要按实际工作树过滤。
  const mainTask = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a", goal: "主工作树冲突任务",
  })).data;
  await callTool(port, tokens.access_token, "fs_write_file", {
    projectId: "proj-a", taskId: mainTask.taskId, path: "dup.txt", content: "main\n",
  });
  const report = (await callTool(port, tokens.access_token, "worktree_conflict_predict", {
    projectId: "proj-a",
  })).data;
  const kinds = new Set(report.conflicts.map((c: any) => c.kind));
  assert.ok(kinds.has("same_path_add"));
  assert.ok(kinds.has("overlapping_hunk"));
  assert.ok(kinds.has("delete_modify"));
  assert.ok(kinds.has("baseline_drift"));
  assert.ok(kinds.has("uncommitted_changes"));
  assert.ok(kinds.has("cross_task_file_contention"));
  assert.ok(report.summary.confirmed >= 3);
  assert.ok(report.summary.potential >= 1);
  const isDup = (c: { kind: string; path?: string }) =>
    c.kind === "cross_task_file_contention" && c.path === "dup.txt";
  assert.ok(report.conflicts.find(isDup).taskIds.includes(mainTask.taskId));

  const workspaceIds = [wt1.workspaceId, wt2.workspaceId];
  const scoped = (await callTool(port, tokens.access_token, "worktree_conflict_predict", {
    projectId: "proj-a", workspaceIds,
  })).data;
  const dup = scoped.conflicts.find(isDup);
  assert.deepEqual(new Set(dup.workspaces), new Set(workspaceIds));
  assert.deepEqual(new Set(dup.taskIds), new Set([t1.taskId, t2.taskId]));
  const single = (await callTool(port, tokens.access_token, "worktree_conflict_predict", {
    projectId: "proj-a", workspaceIds: [wt1.workspaceId],
  })).data;
  assert.ok(!single.conflicts.some((c: { kind: string }) => c.kind === "cross_task_file_contention"));
  assert.equal(single.summary.total, single.conflicts.length);

  // 工作树生命周期巡检：绝不自动清理或删除
  const lifecycle = (await callTool(port, tokens.access_token, "worktree_lifecycle", {
    projectId: "proj-a",
  })).data;
  assert.equal(lifecycle.worktrees.length, 3);
  const wt1Info = lifecycle.worktrees.find((w: any) => w.workspaceId === wt1.workspaceId);
  assert.equal(wt1Info.cleanupAdvice, "active_task");
  assert.equal(wt1Info.dirty.hasUncommitted, true);
  assert.equal(wt1Info.boundTasks.length, 1);
  assert.ok(fs.existsSync(wt1.path));
  assert.ok(fs.existsSync(wt2.path));
});

test("13 & 14. 统计准确性（含自动回滚、无Agent完成率）与项目撤权/工作树失效", async (t) => {
  const runner = new ControlledDockerRunner();
  const { port, tokens, gateway, store } = await setupEnv(t, { runner });

  const wt = (await callTool(port, tokens.access_token, "git_worktree_create", {
    projectId: "proj-a",
    branchName: "feat/metrics",
    fromRef: "main",
  })).data;
  const task = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    workspaceId: wt.workspaceId,
    goal: "统计与撤权测试",
  })).data;

  // 触发一次自动回滚
  runner.nextOutcome = { exitCode: 1, stdout: "", stderr: "error TS2322: fail" };
  const rolled = await callTool(port, tokens.access_token, "apply_and_verify", {
    projectId: "proj-a",
    taskId: task.taskId,
    operations: [{ action: "write", path: "only-a.txt", content: "bad-change\n" }],
    checks: ["test"],
    rollbackOnFailure: true,
    background: false,
    operationId: "rollback-metric-1",
  });
  assert.equal(rolled.isError, false);
  assert.equal(rolled.data.apply.rolledBack, true);

  // 验证任务不会将已回滚文件计入成功写入
  const resumed = (await callTool(port, tokens.access_token, "task_resume", {
    projectId: "proj-a",
    taskId: task.taskId,
  })).data;
  assert.equal(resumed.stats.writes, 0);
  assert.equal(resumed.changedFiles.length, 0);
  assert.equal(resumed.lastCheck, "failed");

  // 关闭任务（零 Agent 调用）
  await callTool(port, tokens.access_token, "task_close", {
    projectId: "proj-a",
    taskId: task.taskId,
    summary: "无Agent完成",
  });

  // 核查 gateway_metrics 脱敏统计
  const metrics = (await callTool(port, tokens.access_token, "gateway_metrics", {})).data;
  assert.ok(metrics.mcpCalls >= 5);
  assert.ok(metrics.requestBytes > 0);
  assert.ok(metrics.responseBytes > 0);
  assert.equal(metrics.autoRollbacks, 1);
  assert.equal(metrics.agentCalls, 0);
  assert.equal(metrics.tasksCompletedTotal, 1);
  assert.equal(metrics.tasksCompletedWithoutAgent, 1);
  assert.equal(metrics.noAgentCompletionRate, 1);

  // 破坏工作树指针 -> 工作树操作应安全失败
  const gitFile = path.join(wt.path, ".git");
  const origGitPtr = fs.readFileSync(gitFile, "utf8");
  fs.writeFileSync(gitFile, "gitdir: /nonexistent/path\n", "utf8");
  const brokenWtRes = await callTool(port, tokens.access_token, "fs_read_file", {
    projectId: "proj-a",
    workspaceId: wt.workspaceId,
    path: "only-a.txt",
  });
  assert.equal(brokenWtRes.isError, true);
  fs.writeFileSync(gitFile, origGitPtr, "utf8");

  // 撤权 proj-a -> 既有任务访问与读取应安全拒绝
  const nextCfg = structuredClone(store.config);
  nextCfg.projects = nextCfg.projects.filter((p) => p.id !== "proj-a");
  await gateway.update(nextCfg);

  const revokedProjRes = await callTool(port, tokens.access_token, "fs_read_file", {
    projectId: "proj-a",
    path: "only-a.txt",
  });
  assert.equal(revokedProjRes.isError, true);
  assert.deepEqual(gateway.tasks.board("proj-a"), []);
});

test("15. tasks 统计口径（running不计失败、旧checkId不覆盖lastCheck、agentCalls统一）与 context_pack 路径归一化/30+文件截断", async (t) => {
  const runner = new ControlledDockerRunner();
  const { port, tokens, gateway, projA } = await setupEnv(t, { runner });

  const task = (await callTool(port, tokens.access_token, "task_create", {
    projectId: "proj-a",
    goal: "口径与归一化测试",
  })).data;

  // 1) running/queued 不计入 stats.failed；只读 paseo_list_providers 不计入 agentCalls
  gateway.tasks.record(task.taskId, "apply_and_verify", { projectId: "proj-a" }, true, {
    checkId: "chk_running_0001",
    status: "running",
  });
  gateway.tasks.record(task.taskId, "apply_and_verify", { projectId: "proj-a" }, true, {
    checkId: "chk_queued_0001",
    status: "queued",
  });
  gateway.tasks.record(task.taskId, "paseo_list_providers", { projectId: "proj-a" }, true, {});
  const afterProgress = (await callTool(port, tokens.access_token, "task_resume", {
    projectId: "proj-a",
    taskId: task.taskId,
  })).data;
  assert.equal(afterProgress.stats.failed, 0);
  assert.equal(afterProgress.agentCalls, 0);

  // 2) 先执行一次通过检查 chk1，再执行一次失败检查 chk2，最后查询旧 chk1 不得覆盖 lastCheck
  runner.nextOutcome = { exitCode: 0, stdout: "ok", stderr: "" };
  const chk1 = (await callTool(port, tokens.access_token, "project_run_check", {
    projectId: "proj-a",
    taskId: task.taskId,
    check: "test",
    operationId: "hist-chk-1",
  })).data;
  assert.equal(chk1.status, "passed");

  runner.nextOutcome = { exitCode: 1, stdout: "", stderr: "error TS1005: fail" };
  const chk2 = (await callTool(port, tokens.access_token, "project_run_check", {
    projectId: "proj-a",
    taskId: task.taskId,
    check: "test",
    operationId: "hist-chk-2",
  })).data;
  assert.equal(chk2.status, "failed");

  // 查询历史旧 checkId (chk1)
  const histQuery = await callTool(port, tokens.access_token, "check_status", {
    projectId: "proj-a",
    taskId: task.taskId,
    checkId: chk1.checkId,
  });
  assert.equal(histQuery.isError, false);
  const afterHist = (await callTool(port, tokens.access_token, "task_resume", {
    projectId: "proj-a",
    taskId: task.taskId,
  })).data;
  assert.equal(afterHist.lastCheck, "failed");
  assert.equal(afterHist.lastCheckId, chk2.checkId);

  // 3) context_pack 快照路径归一化：用 "./only-a.txt" 创建快照，用 "only-a.txt" 命中
  const normPack1 = (await callTool(port, tokens.access_token, "context_pack", {
    targets: [{
      projectId: "proj-a",
      createSnapshot: true,
      files: [{ path: "./only-a.txt" }],
    }],
  })).data[0];
  assert.equal(normPack1.files[0].path, "only-a.txt");
  const normPack2 = (await callTool(port, tokens.access_token, "context_pack", {
    targets: [{
      projectId: "proj-a",
      sinceSnapshotId: normPack1.snapshotId,
      files: [{ path: "only-a.txt" }],
    }],
  })).data[0];
  assert.equal(normPack2.files[0].unchanged, true);

  // 4) sinceBaseline 超过 30 个文件时显式返回 truncated: true 与 discoveredFileCount
  for (let i = 0; i < 35; i++) {
    fs.writeFileSync(path.join(projA, `many-${String(i).padStart(2, "0")}.txt`), `v${i}\n`, "utf8");
  }
  const manyPack = (await callTool(port, tokens.access_token, "context_pack", {
    targets: [{
      projectId: "proj-a",
      sinceBaseline: true,
    }],
  })).data[0];
  assert.equal(manyPack.truncated, true);
  assert.ok(manyPack.discoveredFileCount >= 35);
  assert.equal(manyPack.files.length, 30);
});
