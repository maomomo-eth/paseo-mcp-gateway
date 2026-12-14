import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { configSchema } from "../src/shared/types";
import { Denied, Sandbox } from "../src/server/sandbox";
import type { Register } from "../src/server/mcp-server";
import { workspaceId } from "../src/server/workspaces";
import {
  Checks,
  buildDockerRunArgs,
  redactText,
  summarizeCheckOutput,
  type BatchCheckStatusResponse,
  type CheckReceiptResponse,
  type DockerRunOutcome,
  type DockerRunRequest,
  type DockerRunner,
  type SnapshotStoreLike,
} from "../src/server/checks";
import { sha256Hex } from "../src/server/tools/fs-tools";

interface MockRunnerState {
  verifyCalls: string[];
  runCalls: DockerRunRequest[];
  removedContainers: string[];
  verifyImpl?: (image: string) => Promise<{ imageId: string }>;
  runImpl?: (req: DockerRunRequest) => Promise<DockerRunOutcome>;
}

function createMockRunner(
  overrides?: Partial<Pick<MockRunnerState, "verifyImpl" | "runImpl">>,
): { runner: DockerRunner; state: MockRunnerState } {
  const state: MockRunnerState = {
    verifyCalls: [],
    runCalls: [],
    removedContainers: [],
    verifyImpl: overrides?.verifyImpl,
    runImpl: overrides?.runImpl,
  };
  const runner: DockerRunner = {
    async verifyLocalImage(image: string) {
      state.verifyCalls.push(image);
      if (state.verifyImpl) return state.verifyImpl(image);
      return { imageId: "sha256:" + "a".repeat(64) };
    },
    async runCheck(req: DockerRunRequest) {
      state.runCalls.push(req);
      if (state.runImpl) return state.runImpl(req);
      return {
        exitCode: 0,
        stdout: "all passed\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
        truncated: false,
      };
    },
    async forceRemoveContainer(containerName: string) {
      state.removedContainers.push(containerName);
    },
  };
  return { runner, state };
}

function setupRepo(dir: string, scripts: Record<string, string> = {}) {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "demo-app",
        version: "1.0.0",
        scripts: {
          test: "echo mock-test",
          typecheck: "echo mock-tsc",
          build: "echo mock-build",
          ...scripts,
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.ts"),
    "export const value = 1;\n",
    "utf8",
  );
}

