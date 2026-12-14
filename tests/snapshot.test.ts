import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { configSchema } from "../src/shared/types";
import { Sandbox, Denied } from "../src/server/sandbox";
import { SnapshotStore } from "../src/server/snapshot-store";
import { workspaceId } from "../src/server/workspaces";
import type { Register } from "../src/server/mcp-server";
import { sha256Hex } from "../src/server/tools/fs-tools";
import {
  BATCH_LIMITS,
  BatchEditDenied,
  batchTools,
  commitPlannedChanges,
  fsBatchEditSchema,
  planBatchEdit,
  runBatchEdit,
  type BatchEditResult,
  type ReadBatchResult,
} from "../src/server/tools/batch-tools";

function createSnapshotHarness(
  t: { after: (fn: () => void) => void },
  options?: {
    ttlMs?: number;
    maxSnapshots?: number;
    now?: () => number;
    initialSubject?: string;
  },
) {
  const base = fs.mkdtempSync(path.resolve(".snap-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const rootA = path.join(base, "repo-a");
  const rootB = path.join(base, "repo-b");
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });

  const config = configSchema.parse({
    server: {},
    projects: [
      {
        id: "projA",
        name: "projA",
        rootPath: rootA,
        permissions: {
          fsRead: true,
          fsWrite: true,
          fsDelete: true,
          gitRead: true,
          gitWrite: true,
          allowWorktreeAccess: true,
        },
      },
      {
        id: "projB",
        name: "projB",
        rootPath: rootB,
        permissions: {
          fsRead: true,
          fsWrite: true,
          fsDelete: true,
          gitRead: true,
          gitWrite: true,
          allowWorktreeAccess: true,
        },
      },
    ],
  });

  const dataDir = path.join(base, "data");
  const box = new Sandbox(() => config, dataDir);

  let currentSubject: string | undefined =
    options?.initialSubject ?? "origin:subject-1";
  const snapshots = new SnapshotStore({
    ttlMs: options?.ttlMs,
    maxSnapshots: options?.maxSnapshots,
    now: options?.now,
    subjectProvider: () => currentSubject,
  });

  const schemas = new Map<string, Record<string, unknown>>();
  const handlers = new Map<string, (input: unknown) => unknown>();
  const add: Register = (name, _desc, shape, fn) => {
    const schema = z.strictObject({
      ...shape,
      workspaceId: z.string().optional(),
      taskId: z.string().optional(),
    });
    const jsonSchema = z.toJSONSchema(schema, {
      io: "input",
      target: "draft-7",
    }) as Record<string, unknown>;
    schemas.set(name, jsonSchema);
    handlers.set(name, (input) => {
      const parsed = schema.safeParse(input);
      if (!parsed.success) {
        const field = parsed.error.issues[0]?.path.join(".");
        throw new Denied(
          field ? "参数无效：" + field : "参数无效或包含未知字段",
        );
      }
      const data = parsed.data as {
        projectId: string;
        workspaceId?: string;
      };
      return box.inWorkspace(data.projectId, data.workspaceId, () =>
        fn(parsed.data as Parameters<typeof fn>[0], new AbortController().signal),
      );
    });
  };

  batchTools(add, box, {
    snapshots,
    getSubjectKey: () => currentSubject,
  });

  const call = <T = unknown>(name: string, args: unknown): T => {
    const handler = handlers.get(name);
    assert.ok(handler, `未注册工具：${name}`);
    return handler(args) as T;
  };

  return {
    base,
    rootA,
    rootB,
    config,
    box,
    snapshots,
    schemas,
    call,
    setSubject: (next: string | undefined) => {
      currentSubject = next;
    },
  };
}

