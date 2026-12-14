import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { configSchema } from "../src/shared/types";
import { Denied, Sandbox } from "../src/server/sandbox";
import type { Register } from "../src/server/mcp-server";
import {
  CheckScheduler,
  QueueCancelledError,
  QueueTimeoutError,
} from "../src/server/check-scheduler";
import {
  Checks,
  type CheckReceiptResponse,
  type DockerRunOutcome,
  type DockerRunRequest,
  type DockerRunner,
} from "../src/server/checks";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setupRepo(dir: string) {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "sched-demo",
        version: "1.0.0",
        scripts: {
          test: "echo ok",
          typecheck: "echo ok",
          build: "echo ok",
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.ts"),
    "export const x = 1;\n",
    "utf8",
  );
}

test("CheckScheduler 两个项目跨项目轮询公平排队与排队位置返回", async () => {
  const sched = new CheckScheduler({
    maxConcurrentGlobal: 1,
    maxConcurrentPerProject: 1,
    maxConcurrentPerRoot: 1,
    maxMemoryMiB: 2048,
    maxQueueSize: 10,
    queueTimeoutMs: 5_000,
    rejectSameRootWhenBusy: false,
  });

  // 首个任务占满全局并发槽位
  const first = sched.acquire({
    checkId: "chk_first_0001",
    projectId: "projA",
    rootHash: "rootA1",
    memoryMiB: 1024,
  });
  assert.ok(first.immediate);

  // projA 连续入队 2 个，随后 projB 入队 2 个
  const order: string[] = [];
  const a2 = sched.acquire({
    checkId: "chk_projA_0002",
    projectId: "projA",
    rootHash: "rootA2",
    memoryMiB: 1024,
  });
  const a3 = sched.acquire({
    checkId: "chk_projA_0003",
    projectId: "projA",
    rootHash: "rootA3",
    memoryMiB: 1024,
  });
  const b1 = sched.acquire({
    checkId: "chk_projB_0001",
    projectId: "projB",
    rootHash: "rootB1",
    memoryMiB: 1024,
  });
  const b2 = sched.acquire({
    checkId: "chk_projB_0002",
    projectId: "projB",
    rootHash: "rootB2",
    memoryMiB: 1024,
  });

  // 轮询顺序应为：a2(pos 1), b1(pos 2), a3(pos 3), b2(pos 4)
  assert.equal(sched.getQueueInfo("chk_projA_0002")?.position, 1);
  assert.equal(sched.getQueueInfo("chk_projB_0001")?.position, 2);
  assert.equal(sched.getQueueInfo("chk_projA_0003")?.position, 3);
  assert.equal(sched.getQueueInfo("chk_projB_0002")?.position, 4);
  assert.equal(
    sched.getQueueInfo("chk_projB_0001")?.waitingReason,
    "global_concurrency",
  );

  // 释放第一个任务，逐个验证出队顺序：a2 -> b1 -> a3 -> b2（两个项目严格交替）
  first.immediate.release();
  const leaseA2 = await a2.promise;
  order.push(leaseA2.checkId);
  leaseA2.release();

  const leaseB1 = await b1.promise;
  order.push(leaseB1.checkId);
  leaseB1.release();

  const leaseA3 = await a3.promise;
  order.push(leaseA3.checkId);
  leaseA3.release();

  const leaseB2 = await b2.promise;
  order.push(leaseB2.checkId);
  leaseB2.release();

  assert.deepEqual(order, [
    "chk_projA_0002",
    "chk_projB_0001",
    "chk_projA_0003",
    "chk_projB_0002",
  ]);
  assert.equal(sched.getStats().activeGlobal, 0);
  assert.equal(sched.getStats().usedMemoryMiB, 0);
  assert.equal(sched.getStats().queuedTotal, 0);
});