function createChecksHarness(
  t: { after: (fn: () => void) => void },
  runnerOverrides?: Partial<Pick<MockRunnerState, "verifyImpl" | "runImpl">>,
  options?: { maxConcurrentGlobal?: number; maxConcurrentPerRoot?: number },
) {
  const base = fs.mkdtempSync(path.resolve(".checks-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const repoA = path.join(base, "repo-a");
  const repoB = path.join(base, "repo-b");
  const repoNoImg = path.join(base, "repo-noimg");
  const repoNoRead = path.join(base, "repo-noread");
  const repoNoCheck = path.join(base, "repo-nocheck");

  for (const r of [repoA, repoB, repoNoImg, repoNoRead, repoNoCheck]) {
    setupRepo(r);
  }

  const config = configSchema.parse({
    server: {},
    globalRules: { denyGlobs: ["private/**"] },
    projects: [
      {
        id: "projA",
        name: "Project A",
        rootPath: repoA,
        checkImage: "local/node-check:20-alpine",
        permissions: {
          fsRead: true,
          fsWrite: true,
          fsDelete: true,
          gitRead: true,
          gitWrite: true,
          allowWorktreeAccess: true,
          runChecks: true,
        },
      },
      {
        id: "projB",
        name: "Project B",
        rootPath: repoB,
        checkImage: "local/node-check:20-alpine",
        permissions: {
          fsRead: true,
          fsWrite: true,
          runChecks: true,
        },
      },
      {
        id: "noImg",
        name: "No Image",
        rootPath: repoNoImg,
        permissions: {
          fsRead: true,
          fsWrite: true,
          runChecks: true,
        },
      },
      {
        id: "noRead",
        name: "No Read",
        rootPath: repoNoRead,
        checkImage: "local/node-check:20-alpine",
        permissions: {
          fsRead: false,
          fsWrite: true,
          runChecks: true,
        },
      },
      {
        id: "noCheck",
        name: "No Check",
        rootPath: repoNoCheck,
        checkImage: "local/node-check:20-alpine",
        permissions: {
          fsRead: true,
          fsWrite: true,
          runChecks: false,
        },
      },
    ],
  });

  const dataDir = path.join(base, "data");
  const box = new Sandbox(() => config, dataDir);
  const { runner, state } = createMockRunner(runnerOverrides);
  const checks = new Checks(box, { runner, ...options });
  t.after(() => checks.stop());

  const schemas = new Map<string, Record<string, unknown>>();
  const handlers = new Map<
    string,
    (input: unknown, signal: AbortSignal) => unknown
  >();

  const add: Register = (name, _desc, shape, fn) => {
    const schema = z.strictObject(shape);
    const jsonSchema = z.toJSONSchema(schema, {
      io: "input",
      target: "draft-7",
    }) as Record<string, unknown>;
    schemas.set(name, jsonSchema);
    handlers.set(name, (input, signal) => {
      const parsed = schema.safeParse(input);
      if (!parsed.success) {
        const field = parsed.error.issues[0]?.path.join(".");
        throw new Denied(
          field ? "参数无效：" + field : "参数无效或包含未知字段",
        );
      }
      return fn(parsed.data, signal);
    });
  };
  checks.register(add);

  const call = async <T = CheckReceiptResponse>(
    name: string,
    args: unknown,
    opts?: { workspaceId?: string; signal?: AbortSignal },
  ): Promise<T> => {
    const handler = handlers.get(name);
    assert.ok(handler, `未注册工具：${name}`);
    const projectId = (args as { projectId?: string }).projectId;
    const signal = opts?.signal ?? new AbortController().signal;
    if (projectId && opts?.workspaceId !== undefined) {
      return (await box.inWorkspace(projectId, opts.workspaceId, () =>
        handler(args, signal),
      )) as T;
    }
    return (await handler(args, signal)) as T;
  };

  return {
    base,
    dataDir,
    box,
    config,
    checks,
    runner,
    state,
    schemas,
    call,
    repos: { repoA, repoB, repoNoImg, repoNoRead, repoNoCheck },
  };
}

test("隔离验证跳过根目录 dist，其他超限文件报告相对路径", async (t) => {
  const h = createChecksHarness(t);
  const { repoA } = h.repos;
  const artifact = path.join(repoA, "dist", "gateway-relay");
  fs.mkdirSync(path.dirname(artifact));
  fs.writeFileSync(artifact, Buffer.alloc(2 * 1024 * 1024 + 1));
  const args = { projectId: "projA", check: "test" };
  assert.equal((await h.call("project_run_check", args)).status, "passed");
  assert.ok(fs.existsSync(artifact));
  const nested = path.join(repoA, "src", "dist", "large.ts");
  fs.mkdirSync(path.dirname(nested));
  fs.copyFileSync(artifact, nested);
  await assert.rejects(
    h.call("project_run_check", args),
    { message: "需要不超过 2 MiB 的普通文件：src/dist/large.ts" },
  );
  assert.equal(h.state.runCalls.length, 1);
});

test("验证内存按项目生效，旧配置默认 1 GiB，不能由工具参数覆盖", async (t) => {
  const h = createChecksHarness(t);
  const project = h.config.projects[0];
  assert.equal(project.checkMemoryMiB, 1024);
  for (const value of [0, 513, 8192, "1024"]) {
    assert.equal(configSchema.safeParse({
      ...h.config, projects: [{ ...project, checkMemoryMiB: value }],
    }).success, false);
  }
  const params = { projectId: project.id, check: "test" };
  await assert.rejects(h.call("project_run_check", { ...params, checkMemoryMiB: 4096 }));
  for (const mib of [512, 1024, 2048, 4096] as const) {
    project.checkMemoryMiB = mib;
    await h.call("project_run_check", params);
    const req = h.state.runCalls.at(-1)!;
    assert.equal(req.memoryMiB, mib);
    const args = buildDockerRunArgs(req);
    assert.ok(args.includes(`--memory=${mib}m`));
    assert.ok(args.includes(`--memory-swap=${mib}m`));
    assert.ok(args.includes(`NODE_OPTIONS=--max-old-space-size=${mib * 0.75}`));
  }
  assert.equal(h.config.projects[1].checkMemoryMiB, 1024);
  h.state.verifyImpl = async () => {
    project.checkMemoryMiB = 512;
    return { imageId: "sha256:" + "a".repeat(64) };
  };
  await assert.rejects(h.call("project_run_check", params), /检查配置或工作区已变化/);
  assert.equal(h.state.runCalls.length, 4);
});

test("Checks 工具注册、Schema、Docker 安全参数与权限/镜像硬校验", async (t) => {
  const h = createChecksHarness(t);

  await t.test("4 个工具全部生成 draft-7 JSON Schema，仅允许固定 npm 脚本", async () => {
    for (const name of [
      "project_run_check",
      "apply_and_verify",
      "check_status",
      "check_cancel",
    ]) {
      const js = h.schemas.get(name);
      assert.ok(js, `缺少 JSON Schema：${name}`);
      assert.equal(js.type, "object");
      assert.equal(js.additionalProperties, false);
    }
    await assert.rejects(
      h.call("project_run_check", { projectId: "projA", check: "custom-cmd" }),
      Denied,
    );
    await assert.rejects(
      h.call("project_run_check", {
        projectId: "projA",
        check: "test",
        unknown: true,
      }),
      Denied,
    );
  });

  await t.test("buildDockerRunArgs 强制非 root、禁网、只读、资源限制与本地镜像", () => {
    const args = buildDockerRunArgs({
      memoryMiB: 512,
      image: "local/node-check:20-alpine",
      containerName: "paseo-chk-12345678",
      workDir: "/tmp/isolated-copy",
      check: "typecheck",
    });
    for (const flag of [
      "run",
      "--rm",
      "--init",
      "--pull=never",
      "--network=none",
      "--user=65532:65532",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--read-only",
      "--pids-limit=128",
      "--memory=512m",
      "--memory-swap=512m",
      "--cpus=1",
      "--tmpfs=/tmp:rw,noexec,nosuid,size=64m",
      "--tmpfs=/workspace:rw,exec,nosuid,nodev,size=256m,uid=65532,gid=65532",
      "/tmp/isolated-copy:/input:ro",
      "--entrypoint=/bin/sh",
      "--workdir=/workspace",
    ]) {
      assert.ok(args.includes(flag), `缺少安全参数：${flag}`);
    }
    assert.deepEqual(args.slice(-5), [
      "local/node-check:20-alpine",
      "-ec",
      'cp -R /input/. /workspace/; exec npm run "$1"',
      "check",
      "typecheck",
    ]);
  });

  await t.test("必须同时开启 runChecks 与 fsRead，且必须配置有效本地镜像，无宿主回退", async () => {
    await assert.rejects(
      h.call("project_run_check", { projectId: "noRead", check: "test" }),
      /未授权：fsRead/,
    );
    await assert.rejects(
      h.call("project_run_check", { projectId: "noCheck", check: "test" }),
      /未授权：runChecks/,
    );
    await assert.rejects(
      h.call("project_run_check", { projectId: "noImg", check: "test" }),
      /checkImage|拒绝回退/,
    );

    // 模拟本地 Docker 不可用或镜像缺失 -> 立即拒绝，绝不调用 runCheck 或宿主命令
    h.state.verifyImpl = async () => {
      throw new Denied("本地 Docker 不可用，拒绝回退到宿主执行");
    };
    await assert.rejects(
      h.call("project_run_check", { projectId: "projA", check: "test" }),
      /拒绝回退/,
    );
    assert.equal(h.state.runCalls.length, 0);
  });
});

test("隔离临时副本过滤敏感文件与 .git、运行后清理以及脱敏摘要不落盘日志", async (t) => {
  const sample = () => randomBytes(32).toString("hex");
  const bearer = sample();
  const apiKey = sample();
  const keyBody = sample();
  const opaque = sample();
  const fakeHome = "/home/example-user";
  const email = "tester@example.com";
  let capturedWorkDir = "";
  let observedFiles: string[] = [];

  const h = createChecksHarness(t, {
    runImpl: async (req) => {
      capturedWorkDir = req.workDir;
      const walk = (dir: string, prefix = ""): string[] => {
        const list: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          list.push(rel);
          if (entry.isDirectory()) list.push(...walk(path.join(dir, entry.name), rel));
        }
        return list.sort();
      };
      observedFiles = walk(req.workDir);
      return {
        exitCode: 2,
        stdout: [
          `\x1b[31msrc/index.ts(1,14): error TS2322: Type 'number' is not assignable to 'string' Bearer ${bearer}\x1b[0m`,
          "test at /workspace/tests/demo.test.ts:12:3",
          `FATAL api_key=${apiKey} at ${fakeHome}/file.ts email=${email}`,
          opaque,
        ].join("\n"),
        stderr:
          `-----BEGIN PRIVATE KEY-----\n${keyBody}\n-----END PRIVATE KEY-----\n`,
        timedOut: false,
        cancelled: false,
        truncated: false,
      };
    },
  });

  // 在源工作区放置敏感文件、.git、node_modules、黑名单目录和符号链接
  const { repoA } = h.repos;
  fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repoA, ".git", "config"), "[core]\n", "utf8");
  fs.mkdirSync(path.join(repoA, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(
    path.join(repoA, "node_modules", "pkg", "index.js"),
    "module.exports = 1;\n",
    "utf8",
  );
  fs.mkdirSync(path.join(repoA, "private"), { recursive: true });
  fs.writeFileSync(path.join(repoA, "private", "secret.txt"), sample(), "utf8");
  fs.writeFileSync(path.join(repoA, ".env"), sample(), "utf8");
  fs.writeFileSync(path.join(repoA, "cert.key"), "PRIVATE", "utf8");
  const outside = path.join(h.base, "outside.txt");
  fs.writeFileSync(outside, "outside", "utf8");
  fs.symlinkSync(outside, path.join(repoA, "escape-link.txt"));

  // package.json 未定义 lint 时，启动前即拒绝，不调用 runCheck
  await assert.rejects(
    h.call("project_run_check", { projectId: "projA", check: "lint" }),
    /未定义脚本：lint/,
  );
  assert.equal(h.state.runCalls.length, 0);

  const receipt = await h.call("project_run_check", {
    projectId: "projA",
    check: "typecheck",
  });

  // 1. 隔离副本绝不是真实目录，且完全过滤敏感文件/.git/node_modules/软链，结束后已销毁
  assert.notEqual(capturedWorkDir, repoA);
  assert.ok(observedFiles.includes("package.json"));
  assert.ok(observedFiles.includes("src/index.ts"));
  for (const forbidden of [
    ".git",
    ".env",
    "cert.key",
    "node_modules",
    "private",
    "escape-link.txt",
  ]) {
    assert.equal(
      observedFiles.some((f) => f === forbidden || f.startsWith(forbidden + "/")),
      false,
      `隔离副本不应包含：${forbidden}`,
    );
  }
  assert.equal(fs.existsSync(capturedWorkDir), false, "临时隔离副本结束后必须清理");

  // 2. 失败位置提取 + 敏感信息脱敏
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.steps.length, 1);
  const summary = receipt.steps[0].summary!;
  assert.equal(summary.passed, false);
  assert.equal(summary.locations.length, 2);
  assert.equal(summary.locations[0].file, "src/index.ts");
  assert.equal(summary.locations[0].line, 1);
  assert.equal(summary.locations[0].column, 14);
  assert.equal(summary.locations[0].code, "TS2322");
  assert.equal(summary.locations[1].file, "tests/demo.test.ts");
  assert.equal(summary.locations[1].line, 12);

  // 3. 验证返回结果与持久化的 receipts.json 不含原始日志和敏感内容
  const receiptFile = path.join(h.dataDir, ".checks", "receipts.json");
  assert.equal(fs.existsSync(receiptFile), true);
  const persistedRaw = fs.readFileSync(receiptFile, "utf8");
  for (const secret of [
    bearer, apiKey, keyBody, fakeHome, email, opaque,
    repoA,
    '"stdout"',
    '"stderr"',
  ]) {
    assert.equal(
      persistedRaw.includes(secret),
      false,
      `持久化回执不应包含敏感/原始日志内容：${secret}`,
    );
    assert.equal(
      JSON.stringify(receipt).includes(secret),
      false,
      `响应回执不应包含敏感/原始日志内容：${secret}`,
    );
  }
});