test("10文件统一替换、快照写入、增量读取与参数字节数压缩>60%", async (t) => {
  const h = createSnapshotHarness(t);

  // 准备 10 个包含统一待替换标识的源文件
  const paths: string[] = [];
  const originalHashes: Record<string, string> = {};
  for (let i = 1; i <= 10; i++) {
    const rel = `src/mod-${String(i).padStart(2, "0")}.ts`;
    const content = [
      `// module ${i}`,
      `export const API_ENDPOINT_OLD = "https://example.com/v1/item-${i}";`,
      `export function call_${i}() { return API_ENDPOINT_OLD; }`,
      "",
    ].join("\n");
    fs.mkdirSync(path.dirname(path.join(h.rootA, rel)), { recursive: true });
    fs.writeFileSync(path.join(h.rootA, rel), content, "utf8");
    paths.push(rel);
    originalHashes[rel] = sha256Hex(content);
  }

  // 1. 通过 fs_read_batch 读取并生成短 snapshotId
  const readRes = h.call<ReadBatchResult>("fs_read_batch", {
    projectId: "projA",
    files: paths.map((p) => ({ path: p })),
    createSnapshot: true,
  });
  assert.ok(readRes.snapshotId, "应返回短 snapshotId");
  assert.match(readRes.snapshotId!, /^snp_[a-zA-Z0-9_-]{8,32}$/);
  assert.ok(readRes.snapshotExpiresAt && readRes.snapshotExpiresAt > Date.now());

  // 2. P1: 增量读取（sinceSnapshotId），未变化文件应省略正文
  const incRes = h.call<ReadBatchResult>("fs_read_batch", {
    projectId: "projA",
    files: paths.map((p) => ({ path: p })),
    sinceSnapshotId: readRes.snapshotId,
  });
  assert.equal(incRes.unchangedCount, 10);
  assert.equal(incRes.totalChars, 0);
  for (const entry of incRes.files) {
    assert.equal(entry.ok, true);
    if (entry.ok) {
      assert.equal(entry.unchanged, true);
      assert.equal(entry.content, undefined);
      assert.equal(entry.sha256, originalHashes[entry.path]);
    }
  }

  // 3. 对比优化前后实际 JSON 请求字节数（目标减少 >= 60%）
  const legacyPayload = {
    projectId: "projA",
    operations: paths.map((p) => ({
      action: "edit",
      path: p,
      expectedHash: originalHashes[p],
      edits: [
        {
          oldText: "API_ENDPOINT_OLD",
          newText: "API_ENDPOINT_V2",
          replaceAll: true,
        },
      ],
    })),
  };
  const compactPayload = {
    projectId: "projA",
    paths,
    oldText: "API_ENDPOINT_OLD",
    newText: "API_ENDPOINT_V2",
    replaceAll: true,
    expectedReplacements: 2,
    snapshotId: readRes.snapshotId,
    compact: true,
  };

  const legacyBytes = Buffer.byteLength(JSON.stringify(legacyPayload), "utf8");
  const compactBytes = Buffer.byteLength(
    JSON.stringify(compactPayload),
    "utf8",
  );
  const reductionRatio = (legacyBytes - compactBytes) / legacyBytes;
  assert.ok(
    reductionRatio >= 0.6,
    `10文件统一替换请求体积应减少>=60%，实际减少 ${(reductionRatio * 100).toFixed(1)}% (${legacyBytes} -> ${compactBytes})`,
  );

  // 4. 使用正确快照执行 10 文件统一替换
  const editRes = h.call<BatchEditResult>("fs_batch_edit", compactPayload);
  assert.equal(editRes.applied, true);
  assert.equal(editRes.summary.filesChanged, 10);
  assert.equal(editRes.summary.modified, 10);
  assert.equal(editRes.summary.totalReplacements, 20);
  assert.equal(editRes.summary.mode, "uniform_replace");
  assert.equal(editRes.summary.snapshotUsed, readRes.snapshotId);
  // compact=true 时精简字段
  assert.equal(editRes.files[0].beforeHash, undefined);
  assert.equal(editRes.files[0].beforeBytes, undefined);
  assert.ok(editRes.files[0].afterHash);

  for (const rel of paths) {
    const content = fs.readFileSync(path.join(h.rootA, rel), "utf8");
    assert.equal(content.includes("API_ENDPOINT_OLD"), false);
    assert.equal(content.split("API_ENDPOINT_V2").length - 1, 2);
  }

  // 5. 旧快照拒绝（磁盘哈希已变，复用旧 snapshotId 必须失败）
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        paths,
        oldText: "API_ENDPOINT_V2",
        newText: "API_ENDPOINT_V3",
        replaceAll: true,
        snapshotId: readRes.snapshotId,
      }),
    /哈希不匹配/,
  );

  // 6. 验证统计接口命中率与节省字节数
  const stats = h.snapshots.getStats();
  assert.ok(stats.hits >= 2);
  assert.ok(stats.hitRate > 0);
  assert.ok(stats.savedPayloadBytes > 0);
  assert.equal(stats.recordedRequests, 1);
});