test("CheckScheduler 内存预算不足时排队，超出上限直接拒绝，队列满与超时/取消正确清理", async () => {
  const sched = new CheckScheduler({
    maxConcurrentGlobal: 4,
    maxConcurrentPerProject: 2,
    maxConcurrentPerRoot: 1,
    maxMemoryMiB: 2048,
    maxQueueSize: 2,
    queueTimeoutMs: 60,
  });

  // 1. 单任务内存超过全局预算上限 -> 直接拒绝
  assert.throws(
    () =>
      sched.acquire({
        checkId: "chk_too_big_01",
        projectId: "projA",
        rootHash: "rA",
        memoryMiB: 4096,
      }),
    /超过全局内存预算上限/,
  );

  // 2. 占用 1024 MiB 后，再来一个 2048 MiB 任务 -> 剩余 1024 不足，进入 memory_budget 排队
  const hold = sched.acquire({
    checkId: "chk_hold_1024",
    projectId: "projA",
    rootHash: "rA1",
    memoryMiB: 1024,
  });
  assert.ok(hold.immediate);
  assert.equal(sched.getStats().usedMemoryMiB, 1024);

  const memWait = sched.acquire({
    checkId: "chk_need_2048",
    projectId: "projB",
    rootHash: "rB1",
    memoryMiB: 2048,
  });
  assert.equal(memWait.immediate, undefined);
  assert.equal(
    sched.getQueueInfo("chk_need_2048")?.waitingReason,
    "memory_budget",
  );

  // 3. 再入队 1 个任务填满队列（maxQueueSize=2），第 3 个应被拒绝
  const cancelTarget = sched.acquire({
    checkId: "chk_cancel_me",
    projectId: "projC",
    rootHash: "rC1",
    memoryMiB: 2048,
  });
  assert.throws(
    () =>
      sched.acquire({
        checkId: "chk_overflow_1",
        projectId: "projD",
        rootHash: "rD1",
        memoryMiB: 512,
      }),
    /队列已满/,
  );

  // 4. 主动取消队列中的任务
  assert.equal(sched.cancelQueued("chk_cancel_me"), true);
  await assert.rejects(cancelTarget.promise, QueueCancelledError);
  assert.equal(sched.getStats().queuedTotal, 1);

  // 5. 等待队列超时
  await assert.rejects(memWait.promise, QueueTimeoutError);
  assert.equal(sched.getStats().queuedTotal, 0);

  // 6. 释放初始任务后资源归零
  hold.immediate.release();
  hold.immediate.release(); // 幂等释放不应变负
  assert.equal(sched.getStats().activeGlobal, 0);
  assert.equal(sched.getStats().usedMemoryMiB, 0);
});

test("CheckScheduler 经 dispatch 同步授槽时返回 immediate 租约避免异常路径泄漏", async () => {
  const sched = new CheckScheduler({
    maxConcurrentGlobal: 2,
    maxConcurrentPerProject: 1,
    maxConcurrentPerRoot: 1,
    maxMemoryMiB: 2048,
    maxQueueSize: 5,
    queueTimeoutMs: 5_000,
  });

  // projA 占用 1024 MiB；projB 需要 2048 MiB 进入排队
  const holdA = sched.acquire({
    checkId: "chk_hold_a",
    projectId: "projA",
    rootHash: "rA",
    memoryMiB: 1024,
  });
  assert.ok(holdA.immediate);

  const queuedB = sched.acquire({
    checkId: "chk_wait_b",
    projectId: "projB",
    rootHash: "rB",
    memoryMiB: 2048,
  });
  assert.equal(queuedB.immediate, undefined);

  // 此时队列非空（projB 受内存预算阻塞），projC 仅需 1024 MiB 应经 dispatch() 同步授槽并返回 immediate
  const syncC = sched.acquire({
    checkId: "chk_sync_c",
    projectId: "projC",
    rootHash: "rC",
    memoryMiB: 1024,
  });
  assert.ok(syncC.immediate, "dispatch 同步授槽必须通过 immediate 返回租约");
  assert.equal(sched.getStats().activeGlobal, 2);
  assert.equal(sched.getStats().usedMemoryMiB, 2048);

  // 模拟 store.save 失败时通过 immediate.release() 立即回收资源
  syncC.immediate.release();
  assert.equal(sched.getStats().activeGlobal, 1);
  assert.equal(sched.getStats().usedMemoryMiB, 1024);

  // 清理剩余
  sched.cancelQueued("chk_wait_b");
  await assert.rejects(queuedB.promise, QueueCancelledError);
  holdA.immediate.release();
  assert.equal(sched.getStats().activeGlobal, 0);
  assert.equal(sched.getStats().usedMemoryMiB, 0);
});