test("后台执行、并发限制、取消、超时、stop() 与重启持久化回执恢复", async (t) => {
  const gates = new Map<
    string,
    { resolve: (outcome: DockerRunOutcome) => void }
  >();
  let seq = 0;

  const h = createChecksHarness(
    t,
    {
      runImpl: (req) =>
        new Promise<DockerRunOutcome>((resolve) => {
          const key = `run-${++seq}`;
          req.signal.addEventListener(
            "abort",
            () => {
              resolve({
                exitCode: null,
                stdout: "",
                stderr: "",
                timedOut: false,
                cancelled: true,
                truncated: false,
              });
            },
            { once: true },
          );
          gates.set(key, { resolve });
        }),
    },
    { maxConcurrentGlobal: 2, maxConcurrentPerRoot: 1 },
  );

  // 1. projA 启动后台任务
  const bgA = await h.call("project_run_check", {
    projectId: "projA",
    check: "test",
    background: true,
    operationId: "op-bg-1",
  });
  assert.ok(bgA.status === "queued" || bgA.status === "running");

  // 2. 同工作区并发限制（maxConcurrentPerRoot = 1）
  await assert.rejects(
    h.call("project_run_check", {
      projectId: "projA",
      check: "typecheck",
      background: true,
    }),
    /已有检查正在运行/,
  );

  // 3. projB 占用第 2 个全局槽位，再次尝试跨项目超限（模拟第 3 个并发）
  const bgB = await h.call("project_run_check", {
    projectId: "projB",
    check: "test",
    background: true,
  });
  assert.ok(bgB.status === "queued" || bgB.status === "running");

  // 4. 取消 projA 后台任务
  const cancelled = await h.call("check_cancel", {
    projectId: "projA",
    checkId: bgA.checkId,
  });
  assert.equal(cancelled.status, "cancelled");
  assert.ok(h.state.removedContainers.length >= 1);

  // 重复取消已终态任务幂等返回 alreadyFinished=true
  const cancelAgain = await h.call("check_cancel", {
    projectId: "projA",
    operationId: "op-bg-1",
  });
  assert.equal(cancelAgain.status, "cancelled");
  assert.equal(cancelAgain.alreadyFinished, true);

  // 5. 让 projB 完成并检查状态
  gates.get("run-2")!.resolve({
    exitCode: 0,
    stdout: "ok\n",
    stderr: "",
    timedOut: false,
    cancelled: false,
    truncated: false,
  });
  // 等待微任务刷新
  await new Promise((r) => setTimeout(r, 20));
  const statusB = await h.call("check_status", {
    projectId: "projB",
    checkId: bgB.checkId,
  });
  assert.equal(statusB.status, "passed");

  // 6. 验证超时结果映射
  h.state.runImpl = async () => ({
    exitCode: null,
    stdout: "",
    stderr: "timeout reached",
    timedOut: true,
    cancelled: false,
    truncated: false,
  });
  const timed = await h.call("project_run_check", {
    projectId: "projA",
    check: "build",
  });
  assert.equal(timed.status, "timed_out");

  // 7. 模拟进程重启：遗留 running 回执在重启后自动收敛为 failed，已完成回执仍可查询
  const receiptPath = path.join(h.dataDir, ".checks", "receipts.json");
  const stored = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as {
    version: number;
    receipts: CheckReceiptResponse[];
  };
  stored.receipts.push({
    checkId: "chk_orphanedrun12345",
    kind: "check",
    projectId: "projB",
    rootHash: sha256Hex(h.repos.repoB),
    fingerprint: "f".repeat(64),
    checks: ["test"],
    status: "running",
    createdAt: new Date().toISOString(),
    steps: [],
  });
  fs.writeFileSync(receiptPath, JSON.stringify(stored, null, 2), "utf8");

  const reloaded = new Checks(h.box, { runner: h.runner });
  const reloadedHandlers = new Map<
    string,
    (input: unknown, signal: AbortSignal) => unknown
  >();
  reloaded.register((name, _d, shape, fn) => {
    const schema = z.strictObject(shape);
    reloadedHandlers.set(name, (input, sig) => fn(schema.parse(input), sig));
  });
  const recovered = (await reloadedHandlers.get("check_status")!(
    { projectId: "projB", checkId: "chk_orphanedrun12345" },
    new AbortController().signal,
  )) as CheckReceiptResponse;
  assert.equal(recovered.status, "failed");
  assert.match(recovered.error ?? "", /重启/);

  // 8. stop() 后拒绝新检查
  reloaded.stop();
  await assert.rejects(
    async () =>
      reloadedHandlers.get("project_run_check")!(
        { projectId: "projB", check: "test" },
        new AbortController().signal,
      ),
    /已停止/,
  );
});