test("外部修改冲突检测、任意文件失败禁止部分写入、异常回滚恢复原始哈希", async (t) => {
  const h = createSnapshotHarness(t);

  const paths: string[] = [];
  const origContent = new Map<string, string>();
  const origHash = new Map<string, string>();
  for (let i = 1; i <= 5; i++) {
    const rel = `f${i}.txt`;
    const body = `token=OLD_${i}\ncommon=TARGET\n`;
    fs.writeFileSync(path.join(h.rootA, rel), body, "utf8");
    paths.push(rel);
    origContent.set(rel, body);
    origHash.set(rel, sha256Hex(body));
  }

  const snap = h.call<ReadBatchResult>("fs_read_batch", {
    projectId: "projA",
    files: paths.map((p) => ({ path: p })),
    createSnapshot: true,
  });
  assert.ok(snap.snapshotId);

  // 1. 任意文件失败（第 5 个文件预期替换次数不符）-> 禁止部分写入，并给出精确失败定位
  let caught: unknown;
  try {
    h.call("fs_batch_edit", {
      projectId: "projA",
      paths,
      oldText: "common=TARGET",
      newText: "common=NEW",
      replaceAll: true,
      expectedReplacements: { "f5.txt": 3 },
      snapshotId: snap.snapshotId,
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof BatchEditDenied);
  assert.equal(caught.failure.index, 4);
  assert.equal(caught.failure.path, "f5.txt");
  assert.equal(caught.failure.phase, "match");
  for (const rel of paths) {
    assert.equal(
      sha256Hex(fs.readFileSync(path.join(h.rootA, rel), "utf8")),
      origHash.get(rel),
    );
  }

  // 2. 文件被外部修改后的冲突检测
  fs.writeFileSync(
    path.join(h.rootA, "f3.txt"),
    "token=EXTERNAL\ncommon=TARGET\n",
    "utf8",
  );
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        paths,
        oldText: "common=TARGET",
        newText: "common=NEW",
        snapshotId: snap.snapshotId,
      }),
    /\[#3 f3\.txt\].*哈希不匹配/,
  );
  // 前 2 个文件未被写入
  assert.equal(
    sha256Hex(fs.readFileSync(path.join(h.rootA, "f1.txt"), "utf8")),
    origHash.get("f1.txt"),
  );
  assert.equal(
    sha256Hex(fs.readFileSync(path.join(h.rootA, "f2.txt"), "utf8")),
    origHash.get("f2.txt"),
  );

  // 恢复 f3.txt 后，模拟落盘中途第 4 个文件并发变更触发异常回滚
  fs.writeFileSync(path.join(h.rootA, "f3.txt"), origContent.get("f3.txt")!, "utf8");
  const parsed = fsBatchEditSchema.parse({
    projectId: "projA",
    paths,
    oldText: "common=TARGET",
    newText: "common=COMMITTED",
    snapshotId: snap.snapshotId,
  });

  assert.throws(
    () =>
      runBatchEdit(
        h.box,
        parsed,
        {
          onBeforeApply: (change) => {
            if (change.path === "f4.txt") {
              fs.writeFileSync(
                path.join(h.rootA, "f4.txt"),
                "mid-flight-external\n",
                "utf8",
              );
            }
          },
        },
        { snapshots: h.snapshots },
      ),
    /已自动恢复/,
  );

  // 前 3 个已落盘文件均已恢复原始哈希
  for (const rel of ["f1.txt", "f2.txt", "f3.txt"]) {
    assert.equal(
      sha256Hex(fs.readFileSync(path.join(h.rootA, rel), "utf8")),
      origHash.get(rel),
    );
  }
  assert.equal(
    fs.readFileSync(path.join(h.rootA, "f4.txt"), "utf8"),
    "mid-flight-external\n",
  );
});