test("Checks 集成调度器：并发限制、内存预算排队、排队期撤权/配置变更、容器异常退出资源回收", async (t) => {
  const base = fs.mkdtempSync(path.resolve(".sched-int-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const repoA = path.join(base, "repo-a");
  const repoB = path.join(base, "repo-b");
  const repoC = path.join(base, "repo-c");
  for (const r of [repoA, repoB, repoC]) setupRepo(r);

  const config = configSchema.parse({
    server: {},
    projects: [
      {
        id: "projA",
        name: "A",
        rootPath: repoA,
        checkImage: "local/node-check:20-alpine",
        checkMemoryMiB: 1024,
        permissions: { fsRead: true, fsWrite: true, runChecks: true },
      },
      {
        id: "projB",
        name: "B",
        rootPath: repoB,
        checkImage: "local/node-check:20-alpine",
        checkMemoryMiB: 1024,
        permissions: { fsRead: true, fsWrite: true, runChecks: true },
      },
      {
        id: "projC",
        name: "C",
        rootPath: repoC,
        checkImage: "local/node-check:20-alpine",
        checkMemoryMiB: 1024,
        permissions: { fsRead: true, fsWrite: true, runChecks: true },
      },
    ],
  });

  const dataDir = path.join(base, "data");
  const box = new Sandbox(() => config, dataDir);
  const gates = new Map<string, ReturnType<typeof deferred<DockerRunOutcome>>>();
  const startedOrder: string[] = [];
  const removedContainers: string[] = [];
  let crashNext = false;

  const runner: DockerRunner = {
    async verifyLocalImage() {
      return { imageId: "sha256:" + "b".repeat(64) };
    },
    async runCheck(req: DockerRunRequest) {
      startedOrder.push(req.containerName);
      if (crashNext) {
        crashNext = false;
        throw new Error("container OOM / unexpected daemon crash");
      }
      const gate = deferred<DockerRunOutcome>();
      gates.set(req.containerName, gate);
      req.signal.addEventListener(
        "abort",
        () =>
          gate.resolve({
            exitCode: null,
            stdout: "",
            stderr: "",
            timedOut: false,
            cancelled: true,
            truncated: false,
          }),
        { once: true },
      );
      return gate.promise;
    },
    async forceRemoveContainer(name: string) {
      removedContainers.push(name);
    },
  };

  // 全局内存预算 1024 MiB -> 同一时刻仅允许 1 个 1024 MiB 容器运行，其余进入跨项目排队
  const checks = new Checks(box, {
    runner,
    maxConcurrentGlobal: 2,
    maxConcurrentPerProject: 1,
    maxConcurrentPerRoot: 1,
    maxMemoryMiB: 1024,
    maxQueueSize: 10,
    queueTimeoutMs: 5_000,
  });
  t.after(() => checks.stop());

  const handlers = new Map<
    string,
    (input: unknown, signal: AbortSignal) => Promise<unknown>
  >();
  const add: Register = (name, _desc, shape, fn) => {
    const schema = z.strictObject(shape);
    handlers.set(name, async (input, signal) =>
      fn(schema.parse(input), signal),
    );
  };
  checks.register(add);
  const call = <T = CheckReceiptResponse>(name: string, args: unknown) =>
    handlers.get(name)!(args, new AbortController().signal) as Promise<T>;

  // 1. projA 立即启动，占用全部 1024 MiB 内存预算
  const runA = await call("project_run_check", {
    projectId: "projA",
    check: "test",
    background: true,
    operationId: "op-a",
  });
  assert.equal(runA.status, "running");
  assert.equal(checks.getSchedulerStats().usedMemoryMiB, 1024);

  // 2. projB 与 projC 依次排队（内存预算不足）
  const runB = await call("project_run_check", {
    projectId: "projB",
    check: "test",
    background: true,
    operationId: "op-b",
  });
  assert.equal(runB.status, "queued");
  assert.equal(runB.queue?.position, 1);
  assert.equal(runB.queue?.waitingReason, "memory_budget");

  const runC = await call("project_run_check", {
    projectId: "projC",
    check: "test",
    background: true,
    operationId: "op-c",
  });
  assert.equal(runC.status, "queued");
  assert.equal(runC.queue?.position, 2);

  // 3. 在 projB 排队期间撤销 projB 的 runChecks 权限
  config.projects[1].permissions.runChecks = false;

  // 4. 放行 projA，projB 获得槽位但因撤权拒绝启动并立即释放槽位，projC 随即自动获得调度
  gates.get(startedOrder[0])!.resolve({
    exitCode: 0,
    stdout: "ok\n",
    stderr: "",
    timedOut: false,
    cancelled: false,
    truncated: false,
  });

  // 等待 projC 启动并完成
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(startedOrder.length, 2, "projB 撤权后不应启动容器，projC 应直接接替启动");

  gates.get(startedOrder[1])!.resolve({
    exitCode: 0,
    stdout: "ok\n",
    stderr: "",
    timedOut: false,
    cancelled: false,
    truncated: false,
  });

  const finalC = await call("check_status", {
    projectId: "projC",
    checkId: runC.checkId,
    waitMs: 1_000,
  });
  assert.equal(finalC.status, "passed");

  // 恢复 projB 权限以便查询其失败回执，确认因撤权失败
  config.projects[1].permissions.runChecks = true;
  const finalB = await call("check_status", {
    projectId: "projB",
    checkId: runB.checkId,
  });
  assert.equal(finalB.status, "failed");
  assert.match(finalB.error ?? "", /未授权：runChecks/);

  // 5. 容器异常退出时强制清理容器并回收所有并发槽位与内存预算
  crashNext = true;
  const crashed = await call("project_run_check", {
    projectId: "projA",
    check: "test",
  });
  assert.equal(crashed.status, "failed");
  assert.ok(removedContainers.length >= 1, "容器异常退出后必须尝试 forceRemoveContainer");
  assert.equal(checks.getSchedulerStats().activeGlobal, 0);
  assert.equal(checks.getSchedulerStats().usedMemoryMiB, 0);

  // 资源已回收，后续检查可正常通过
  const afterCrash = await call("project_run_check", {
    projectId: "projA",
    check: "test",
    background: true,
  });
  assert.equal(afterCrash.status, "running");
  // 测试运行中主动撤权 revokeProject
  const revoked = checks.revokeProject("projA");
  assert.ok(revoked.includes(afterCrash.checkId));
  const afterRevoke = await call("check_status", {
    projectId: "projA",
    checkId: afterCrash.checkId,
    waitMs: 1_000,
  });
  assert.equal(afterRevoke.status, "cancelled");
  assert.equal(checks.getSchedulerStats().activeGlobal, 0);
  assert.equal(checks.getSchedulerStats().usedMemoryMiB, 0);
});