test("回执绑定项目与工作树根隔离 + operationId 幂等", async (t) => {
  const h = createChecksHarness(t);
  const { repoA } = h.repos;

  // 在 projA 初始化独立 git 仓库并创建一个关联工作树
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repoA,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: h.base, GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.com");
  git("add", ".");
  git("commit", "-qm", "init");

  const wtDir = path.join(h.base, "paseo-wt-check");
  git("worktree", "add", "-q", "-b", "feat-check", wtDir);
  const wtId = workspaceId("projA", repoA, wtDir);

  // 主仓库执行检查（带 operationId）
  const mainRec = await h.call("project_run_check", {
    projectId: "projA",
    check: "test",
    operationId: "same-op-1",
  });
  assert.equal(mainRec.status, "passed");
  assert.equal(h.state.runCalls.length, 1);

  // 同项目同工作区根 + 同 operationId + 同参数 -> 幂等返回，不重跑
  const dupRec = await h.call("project_run_check", {
    projectId: "projA",
    check: "test",
    operationId: "same-op-1",
  });
  assert.equal(dupRec.checkId, mainRec.checkId);
  assert.equal(dupRec.deduplicated, true);
  assert.equal(h.state.runCalls.length, 1);

  // 同项目同工作区根 + 同 operationId + 不同参数 -> 拒绝冲突
  await assert.rejects(
    h.call("project_run_check", {
      projectId: "projA",
      check: "build",
      operationId: "same-op-1",
    }),
    /operationId 冲突/,
  );

  // 跨项目查询或取消主仓库回执 -> 拒绝
  await assert.rejects(
    h.call("check_status", { projectId: "projB", checkId: mainRec.checkId }),
    /不属于当前项目工作区/,
  );
  await assert.rejects(
    h.call("check_cancel", { projectId: "projB", operationId: "same-op-1" }),
    /不属于当前项目工作区/,
  );

  // 同一项目但切换到独立工作树作用域：不能查到主仓库回执，且可用相同 operationId 独立执行
  await assert.rejects(
    h.call(
      "check_status",
      { projectId: "projA", checkId: mainRec.checkId },
      { workspaceId: wtId },
    ),
    /不属于当前项目工作区/,
  );

  const wtRec = await h.call(
    "project_run_check",
    {
      projectId: "projA",
      check: "test",
      operationId: "same-op-1",
    },
    { workspaceId: wtId },
  );
  assert.notEqual(wtRec.checkId, mainRec.checkId);
  assert.notEqual(wtRec.rootHash, mainRec.rootHash);
  assert.equal(h.state.runCalls.length, 2);

  // 独立工作树内可查询自己的回执，主仓库查不到该工作树回执
  const wtStatus = await h.call(
    "check_status",
    { projectId: "projA", checkId: wtRec.checkId },
    { workspaceId: wtId },
  );
  assert.equal(wtStatus.checkId, wtRec.checkId);
  await assert.rejects(
    h.call("check_status", { projectId: "projA", checkId: wtRec.checkId }),
    /不属于当前项目工作区/,
  );
});