test("快照到期、容量淘汰、跨项目/跨工作树/跨任务隔离与撤权拒绝", async (t) => {
  let fakeNow = 1_700_000_000_000;
  const h = createSnapshotHarness(t, {
    ttlMs: 5_000,
    maxSnapshots: 3,
    now: () => fakeNow,
  });

  // 初始化 projA 为真实 git 仓库并创建独立工作树，验证跨工作树隔离
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" });
  git(h.rootA, "init", "-b", "main");
  git(h.rootA, "config", "user.email", "tester@example.com");
  git(h.rootA, "config", "user.name", "tester");
  fs.writeFileSync(path.join(h.rootA, "app.ts"), "export const v = 1;\n", "utf8");
  git(h.rootA, "add", ".");
  git(h.rootA, "commit", "-m", "init");

  const wtDir = path.join(h.base, "wt-a-side");
  git(h.rootA, "worktree", "add", "-b", "side", wtDir);
  const wtId = workspaceId("projA", h.rootA, wtDir);

  fs.writeFileSync(path.join(h.rootB, "app.ts"), "export const v = 1;\n", "utf8");

  // 在 projA 主工作树创建快照
  const readMain = h.call<ReadBatchResult>("fs_read_batch", {
    projectId: "projA",
    files: [{ path: "app.ts" }],
    createSnapshot: true,
    taskId: "task_1",
  });
  const snapId = readMain.snapshotId!;

  // 1. 跨项目错误使用 -> 拒绝
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projB",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: snapId,
      }),
    /禁止跨项目使用快照/,
  );

  // 2. 跨工作树错误使用 -> 拒绝
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        workspaceId: wtId,
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: snapId,
      }),
    /禁止跨工作树使用快照/,
  );

  // 3. 跨任务或省略 taskId 错误使用 -> 均必须拒绝
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        taskId: "task_2",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: snapId,
      }),
    /快照与当前任务不匹配/,
  );
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: snapId,
      }),
    /快照与当前任务不匹配/,
  );

  // 4. 撤权后使用快照（项目取消 fsWrite / fsRead 权限）-> 必须实时鉴权拒绝
  h.config.projects[0].permissions.fsRead = false;
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        taskId: "task_1",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: snapId,
      }),
    /未授权：fsRead/,
  );
  h.config.projects[0].permissions.fsRead = true;
  h.config.projects[0].permissions.fsWrite = false;
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        taskId: "task_1",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: snapId,
      }),
    /未授权：fsWrite/,
  );
  h.config.projects[0].permissions.fsWrite = true;

  // 5. OAuth 主体变更 / 撤权后使用快照 -> 拒绝
  h.setSubject("origin:subject-2");
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        taskId: "task_1",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: snapId,
      }),
    /不属于当前授权主体/,
  );
  h.setSubject(undefined);
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        taskId: "task_1",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: snapId,
      }),
    /授权主体已失效/,
  );

  // 恢复主体并调用 invalidateBySubject
  h.setSubject("origin:subject-1");
  assert.equal(h.snapshots.invalidateBySubject("origin:subject-1"), 1);
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        taskId: "task_1",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: snapId,
      }),
    /快照不存在或已失效/,
  );

  // 6. 快照到期（TTL）与容量淘汰
  const s1 = h.call<ReadBatchResult>("fs_read_batch", {
    projectId: "projA",
    files: [{ path: "app.ts" }],
    createSnapshot: true,
  }).snapshotId!;
  fakeNow += 5_001;
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: s1,
      }),
    /快照已过期/,
  );

  // 容量上限 maxSnapshots = 3，创建 4 个快照后第 1 个应被淘汰
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    ids.push(
      h.call<ReadBatchResult>("fs_read_batch", {
        projectId: "projA",
        files: [{ path: "app.ts" }],
        createSnapshot: true,
      }).snapshotId!,
    );
  }
  assert.equal(h.snapshots.getStats().activeCount, 3);
  assert.equal(h.snapshots.getStats().evicted, 1);
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        paths: ["app.ts"],
        oldText: "v = 1",
        newText: "v = 2",
        snapshotId: ids[0],
      }),
    /快照不存在或已失效/,
  );
});