test("后台 apply_and_verify 在请求结束后继续运行，失败或显式取消均回滚", async (t) => {
  let fail!: () => void;
  const h = createChecksHarness(t, {
    runImpl: (req) => new Promise<DockerRunOutcome>((resolve) => {
      fail = () => resolve({
        exitCode: req.signal.aborted ? null : 1, stdout: "", stderr: "",
        timedOut: false, cancelled: req.signal.aborted, truncated: false,
      });
      req.signal.addEventListener("abort", fail, { once: true });
    }),
  });
  const file = path.join(h.repos.repoA, "src/index.ts");
  const original = fs.readFileSync(file, "utf8");
  for (const status of ["failed", "cancelled"]) {
    const ref = { projectId: "projA", operationId: "av-bg-" + status };
    const controller = new AbortController();
    const args = {
      ...ref, background: true, checks: ["test"],
      operations: [{
        action: "edit", path: "src/index.ts", expectedHash: sha256Hex(original),
        edits: [{ oldText: "value = 1", newText: "value = 42" }],
      }],
    };
    const started = await h.call("apply_and_verify", args, { signal: controller.signal });
    assert.equal(started.status, "running");
    const pending = h.checks.pendingApply(started);
    assert.ok(pending);
    controller.abort();
    assert.equal(h.state.runCalls.at(-1)?.signal.aborted, false);
    assert.equal((await h.call("check_status", ref)).status, "running");
    assert.match(fs.readFileSync(file, "utf8"), /value = 42/);
    if (status === "cancelled") await h.call("check_cancel", ref);
    else fail();
    assert.equal((await pending).status, status);
    const final = await h.call("check_status", ref);
    assert.equal(final.checkId, started.checkId);
    assert.equal(final.status, status);
    assert.equal(final.apply?.rolledBack, true);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    const replay = await h.call("apply_and_verify", { ...args, background: false });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.checkId, started.checkId);
  }
  assert.equal(h.state.runCalls.length, 2);
});

test("apply_and_verify 复用批量编辑/补丁、失败自动回滚与幂等防重复修改", async (t) => {
  const h = createChecksHarness(t);
  const { repoA } = h.repos;
  const idxFile = path.join(repoA, "src", "index.ts");

  await t.test("operations 批量编辑 + 多检查通过 + operationId 幂等不重复写入", async () => {
    h.config.projects[0].checkMemoryMiB = 2048;
    const orig = fs.readFileSync(idxFile, "utf8");
    const res = await h.call("apply_and_verify", {
      projectId: "projA",
      operationId: "av-op-1",
      operations: [
        {
          action: "edit",
          path: "src/index.ts",
          expectedHash: sha256Hex(orig),
          edits: [{ oldText: "value = 1", newText: "value = 42" }],
        },
      ],
      checks: ["typecheck", "test"],
    });

    assert.equal(res.status, "passed");
    assert.equal(res.steps.length, 2);
    assert.deepEqual(h.state.runCalls.map(r => r.memoryMiB), [2048, 2048]);
    assert.deepEqual(res.apply, {
      mode: "batch_edit",
      filesChanged: 1,
      created: 0,
      modified: 1,
      deleted: 0,
      rolledBack: false,
    });
    assert.equal(fs.readFileSync(idxFile, "utf8"), "export const value = 42;\n");
    assert.equal(h.state.runCalls.length, 2);

    // 相同 operationId + 相同参数重试（尽管磁盘哈希已变，应先命中幂等直接返回而不报错也不重跑）
    const dup = await h.call("apply_and_verify", {
      projectId: "projA",
      operationId: "av-op-1",
      operations: [
        {
          action: "edit",
          path: "src/index.ts",
          expectedHash: sha256Hex(orig),
          edits: [{ oldText: "value = 1", newText: "value = 42" }],
        },
      ],
      checks: ["typecheck", "test"],
    });
    assert.equal(dup.checkId, res.checkId);
    assert.equal(dup.deduplicated, true);
    assert.equal(h.state.runCalls.length, 2);
  });

  await t.test("patch 验证失败时默认自动回滚所有文件改动与新建目录", async () => {
    const before = fs.readFileSync(idxFile, "utf8");
    h.state.runImpl = async (req) => {
      // 确认隔离副本里已经是补丁应用后的最新内容
      assert.equal(
        fs.readFileSync(path.join(req.workDir, "src", "index.ts"), "utf8"),
        "export const value = 999;\n",
      );
      return {
        exitCode: 1,
        stdout: "src/index.ts(1,14): error TS2322: bad value\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
        truncated: false,
      };
    };

    const patch = [
      "--- a/src/index.ts",
      "+++ b/src/index.ts",
      "@@ -1 +1 @@",
      "-export const value = 42;",
      "+export const value = 999;",
      "--- /dev/null",
      "+++ b/src/new-dir/helper.ts",
      "@@ -0,0 +1 @@",
      "+export const h = 1;",
      "",
    ].join("\n");

    const failed = await h.call("apply_and_verify", {
      projectId: "projA",
      patch,
      checks: ["typecheck", "test"],
      rollbackOnFailure: true,
    });

    assert.equal(failed.status, "failed");
    assert.equal(failed.steps.length, 1); // 第一步失败即早停
    assert.equal(failed.apply?.mode, "patch");
    assert.equal(failed.apply?.rolledBack, true);
    assert.equal(failed.steps[0].summary?.locations[0].file, "src/index.ts");
    // 磁盘已完整回滚
    assert.equal(fs.readFileSync(idxFile, "utf8"), before);
    assert.equal(fs.existsSync(path.join(repoA, "src", "new-dir")), false);

    // rollbackOnFailure=false 时保留修改
    const kept = await h.call("apply_and_verify", {
      projectId: "projA",
      patch,
      checks: ["typecheck"],
      rollbackOnFailure: false,
    });
    assert.equal(kept.status, "failed");
    assert.equal(kept.apply?.rolledBack, false);
    assert.equal(fs.readFileSync(idxFile, "utf8"), "export const value = 999;\n");
    assert.equal(
      fs.readFileSync(path.join(repoA, "src", "new-dir", "helper.ts"), "utf8"),
      "export const h = 1;\n",
    );
  });

  await t.test("本地镜像校验失败时零文件修改；脱敏工具独立验证", async () => {
    const before = fs.readFileSync(idxFile, "utf8");
    h.state.verifyImpl = async () => {
      throw new Denied("本地未找到检查镜像");
    };
    await assert.rejects(
      h.call("apply_and_verify", {
        projectId: "projA",
        operations: [
          {
            action: "edit",
            path: "src/index.ts",
            edits: [{ oldText: "999", newText: "1000" }],
          },
        ],
        checks: ["test"],
      }),
      /本地未找到检查镜像/,
    );
    assert.equal(fs.readFileSync(idxFile, "utf8"), before);

    // 脱敏函数直接单元测试
    const token = randomBytes(16).toString("hex");
    const password = randomBytes(16).toString("hex");
    const redacted = redactText(
      `token=${token} https://example-user:${password}@example.com/path /home/example-user/file`,
    );
    assert.equal(redacted.includes(token), false);
    assert.equal(redacted.includes(password), false);
    assert.equal(redacted.includes("/home/example-user"), false);

    const sum = summarizeCheckOutput({
      exitCode: 1,
      stdout: "src/app.ts:10:2 - error TS1005: ';' expected.\n",
      stderr: "",
      timedOut: false,
      cancelled: false,
      truncated: true,
    });
    assert.equal(sum.outputTruncated, true);
    assert.equal(sum.locations[0].file, "src/app.ts");
    assert.equal(sum.locations[0].code, "TS1005");
  });
});

test("check_status 有界等待（提前完成/超时/断线不影响后台）、多检查批量查询与 waitAny", async (t) => {
  const resolvers: Array<(o: DockerRunOutcome) => void> = [];
  const h = createChecksHarness(
    t,
    {
      runImpl: (req) =>
        new Promise<DockerRunOutcome>((resolve) => {
          req.signal.addEventListener(
            "abort",
            () =>
              resolve({
                exitCode: null,
                stdout: "",
                stderr: "",
                timedOut: false,
                cancelled: true,
                truncated: false,
              }),
            { once: true },
          );
          resolvers.push(resolve);
        }),
    },
    { maxConcurrentGlobal: 4, maxConcurrentPerRoot: 1 },
  );

  // 1. 启动后台检查：立即返回 running
  const bg = await h.call("project_run_check", {
    projectId: "projA",
    check: "test",
    background: true,
    operationId: "wait-op-1",
  });
  assert.equal(bg.status, "running");

  // 2. 有界等待超时：返回当前 running 状态，不重复执行也不取消后台任务
  const timedWait = await h.call("check_status", {
    projectId: "projA",
    operationId: "wait-op-1",
    waitMs: 40,
  });
  assert.equal(timedWait.status, "running");
  assert.equal(timedWait.waitTimedOut, true);
  assert.equal(h.state.runCalls.length, 1);

  // 3. 客户端断线（AbortSignal 中止等待）：等待取消，但后台检查继续运行
  const waitAbort = new AbortController();
  const abortPromise = h.call(
    "check_status",
    {
      projectId: "projA",
      checkId: bg.checkId,
      waitMs: 5_000,
    },
    { signal: waitAbort.signal },
  );
  setTimeout(() => waitAbort.abort(), 15);
  await assert.rejects(abortPromise, /等待已取消/);
  assert.equal(h.state.runCalls[0].signal.aborted, false);
  assert.equal(
    (await h.call("check_status", { projectId: "projA", checkId: bg.checkId })).status,
    "running",
  );

  // 4. 有界等待提前完成
  setTimeout(() => {
    resolvers[0]({
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
      timedOut: false,
      cancelled: false,
      truncated: false,
    });
  }, 20);
  const early = await h.call("check_status", {
    projectId: "projA",
    checkId: bg.checkId,
    waitMs: 2_000,
  });
  assert.equal(early.status, "passed");
  assert.equal(early.waitTimedOut, false);
  assert.ok((early.waitedMs ?? 0) < 1_000);

  // 5. 已终止任务立即返回（不等待 waitMs）
  const t0 = Date.now();
  const instant = await h.call("check_status", {
    projectId: "projA",
    checkId: bg.checkId,
    waitMs: 5_000,
  });
  assert.equal(instant.status, "passed");
  assert.equal(instant.waitedMs, 0);
  assert.ok(Date.now() - t0 < 500);

  // 6. 多检查批量查询与 waitAny（使用一个已完成 + 一个运行中）
  const bg2 = await h.call("project_run_check", {
    projectId: "projA",
    check: "typecheck",
    background: true,
    operationId: "wait-op-2",
  });
  assert.equal(bg2.status, "running");

  const batchAny = await h.call<BatchCheckStatusResponse>("check_status", {
    projectId: "projA",
    operationIds: ["wait-op-1", "wait-op-2"],
    waitMs: 2_000,
    waitAny: true,
  });
  assert.equal(batchAny.items.length, 2);
  assert.equal(batchAny.anyFinished, true);
  assert.equal(batchAny.allFinished, false);
  assert.deepEqual(batchAny.completedIds, [bg.checkId]);
  assert.deepEqual(batchAny.pendingIds, [bg2.checkId]);
  assert.equal(batchAny.waitTimedOut, false);

  // 批量等待全部完成（checkIds）
  setTimeout(() => {
    resolvers[1]({
      exitCode: 0,
      stdout: "tsc ok\n",
      stderr: "",
      timedOut: false,
      cancelled: false,
      truncated: false,
    });
  }, 20);
  const batchAll = await h.call<BatchCheckStatusResponse>("check_status", {
    projectId: "projA",
    checkIds: [bg.checkId, bg2.checkId],
    waitMs: 2_000,
    waitAny: false,
  });
  assert.equal(batchAll.allFinished, true);
  assert.equal(batchAll.pendingIds.length, 0);
  assert.equal(batchAll.waitTimedOut, false);
});