test("边界上限、新旧接口兼容及 B/C 复用接口验证", async (t) => {
  const h = createSnapshotHarness(t);
  fs.writeFileSync(path.join(h.rootA, "compat.ts"), "const x = 'A';\n", "utf8");

  // 1. 超过 50 文件上限拒绝
  const tooManyPaths = Array.from(
    { length: BATCH_LIMITS.maxEditFiles + 1 },
    (_, i) => `f-${i}.ts`,
  );
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        paths: tooManyPaths,
        oldText: "a",
        newText: "b",
      }),
    Denied,
  );

  // 2. operations 与 paths 同时提供拒绝；多文件 paths 禁止使用单个顶层 expectedHash
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        paths: ["compat.ts"],
        oldText: "A",
        newText: "B",
        operations: [
          { action: "edit", path: "compat.ts", edits: [{ oldText: "A", newText: "B" }] },
        ],
      }),
    /不能同时提供/,
  );
  fs.writeFileSync(path.join(h.rootA, "compat2.ts"), "const x = 'A';\n", "utf8");
  const origHash = sha256Hex("const x = 'A';\n");
  assert.throws(
    () =>
      h.call("fs_batch_edit", {
        projectId: "projA",
        paths: ["compat.ts", "compat2.ts"],
        oldText: "'A'",
        newText: "'B'",
        expectedHash: origHash,
      }),
    /多文件统一替换不支持单个 expectedHash/,
  );
  // 单文件 paths 允许使用顶层 expectedHash
  const singleHashRes = h.call<BatchEditResult>("fs_batch_edit", {
    projectId: "projA",
    paths: ["compat2.ts"],
    oldText: "'A'",
    newText: "'B'",
    expectedHash: origHash,
  });
  assert.equal(singleHashRes.applied, true);
  assert.equal(
    fs.readFileSync(path.join(h.rootA, "compat2.ts"), "utf8"),
    "const x = 'B';\n",
  );

  // 3. 旧 operations + expectedHash 仍完全兼容
  const legacyRes = h.call<BatchEditResult>("fs_batch_edit", {
    projectId: "projA",
    operations: [
      {
        action: "edit",
        path: "compat.ts",
        expectedHash: origHash,
        edits: [{ oldText: "'A'", newText: "'B'" }],
      },
    ],
  });
  assert.equal(legacyRes.applied, true);
  assert.equal(
    fs.readFileSync(path.join(h.rootA, "compat.ts"), "utf8"),
    "const x = 'B';\n",
  );

  // 4. B 模块复用：planBatchEdit + commitPlannedChanges + rollback 支持统一替换与快照
  const read2 = h.call<ReadBatchResult>("fs_read_batch", {
    projectId: "projA",
    files: [{ path: "compat.ts" }],
    createSnapshot: true,
  });
  const parsed = fsBatchEditSchema.parse({
    projectId: "projA",
    paths: ["compat.ts"],
    oldText: "'B'",
    newText: "'C'",
    snapshotId: read2.snapshotId,
  });
  const planned = planBatchEdit(h.box, parsed, { snapshots: h.snapshots });
  assert.equal(planned.mode, "uniform_replace");
  const tx = commitPlannedChanges(h.box, "projA", planned.changes);
  assert.equal(
    fs.readFileSync(path.join(h.rootA, "compat.ts"), "utf8"),
    "const x = 'C';\n",
  );
  tx.rollback();
  assert.equal(
    fs.readFileSync(path.join(h.rootA, "compat.ts"), "utf8"),
    "const x = 'B';\n",
  );

  // 5. C 模块复用：SnapshotStore.resolveFileHash
  const hashFromSnap = h.snapshots.resolveFileHash(
    read2.snapshotId!,
    { projectId: "projA", rootPath: h.rootA },
    "compat.ts",
  );
  assert.equal(hashFromSnap, sha256Hex("const x = 'B';\n"));
});