test("验证结果聚合（三态区分/体积限制/Git摘要）与回滚外部修改冲突保护", async (t) => {
  let runGate!: (o: DockerRunOutcome) => void;
  let blockRun = false;
  const h = createChecksHarness(t, {
    runImpl: () => {
      if (!blockRun) {
        return Promise.resolve({
          exitCode: 0,
          stdout: "ok\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
          truncated: false,
        });
      }
      return new Promise<DockerRunOutcome>((resolve) => {
        runGate = resolve;
      });
    },
  });
  const { repoA } = h.repos;
  const idxFile = path.join(repoA, "src", "index.ts");

  // 初始化 git 仓库以验证 includeGitStatus
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repoA,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: h.base, GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.com");
  git("add", ".");
  git("commit", "-qm", "init");

  // 在仓库中放入 .env 与 private/secret.txt，验证 includeGitStatus 绝不泄露黑名单文件名
  fs.writeFileSync(path.join(repoA, ".env"), "SECRET=1\n", "utf8");
  fs.mkdirSync(path.join(repoA, "private"), { recursive: true });
  fs.writeFileSync(path.join(repoA, "private", "secret.txt"), "topsecret\n", "utf8");

  // 1. 通过 apply_and_verify 写入并聚合返回当前磁盘文件、精简内容与 gitStatus
  const res = await h.call("apply_and_verify", {
    projectId: "projA",
    operationId: "agg-op-1",
    operations: [
      {
        action: "edit",
        path: "src/index.ts",
        edits: [{ oldText: "value = 1", newText: "value = 1234567890" }],
      },
    ],
    checks: ["test"],
    includeFiles: true,
    includeContent: true,
    maxFileChars: 100,
    includeGitStatus: true,
  });
  assert.equal(res.status, "passed");
  assert.equal(res.applyFiles?.length, 1);
  assert.equal(res.applyFiles?.[0].verifiedHash, sha256Hex("export const value = 1234567890;\n"));
  assert.equal(res.currentFiles?.length, 1);
  assert.equal(res.currentFiles?.[0].matchesVerified, true);
  assert.equal(res.currentFiles?.[0].content, "export const value = 1234567890;\n");
  assert.equal(res.gitStatus?.clean, false);
  assert.ok(res.gitStatus?.entries.some((e) => e.includes("src/index.ts")));
  assert.equal(
    res.gitStatus?.entries.some((e) => e.includes(".env") || e.includes("private")),
    false,
    "gitStatus 必须过滤 .env 与黑名单目录文件名",
  );

  // 2. 磁盘被外部再次修改后，check_status 区分历史验证哈希与当前真实磁盘哈希
  fs.writeFileSync(idxFile, "export const value = 777;\n", "utf8");
  const statusAfterDrift = await h.call("check_status", {
    projectId: "projA",
    operationId: "agg-op-1",
    includeFiles: true,
    includeContent: true,
  });
  assert.equal(
    statusAfterDrift.applyFiles?.[0].verifiedHash,
    sha256Hex("export const value = 1234567890;\n"),
  );
  assert.equal(
    statusAfterDrift.currentFiles?.[0].sha256,
    sha256Hex("export const value = 777;\n"),
  );
  assert.equal(statusAfterDrift.currentFiles?.[0].matchesVerified, false);

  // 3. 回滚期间出现外部修改时不得覆盖外部修改，并记录 rollbackConflicts
  blockRun = true;
  const started = await h.call("apply_and_verify", {
    projectId: "projA",
    operationId: "conflict-op-1",
    background: true,
    operations: [
      {
        action: "edit",
        path: "src/index.ts",
        edits: [{ oldText: "value = 777", newText: "value = 888" }],
      },
    ],
    checks: ["test"],
    rollbackOnFailure: true,
  });
  assert.equal(started.status, "running");
  assert.equal(fs.readFileSync(idxFile, "utf8"), "export const value = 888;\n");

  // 外部在验证运行期间修改了同一个文件
  const externalContent = "export const value = 999999; // external edit\n";
  fs.writeFileSync(idxFile, externalContent, "utf8");

  // 验证失败触发回滚 -> 不得覆盖外部修改
  runGate({
    exitCode: 1,
    stdout: "test failed\n",
    stderr: "",
    timedOut: false,
    cancelled: false,
    truncated: false,
  });
  const afterConflict = await h.call("check_status", {
    projectId: "projA",
    operationId: "conflict-op-1",
    waitMs: 2_000,
    includeFiles: true,
  });
  assert.equal(afterConflict.status, "failed");
  assert.equal(afterConflict.apply?.rolledBack, false);
  assert.ok(afterConflict.apply?.rollbackConflicts?.includes("src/index.ts"));
  assert.equal(fs.readFileSync(idxFile, "utf8"), externalContent);
  assert.equal(afterConflict.currentFiles?.[0].sha256, sha256Hex(externalContent));
});

test("WEB2-A 接口契约 V1 兼容接入：apply_and_verify 统一替换、expectedReplacements 与 snapshotId", async (t) => {
  const base = fs.mkdtempSync(path.resolve(".checks-contract-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo");
  setupRepo(repo);
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const tag = 'V1';\n", "utf8");
  fs.writeFileSync(path.join(repo, "src", "b.ts"), "export const tag = 'V1';\n", "utf8");

  const config = configSchema.parse({
    server: {},
    projects: [
      {
        id: "projA",
        name: "Contract Project",
        rootPath: repo,
        checkImage: "local/node-check:20-alpine",
        permissions: { fsRead: true, fsWrite: true, runChecks: true },
      },
    ],
  });

  const dataDir = path.join(base, "data");
  const box = new Sandbox(() => config, dataDir);
  const { runner } = createMockRunner();

  // 模拟 A 契约的 SnapshotStoreLike
  const snapshotMap = new Map<string, Record<string, string>>();
  const snapshotStore: SnapshotStoreLike = {
    resolveHashes(snapshotId, ctx) {
      assert.equal(ctx.projectId, "projA");
      assert.equal(ctx.rootPath, repo);
      const found = snapshotMap.get(snapshotId);
      if (!found) throw new Denied(`无效或已过期的 snapshotId：${snapshotId}`);
      return found;
    },
  };

  const checks = new Checks(box, { runner, snapshotStore });
  t.after(() => checks.stop());

  const handlers = new Map<string, (input: unknown, sig: AbortSignal) => Promise<unknown>>();
  checks.register((name, _d, shape, fn) => {
    const schema = z.strictObject(shape);
    handlers.set(name, async (input, sig) => fn(schema.parse(input), sig));
  });
  const call = <T = CheckReceiptResponse>(name: string, args: unknown) =>
    handlers.get(name)!(args, new AbortController().signal) as Promise<T>;

  const hashA = sha256Hex("export const tag = 'V1';\n");
  const hashB = sha256Hex("export const tag = 'V1';\n");
  snapshotMap.set("snp_contract_001", {
    "src/a.ts": hashA,
    "src/b.ts": hashB,
  });

  // 1. expectedReplacements（数字语义为每文件期望替换次数）不匹配时零修改拒绝
  await assert.rejects(
    call("apply_and_verify", {
      projectId: "projA",
      paths: ["src/a.ts", "src/b.ts"],
      oldText: "'V1'",
      newText: "'V2'",
      expectedReplacements: 2,
      snapshotId: "snp_contract_001",
      checks: ["test"],
    }),
    /替换次数不匹配/,
  );
  assert.equal(fs.readFileSync(path.join(repo, "src", "a.ts"), "utf8"), "export const tag = 'V1';\n");

  // 1b. snapshotId 缺少非新建目标文件时直接拒绝，防止绕过并发校验
  snapshotMap.set("snp_partial_001", { "src/a.ts": hashA });
  await assert.rejects(
    call("apply_and_verify", {
      projectId: "projA",
      paths: ["src/a.ts", "src/b.ts"],
      oldText: "'V1'",
      newText: "'V2'",
      snapshotId: "snp_partial_001",
      checks: ["test"],
    }),
    /快照中缺少目标文件哈希/,
  );

  // 1c. 显式预期哈希与 snapshotId 哈希冲突时必须报错
  await assert.rejects(
    call("apply_and_verify", {
      projectId: "projA",
      paths: ["src/a.ts"],
      oldText: "'V1'",
      newText: "'V2'",
      snapshotId: "snp_contract_001",
      expectedHashes: { "src/a.ts": "0".repeat(64) },
      checks: ["test"],
    }),
    /与 snapshotId 快照哈希冲突/,
  );

  // 2. 使用统一替换 + snapshotId + expectedReplacements（每文件 1 次）成功应用并验证
  const res = await call("apply_and_verify", {
    projectId: "projA",
    operationId: "unified-replace-1",
    paths: ["src/a.ts", "src/b.ts"],
    oldText: "'V1'",
    newText: "'V2'",
    expectedReplacements: 1,
    snapshotId: "snp_contract_001",
    checks: ["test"],
    includeFiles: true,
  });
  assert.equal(res.status, "passed");
  assert.equal(res.apply?.filesChanged, 2);
  assert.equal(res.apply?.modified, 2);
  assert.equal(res.currentFiles?.length, 2);
  assert.equal(fs.readFileSync(path.join(repo, "src", "a.ts"), "utf8"), "export const tag = 'V2';\n");
  assert.equal(fs.readFileSync(path.join(repo, "src", "b.ts"), "utf8"), "export const tag = 'V2';\n");

  // 2b. 支持 Record<string, number> 形式的 expectedReplacements
  snapshotMap.set("snp_contract_002", {
    "src/a.ts": sha256Hex("export const tag = 'V2';\n"),
    "src/b.ts": sha256Hex("export const tag = 'V2';\n"),
  });
  const resMap = await call("apply_and_verify", {
    projectId: "projA",
    operationId: "unified-replace-2",
    paths: ["src/a.ts", "src/b.ts"],
    oldText: "'V2'",
    newText: "'V3'",
    expectedReplacements: { "src/a.ts": 1, "src/b.ts": 1 },
    snapshotId: "snp_contract_002",
    checks: ["test"],
  });
  assert.equal(resMap.status, "passed");
  assert.equal(fs.readFileSync(path.join(repo, "src", "a.ts"), "utf8"), "export const tag = 'V3';\n");

  // 3. 快照已过期（磁盘内容已变为 V3），再次用旧 snapshotId 必须被哈希并发保护拒绝
  await assert.rejects(
    call("apply_and_verify", {
      projectId: "projA",
      paths: ["src/a.ts"],
      oldText: "'V3'",
      newText: "'V4'",
      snapshotId: "snp_contract_001",
      checks: ["test"],
    }),
    /哈希不匹配/,
  );
});
