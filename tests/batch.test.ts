import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { configSchema } from "../src/shared/types";
import { Sandbox, Denied } from "../src/server/sandbox";
import type { Register } from "../src/server/mcp-server";
import { fsTools, sha256Hex } from "../src/server/tools/fs-tools";
import {
  BATCH_LIMITS,
  batchTools,
  parseUnifiedDiff,
  runBatchEdit,
  applyUnifiedPatch,
  fsBatchEditSchema,
  applyPatchSchema,
} from "../src/server/tools/batch-tools";

function createTestHarness(
  t: { after: (fn: () => void) => void },
  projectsOverride?: Record<string, Record<string, boolean>>,
) {
  const base = fs.mkdtempSync(path.resolve(".batch-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const roots = new Map<string, string>();
  const projectList = Object.entries(
    projectsOverride ?? {
      rw: { fsRead: true, fsWrite: true, fsDelete: false },
      rwd: { fsRead: true, fsWrite: true, fsDelete: true },
      ro: { fsRead: true, fsWrite: false, fsDelete: false },
      wo: { fsRead: false, fsWrite: true, fsDelete: false },
    },
  ).map(([id, permissions]) => {
    const rootPath = path.join(base, `repo-${id}`);
    fs.mkdirSync(rootPath, { recursive: true });
    roots.set(id, rootPath);
    return {
      id,
      name: id,
      rootPath,
      permissions,
    };
  });

  const config = configSchema.parse({
    server: {},
    projects: projectList,
  });
  const dataDir = path.join(base, "data");
  const box = new Sandbox(() => config, dataDir);

  // 模拟 mcp-server.ts 的 catalog 注册与严格 schema / JSON Schema 转换校验
  const schemas = new Map<string, Record<string, unknown>>();
  const handlers = new Map<string, (input: unknown) => unknown>();
  const add: Register = (name, _description, shape, fn) => {
    const schema = z.strictObject(shape);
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
      return fn(parsed.data, new AbortController().signal);
    });
  };

  fsTools(add, box);
  batchTools(add, box);

  const call = <T = unknown>(name: string, args: unknown): T => {
    const handler = handlers.get(name);
    assert.ok(handler, `未注册工具：${name}`);
    return handler(args) as T;
  };

  return {
    base,
    dataDir,
    box,
    roots,
    schemas,
    call,
    rootOf: (id: string) => roots.get(id)!,
  };
}

test("工具注册、JSON Schema 与 fs-tools 哈希并发保护", async (t) => {
  const h = createTestHarness(t);
  const root = h.rootOf("rwd");

  await t.test("所有批量与文件工具均成功生成 draft-7 JSON Schema", () => {
    for (const name of [
      "fs_read_file",
      "fs_write_file",
      "fs_edit_file",
      "fs_delete_file",
      "fs_move_file",
      "fs_read_batch",
      "fs_batch_edit",
      "patch_preview",
      "apply_patch",
    ]) {
      const js = h.schemas.get(name) as Record<string, unknown> | undefined;
      assert.ok(js, `缺少 JSON Schema：${name}`);
      assert.equal(js.type, "object");
      assert.equal(js.additionalProperties, false);
    }
    // 未知字段应被 strictObject 拒绝
    assert.throws(
      () => h.call("fs_read_batch", { projectId: "rwd", files: [{ path: "a" }], extra: 1 }),
      Denied,
    );
  });

  await t.test("fs_read_file 返回整文件 sha256，写工具支持 expectedHash", () => {
    const full = "第一行\n第二行\n第三行\n";
    const expected = sha256Hex(full);
    const wr = h.call<{ bytes: number; sha256: string }>("fs_write_file", {
      projectId: "rwd",
      path: "note.txt",
      content: full,
    });
    assert.equal(wr.sha256, expected);

    // 只读第 1 行，返回的 sha256 仍必须是整文件哈希
    const rd = h.call<{ content: string; truncated: boolean; sha256: string }>(
      "fs_read_file",
      { projectId: "rwd", path: "note.txt", startLine: 1, endLine: 1 },
    );
    assert.equal(rd.content, "第一行");
    assert.equal(rd.sha256, expected);

    // 传入错误 expectedHash 拒绝且不修改文件
    const wrongHash = "0".repeat(64);
    assert.throws(
      () =>
        h.call("fs_write_file", {
          projectId: "rwd",
          path: "note.txt",
          content: "覆盖失败",
          expectedHash: wrongHash,
        }),
      /哈希不匹配/,
    );
    assert.equal(fs.readFileSync(path.join(root, "note.txt"), "utf8"), full);

    // 新建文件传 expectedHash 且目标不存在时拒绝，且不创建父目录
    assert.throws(
      () =>
        h.call("fs_write_file", {
          projectId: "rwd",
          path: "no-dir/new.txt",
          content: "hello",
          createDirs: true,
          expectedHash: expected,
        }),
      /目标文件不存在/,
    );
    assert.equal(fs.existsSync(path.join(root, "no-dir")), false);

    // fs_edit_file 支持大小写不敏感 expectedHash
    const ed = h.call<{ bytes: number; sha256: string }>("fs_edit_file", {
      projectId: "rwd",
      path: "note.txt",
      oldText: "第二行",
      newText: "第二行（已改）",
      expectedHash: expected.toUpperCase(),
    });
    assert.equal(ed.sha256, sha256Hex("第一行\n第二行（已改）\n第三行\n"));

    // 过期的 expectedHash 在 fs_edit_file / fs_move_file / fs_delete_file 均被拒绝
    assert.throws(
      () =>
        h.call("fs_edit_file", {
          projectId: "rwd",
          path: "note.txt",
          oldText: "第一行",
          newText: "改",
          expectedHash: expected,
        }),
      /哈希不匹配/,
    );
    assert.throws(
      () =>
        h.call("fs_move_file", {
          projectId: "rwd",
          fromPath: "note.txt",
          toPath: "moved.txt",
          expectedHash: expected,
        }),
      /哈希不匹配/,
    );
    assert.throws(
      () =>
        h.call("fs_delete_file", {
          projectId: "rwd",
          path: "note.txt",
          expectedHash: expected,
        }),
      /哈希不匹配/,
    );

    // 正确哈希允许移动与删除
    h.call("fs_move_file", {
      projectId: "rwd",
      fromPath: "note.txt",
      toPath: "moved.txt",
      expectedHash: ed.sha256,
    });
    const del = h.call<{ deleted: boolean; backup: string }>("fs_delete_file", {
      projectId: "rwd",
      path: "moved.txt",
      expectedHash: ed.sha256,
    });
    assert.equal(del.deleted, true);
    assert.equal(fs.existsSync(path.join(root, "moved.txt")), false);
  });
});

test("fs_read_batch 批量读取、预算截断、错误处理与安全边界", async (t) => {
  const h = createTestHarness(t);
  const roRoot = h.rootOf("ro");
  fs.writeFileSync(path.join(roRoot, "a.txt"), "L1\nL2\nL3\n", "utf8");
  fs.writeFileSync(path.join(roRoot, "b.txt"), "中文内容\n第二行", "utf8");
  fs.writeFileSync(path.join(roRoot, "bin.dat"), Buffer.from([1, 0, 2, 3]));
  fs.writeFileSync(path.join(roRoot, ".env"), "SECRET=1", "utf8");

  await t.test("只读项目可批量读取并返回完整 sha256 与总字符预算截断", () => {
    const res = h.call<{
      files: {
        path: string;
        ok: boolean;
        content?: string;
        truncated?: boolean;
        sha256?: string;
        totalLines?: number;
        endLine?: number;
      }[];
      totalChars: number;
      truncated: boolean;
    }>("fs_read_batch", {
      projectId: "ro",
      files: [
        { path: "a.txt", startLine: 2, endLine: 3 },
        { path: "b.txt" },
      ],
      maxTotalChars: 7,
    });

    assert.equal(res.files.length, 2);
    assert.equal(res.files[0].ok, true);
    assert.equal(res.files[0].content, "L2\nL3");
    assert.equal(res.files[0].sha256, sha256Hex("L1\nL2\nL3\n"));
    assert.equal(res.files[0].totalLines, 4);
    assert.equal(res.files[0].endLine, 3);
    assert.equal(res.files[0].truncated, false);

    // 剩余预算 2 字符，截断 b.txt 内容但仍保留完整文件 sha256
    assert.equal(res.files[1].ok, true);
    assert.equal(res.files[1].content, "中文");
    assert.equal(res.files[1].truncated, true);
    assert.equal(res.files[1].sha256, sha256Hex("中文内容\n第二行"));
    assert.equal(res.totalChars, 7);
    assert.equal(res.truncated, true);
  });

  await t.test("continueOnError 行为与不可绕过的安全校验", () => {
    assert.throws(
      () =>
        h.call("fs_read_batch", {
          projectId: "ro",
          files: [{ path: "a.txt" }, { path: "missing.txt" }],
        }),
      Denied,
    );

    const partial = h.call<{
      files: { path: string; ok: boolean; error?: string }[];
    }>("fs_read_batch", {
      projectId: "ro",
      files: [
        { path: "a.txt" },
        { path: "missing.txt" },
        { path: "bin.dat" },
      ],
      continueOnError: true,
    });
    assert.equal(partial.files[0].ok, true);
    assert.equal(partial.files[1].ok, false);
    assert.equal(partial.files[2].ok, false);
    assert.match(partial.files[2].error!, /二进制/);

    // 即使 continueOnError=true，黑名单、路径穿越、无 fsRead 权限也必须立刻拒绝
    assert.throws(
      () =>
        h.call("fs_read_batch", {
          projectId: "ro",
          files: [{ path: "a.txt" }, { path: ".env" }],
          continueOnError: true,
        }),
      /黑名单/,
    );
    assert.throws(
      () =>
        h.call("fs_read_batch", {
          projectId: "ro",
          files: [{ path: "../outside.txt" }],
          continueOnError: true,
        }),
      /路径穿越/,
    );
    assert.throws(
      () =>
        h.call("fs_read_batch", {
          projectId: "wo",
          files: [{ path: "a.txt" }],
        }),
      /未授权：fsRead/,
    );
  });

  await t.test("文件数量上限与非法行号预检", () => {
    const tooMany = Array.from({ length: BATCH_LIMITS.maxReadFiles + 1 }, () => ({
      path: "a.txt",
    }));
    assert.throws(
      () => h.call("fs_read_batch", { projectId: "ro", files: tooMany }),
      Denied,
    );
    assert.throws(
      () =>
        h.call("fs_read_batch", {
          projectId: "ro",
          files: [{ path: "a.txt", startLine: 5, endLine: 2 }],
        }),
      /行号范围无效/,
    );
  });
});

test("fs_batch_edit 批量预检、按需权限、默认不删除与失败自动恢复", async (t) => {
  const h = createTestHarness(t);
  const rwRoot = h.rootOf("rw");
  const rwdRoot = h.rootOf("rwd");
  const roRoot = h.rootOf("ro");
  const woRoot = h.rootOf("wo");

  fs.writeFileSync(path.join(rwRoot, "a.ts"), "const a = 1;\nconst b = 1;\n", "utf8");
  fs.writeFileSync(path.join(rwRoot, "b.ts"), "export const x = 'old';\n", "utf8");
  fs.writeFileSync(path.join(roRoot, "only.txt"), "hello world\n", "utf8");

  await t.test("按需权限：只读项目可 dryRun 不可落盘；只写项目可纯 write 不可 edit", () => {
    const dry = h.call<{ applied: boolean; dryRun: boolean; files: { changed: boolean }[] }>(
      "fs_batch_edit",
      {
        projectId: "ro",
        dryRun: true,
        operations: [
          {
            action: "edit",
            path: "only.txt",
            edits: [{ oldText: "world", newText: "paseo" }],
          },
        ],
      },
    );
    assert.equal(dry.applied, false);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.files[0].changed, true);
    assert.equal(fs.readFileSync(path.join(roRoot, "only.txt"), "utf8"), "hello world\n");

    assert.throws(
      () =>
        h.call("fs_batch_edit", {
          projectId: "ro",
          operations: [
            {
              action: "edit",
              path: "only.txt",
              edits: [{ oldText: "world", newText: "paseo" }],
            },
          ],
        }),
      /未授权：fsWrite/,
    );

    // 只写不读项目：纯 write 无 expectedHash 允许
    h.call("fs_batch_edit", {
      projectId: "wo",
      operations: [
        { action: "write", path: "created.txt", content: "pure write\n" },
      ],
    });
    assert.equal(fs.readFileSync(path.join(woRoot, "created.txt"), "utf8"), "pure write\n");

    // 只写不读项目：edit 或带 expectedHash 需要 fsRead，应拒绝
    assert.throws(
      () =>
        h.call("fs_batch_edit", {
          projectId: "wo",
          operations: [
            {
              action: "edit",
              path: "created.txt",
              edits: [{ oldText: "pure", newText: "bad" }],
            },
          ],
        }),
      /未授权：fsRead/,
    );
  });

  await t.test("批量预检原子性：任意一项失败则零文件落盘", () => {
    const hashA = sha256Hex("const a = 1;\nconst b = 1;\n");
    const hashB = sha256Hex("export const x = 'old';\n");

    // 第 2 项上下文未匹配 -> 第 1 项不落盘
    assert.throws(
      () =>
        h.call("fs_batch_edit", {
          projectId: "rw",
          operations: [
            {
              action: "edit",
              path: "a.ts",
              expectedHash: hashA,
              edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }],
            },
            {
              action: "edit",
              path: "b.ts",
              expectedHash: hashB,
              edits: [{ oldText: "NOT_FOUND", newText: "x" }],
            },
          ],
        }),
      /未匹配/,
    );
    assert.equal(
      fs.readFileSync(path.join(rwRoot, "a.ts"), "utf8"),
      "const a = 1;\nconst b = 1;\n",
    );

    // 重复路径预检拒绝
    assert.throws(
      () =>
        h.call("fs_batch_edit", {
          projectId: "rw",
          operations: [
            { action: "write", path: "a.ts", content: "1" },
            { action: "write", path: "./a.ts", content: "2" },
          ],
        }),
      /重复路径/,
    );

    // overwrite=false 时目标存在预检拒绝
    assert.throws(
      () =>
        h.call("fs_batch_edit", {
          projectId: "rw",
          operations: [
            { action: "write", path: "a.ts", content: "x", overwrite: false },
          ],
        }),
      /禁止覆盖/,
    );

    // 正常混合批次：edit(多条含 replaceAll) + write(createDirs)
    const ok = h.call<{
      applied: boolean;
      summary: { created: number; modified: number; deleted: number };
    }>("fs_batch_edit", {
      projectId: "rw",
      operations: [
        {
          action: "edit",
          path: "a.ts",
          expectedHash: hashA,
          edits: [
            { oldText: "= 1;", newText: "= 10;", replaceAll: true },
            { oldText: "const b = 10;", newText: "const b = 20;" },
          ],
        },
        {
          action: "write",
          path: "sub/new.ts",
          content: "export const n = 1;\n",
          createDirs: true,
        },
      ],
    });
    assert.equal(ok.applied, true);
    assert.deepEqual(ok.summary, {
      filesChanged: 2,
      created: 1,
      modified: 1,
      deleted: 0,
      totalWriteBytes: Buffer.byteLength(
        "const a = 10;\nconst b = 20;\nexport const n = 1;\n",
      ),
    });
    assert.equal(
      fs.readFileSync(path.join(rwRoot, "a.ts"), "utf8"),
      "const a = 10;\nconst b = 20;\n",
    );
    assert.equal(
      fs.readFileSync(path.join(rwRoot, "sub/new.ts"), "utf8"),
      "export const n = 1;\n",
    );
  });

  await t.test("默认不删除 + 显式 allowDelete 需要 fsDelete 权限", () => {
    fs.writeFileSync(path.join(rwRoot, "del.txt"), "bye", "utf8");
    fs.writeFileSync(path.join(rwdRoot, "del.txt"), "bye", "utf8");

    // 未开启 allowDelete 直接拒绝
    assert.throws(
      () =>
        h.call("fs_batch_edit", {
          projectId: "rwd",
          operations: [{ action: "delete", path: "del.txt" }],
        }),
      /默认禁止删除/,
    );
    // 开启 allowDelete 但项目无 fsDelete 权限仍拒绝
    assert.throws(
      () =>
        h.call("fs_batch_edit", {
          projectId: "rw",
          allowDelete: true,
          operations: [{ action: "delete", path: "del.txt" }],
        }),
      /未授权：fsDelete/,
    );
    // 有权限且显式 allowDelete 时备份删除
    const res = h.call<{ files: { backup?: string }[] }>("fs_batch_edit", {
      projectId: "rwd",
      allowDelete: true,
      operations: [
        { action: "delete", path: "del.txt", expectedHash: sha256Hex("bye") },
      ],
    });
    assert.equal(fs.existsSync(path.join(rwdRoot, "del.txt")), false);
    assert.ok(res.files[0].backup);
    assert.equal(
      fs.readFileSync(path.join(h.dataDir, res.files[0].backup!), "utf8"),
      "bye",
    );
  });

  await t.test("写中并发变更触发失败自动恢复，且支持复用 transaction.rollback()", () => {
    const fileA = path.join(rwdRoot, "tx-a.txt");
    const fileC = path.join(rwdRoot, "tx-c.txt");
    const fileD = path.join(rwdRoot, "tx-d.txt");
    fs.writeFileSync(fileA, "orig-A\n", "utf8");
    fs.writeFileSync(fileC, "orig-C\n", "utf8");
    fs.writeFileSync(fileD, "orig-D\n", "utf8");

    const parsed = fsBatchEditSchema.parse({
      projectId: "rwd",
      allowDelete: true,
      operations: [
        { action: "write", path: "tx-a.txt", content: "new-A\n" },
        {
          action: "write",
          path: "created-dir/deep/tx-b.txt",
          content: "new-B\n",
          createDirs: true,
        },
        { action: "delete", path: "tx-c.txt" },
        { action: "write", path: "tx-d.txt", content: "new-D\n" },
      ],
    });

    // 在写入第 4 个文件 tx-d.txt 之前模拟外部进程并发篡改 tx-d.txt
    assert.throws(
      () =>
        runBatchEdit(h.box, parsed, {
          onBeforeApply: (change) => {
            if (change.path === "tx-d.txt") {
              fs.writeFileSync(fileD, "concurrent-D\n", "utf8");
            }
          },
        }),
      /已自动恢复/,
    );

    // 验证全部已落地文件与新建目录均已完整回滚
    assert.equal(fs.readFileSync(fileA, "utf8"), "orig-A\n");
    assert.equal(fs.existsSync(path.join(rwdRoot, "created-dir")), false);
    assert.equal(fs.readFileSync(fileC, "utf8"), "orig-C\n");
    assert.equal(fs.readFileSync(fileD, "utf8"), "concurrent-D\n");

    // 恢复 D 后正常提交，再验证供 apply_and_verify 复用的 transaction.rollback()
    fs.writeFileSync(fileD, "orig-D\n", "utf8");
    const { result, transaction } = runBatchEdit(h.box, parsed);
    assert.equal(result.applied, true);
    assert.equal(fs.readFileSync(fileA, "utf8"), "new-A\n");
    assert.equal(
      fs.readFileSync(path.join(rwdRoot, "created-dir/deep/tx-b.txt"), "utf8"),
      "new-B\n",
    );
    assert.equal(fs.existsSync(fileC), false);
    assert.equal(fs.readFileSync(fileD, "utf8"), "new-D\n");

    assert.ok(transaction);
    transaction.rollback();
    assert.equal(fs.readFileSync(fileA, "utf8"), "orig-A\n");
    assert.equal(fs.existsSync(path.join(rwdRoot, "created-dir")), false);
    assert.equal(fs.readFileSync(fileC, "utf8"), "orig-C\n");
    assert.equal(fs.readFileSync(fileD, "utf8"), "orig-D\n");
  });
});

test("patch_preview 与 apply_patch 标准统一 diff、边界情况与安全恢复", async (t) => {
  const h = createTestHarness(t);
  const roRoot = h.rootOf("ro");
  const rwdRoot = h.rootOf("rwd");
  const rwRoot = h.rootOf("rw");
  const woRoot = h.rootOf("wo");

  await t.test("真实 git diff 输出（含修改、新建、删除与中文引号路径）可完整预览与应用", () => {
    // 用独立临时 git 仓库生成真实 git diff，再应用到沙箱项目中
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" });

    git(rwdRoot, "init", "-b", "main");
    git(rwdRoot, "config", "user.email", "test@example.com");
    git(rwdRoot, "config", "user.name", "tester");

    const origMain = "line1\nline2\nline3\nline4\nline5\n";
    const origZh = "标题\n---\n旧内容\n";
    const origDel = "delete me\nline2\n";
    fs.writeFileSync(path.join(rwdRoot, "main.ts"), origMain, "utf8");
    fs.writeFileSync(path.join(rwdRoot, "中文 文件.md"), origZh, "utf8");
    fs.writeFileSync(path.join(rwdRoot, "obsolete.txt"), origDel, "utf8");
    git(rwdRoot, "add", ".");
    git(rwdRoot, "commit", "-m", "init");

    // 制造变更并导出真实 git diff
    fs.writeFileSync(
      path.join(rwdRoot, "main.ts"),
      "line1\nline2-edited\nline3\nline4\nline5-edited\nline6\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(rwdRoot, "中文 文件.md"),
      "标题\n---\n++ 新内容\n--- 保留横线\n",
      "utf8",
    );
    fs.mkdirSync(path.join(rwdRoot, "nested"), { recursive: true });
    fs.writeFileSync(
      path.join(rwdRoot, "nested/added.ts"),
      "export const ok = true;\n",
      "utf8",
    );
    fs.unlinkSync(path.join(rwdRoot, "obsolete.txt"));
    git(rwdRoot, "add", "nested/added.ts");
    const realPatch = git(rwdRoot, "diff", "HEAD");

    // 还原工作区到初始状态
    git(rwdRoot, "reset", "--hard", "HEAD");
    git(rwdRoot, "clean", "-fd");
    assert.equal(fs.existsSync(path.join(rwdRoot, "nested")), false);

    // 补丁包含删除文件：默认拒绝
    assert.throws(
      () => h.call("patch_preview", { projectId: "rwd", patch: realPatch }),
      /默认禁止删除/,
    );
    assert.throws(
      () => h.call("apply_patch", { projectId: "rwd", patch: realPatch }),
      /默认禁止删除/,
    );

    // 开启 allowDelete 预览（只读，不修改磁盘）
    const preview = h.call<{
      applied: boolean;
      dryRun: boolean;
      files: {
        path: string;
        action: string;
        beforeHash: string | null;
        afterHash: string | null;
        contentPreview?: string;
      }[];
      summary: { created: number; modified: number; deleted: number };
    }>("patch_preview", {
      projectId: "rwd",
      patch: realPatch,
      allowDelete: true,
      includeContent: true,
    });
    assert.equal(preview.applied, false);
    assert.equal(preview.dryRun, true);
    assert.deepEqual(
      {
        created: preview.summary.created,
        modified: preview.summary.modified,
        deleted: preview.summary.deleted,
      },
      { created: 1, modified: 2, deleted: 1 },
    );
    // 磁盘仍未变
    assert.equal(fs.readFileSync(path.join(rwdRoot, "main.ts"), "utf8"), origMain);
    assert.equal(fs.existsSync(path.join(rwdRoot, "nested/added.ts")), false);

    // 利用预览返回的 beforeHash 构造 expectedHashes，执行 apply_patch
    const expectedHashes: Record<string, string> = {};
    for (const f of preview.files) {
      if (f.beforeHash) expectedHashes[f.path] = f.beforeHash;
    }

    const applied = h.call<{
      applied: boolean;
      files: { path: string; action: string; backup?: string }[];
    }>("apply_patch", {
      projectId: "rwd",
      patch: realPatch,
      allowDelete: true,
      expectedHashes,
    });
    assert.equal(applied.applied, true);
    assert.equal(
      fs.readFileSync(path.join(rwdRoot, "main.ts"), "utf8"),
      "line1\nline2-edited\nline3\nline4\nline5-edited\nline6\n",
    );
    assert.equal(
      fs.readFileSync(path.join(rwdRoot, "中文 文件.md"), "utf8"),
      "标题\n---\n++ 新内容\n--- 保留横线\n",
    );
    assert.equal(
      fs.readFileSync(path.join(rwdRoot, "nested/added.ts"), "utf8"),
      "export const ok = true;\n",
    );
    assert.equal(fs.existsSync(path.join(rwdRoot, "obsolete.txt")), false);
    const delEntry = applied.files.find((f) => f.action === "delete");
    assert.ok(delEntry?.backup);
  });

  await t.test("只读权限预览、只写权限新建、CRLF 与无末尾换行处理、偏移匹配", () => {
    fs.writeFileSync(path.join(roRoot, "crlf.txt"), "a\r\nb\r\nc", "utf8");
    const patch = [
      "--- a/crlf.txt",
      "+++ b/crlf.txt",
      "@@ -2,2 +2,2 @@",
      " b",
      "-c",
      "\\ No newline at end of file",
      "+c-next",
      "",
    ].join("\n");

    // 只读项目可调用 patch_preview，无需 fsWrite
    const pre = h.call<{
      files: { afterHash: string; contentPreview?: string }[];
    }>("patch_preview", {
      projectId: "ro",
      patch,
      includeContent: true,
    });
    assert.equal(pre.files[0].contentPreview, "a\r\nb\r\nc-next\r\n");
    assert.equal(pre.files[0].afterHash, sha256Hex("a\r\nb\r\nc-next\r\n"));

    // 只读项目不可 apply_patch
    assert.throws(
      () => h.call("apply_patch", { projectId: "ro", patch }),
      /未授权：fsWrite/,
    );

    // 只写不读项目：纯新建文件补丁允许，修改已有文件补丁拒绝
    const createPatch = [
      "--- /dev/null",
      "+++ b/wo-new.txt",
      "@@ -0,0 +1,2 @@",
      "+first",
      "+second",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    h.call("apply_patch", { projectId: "wo", patch: createPatch });
    assert.equal(fs.readFileSync(path.join(woRoot, "wo-new.txt"), "utf8"), "first\nsecond");

    const modifyWoPatch = [
      "--- a/wo-new.txt",
      "+++ b/wo-new.txt",
      "@@ -1 +1 @@",
      "-first",
      "+FIRST",
      "",
    ].join("\n");
    assert.throws(
      () => h.call("apply_patch", { projectId: "wo", patch: modifyWoPatch }),
      /未授权：fsRead/,
    );

    // 行号偏移自动唯一定位与多处歧义拒绝
    fs.writeFileSync(
      path.join(rwRoot, "offset.txt"),
      "hdr1\nhdr2\nhdr3\nkeep\ntarget\nend\n",
      "utf8",
    );
    const offsetPatch = [
      "--- offset.txt",
      "+++ offset.txt",
      "@@ -1,3 +1,3 @@",
      " keep",
      "-target",
      "+TARGET",
      " end",
      "",
    ].join("\n");
    const offsetRes = h.call<{ files: { offsetLines: number[] }[] }>(
      "apply_patch",
      { projectId: "rw", patch: offsetPatch },
    );
    assert.deepEqual(offsetRes.files[0].offsetLines, [3]);
    assert.equal(
      fs.readFileSync(path.join(rwRoot, "offset.txt"), "utf8"),
      "hdr1\nhdr2\nhdr3\nkeep\nTARGET\nend\n",
    );

    // 多处重复上下文造成歧义必须拒绝
    fs.writeFileSync(path.join(rwRoot, "ambig.txt"), "x\ny\nx\ny\n", "utf8");
    const ambigPatch = [
      "--- a/ambig.txt",
      "+++ b/ambig.txt",
      "@@ -10,2 +10,2 @@",
      " x",
      "-y",
      "+z",
      "",
    ].join("\n");
    assert.throws(
      () => h.call("apply_patch", { projectId: "rw", patch: ambigPatch }),
      /歧义/,
    );
  });

  await t.test("apply_patch 并发失败自动恢复与 rollback() 复用", () => {
    const f1 = path.join(rwRoot, "p1.txt");
    const f2 = path.join(rwRoot, "p2.txt");
    fs.writeFileSync(f1, "one\n", "utf8");
    fs.writeFileSync(f2, "two\n", "utf8");

    const patch = [
      "--- a/p1.txt",
      "+++ b/p1.txt",
      "@@ -1 +1 @@",
      "-one",
      "+ONE",
      "--- /dev/null",
      "+++ b/pdir/pnew.txt",
      "@@ -0,0 +1 @@",
      "+NEW",
      "--- a/p2.txt",
      "+++ b/p2.txt",
      "@@ -1 +1 @@",
      "-two",
      "+TWO",
      "",
    ].join("\n");

    const parsed = applyPatchSchema.parse({
      projectId: "rw",
      patch,
      expectedHashes: {
        "p1.txt": sha256Hex("one\n"),
        "p2.txt": sha256Hex("two\n"),
      },
    });

    // 写 p2.txt 前模拟外部修改 -> 自动回滚 p1.txt 和 pdir/pnew.txt 及 pdir 目录
    assert.throws(
      () =>
        applyUnifiedPatch(h.box, parsed, {
          onBeforeApply: (c) => {
            if (c.path === "p2.txt") {
              fs.writeFileSync(f2, "changed-outside\n", "utf8");
            }
          },
        }),
      /已自动恢复/,
    );
    assert.equal(fs.readFileSync(f1, "utf8"), "one\n");
    assert.equal(fs.existsSync(path.join(rwRoot, "pdir")), false);

    // 恢复 p2 后成功应用，再验证 transaction.rollback()
    fs.writeFileSync(f2, "two\n", "utf8");
    const { result, transaction } = applyUnifiedPatch(h.box, parsed);
    assert.equal(result.applied, true);
    assert.equal(fs.readFileSync(f1, "utf8"), "ONE\n");
    assert.equal(fs.readFileSync(path.join(rwRoot, "pdir/pnew.txt"), "utf8"), "NEW\n");
    assert.equal(fs.readFileSync(f2, "utf8"), "TWO\n");

    transaction.rollback();
    assert.equal(fs.readFileSync(f1, "utf8"), "one\n");
    assert.equal(fs.existsSync(path.join(rwRoot, "pdir")), false);
    assert.equal(fs.readFileSync(f2, "utf8"), "two\n");
  });

  await t.test("安全路径校验、黑名单、符号链接与非法补丁拒绝", () => {
    const outside = path.join(h.base, "escape.txt");
    fs.writeFileSync(outside, "outside\n", "utf8");
    fs.symlinkSync(outside, path.join(rwRoot, "link.txt"));

    const badPatches: [string, RegExp][] = [
      [
        "--- /dev/null\n+++ b/../escape.txt\n@@ -0,0 +1 @@\n+x\n",
        /路径无效/,
      ],
      [
        "--- /dev/null\n+++ /etc/passwd\n@@ -0,0 +1 @@\n+x\n",
        /绝对路径/,
      ],
      [
        "--- /dev/null\n+++ b/.env.local\n@@ -0,0 +1 @@\n+x\n",
        /黑名单/,
      ],
      [
        "--- a/link.txt\n+++ b/link.txt\n@@ -1 +1 @@\n-outside\n+hack\n",
        /符号链接/,
      ],
      [
        "diff --git a/a.bin b/a.bin\nBinary files a/a.bin and b/a.bin differ\n",
        /二进制补丁/,
      ],
      [
        "diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n",
        /重命名补丁/,
      ],
      [
        "--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n only one line\n",
        /行数不足/,
      ],
    ];

    for (const [bad, pattern] of badPatches) {
      assert.throws(
        () => h.call("apply_patch", { projectId: "rw", patch: bad }),
        pattern,
      );
    }

    // strip 参数剥离自定义前缀
    const parsed = parseUnifiedDiff(
      "--- prefix1/prefix2/hello.txt\n+++ prefix1/prefix2/hello.txt\n@@ -1 +1 @@\n-a\n+b\n",
      { strip: 2 },
    );
    assert.equal(parsed[0].path, "hello.txt");
  });

  await t.test("数量体积限制与 expectedHashes 不匹配预检", () => {
    fs.writeFileSync(path.join(rwRoot, "limit.txt"), "hello\n", "utf8");
    const huge = "a".repeat(2 * 1024 * 1024);

    // 5 个 2 MiB 写入超过 8 MiB 总写入上限
    assert.throws(
      () =>
        h.call("fs_batch_edit", {
          projectId: "rw",
          operations: Array.from({ length: 5 }, (_, idx) => ({
            action: "write",
            path: `big-${idx}.txt`,
            content: huge,
          })),
        }),
      /超过 8 MiB/,
    );
    assert.equal(fs.existsSync(path.join(rwRoot, "big-0.txt")), false);

    // 总子操作数超过 200 限制（5 个文件 * 41 条编辑 = 205）
    assert.throws(
      () =>
        h.call("fs_batch_edit", {
          projectId: "rw",
          operations: Array.from({ length: 5 }, (_, idx) => ({
            action: "edit",
            path: `f-${idx}.txt`,
            edits: Array.from({ length: 41 }, () => ({
              oldText: "a",
              newText: "b",
            })),
          })),
        }),
      /最多包含 200/,
    );

    // apply_patch / patch_preview 中 expectedHashes 不匹配在预检拒绝
    const patch = "--- a/limit.txt\n+++ b/limit.txt\n@@ -1 +1 @@\n-hello\n+world\n";
    assert.throws(
      () =>
        h.call("patch_preview", {
          projectId: "rw",
          patch,
          expectedHashes: { "limit.txt": "f".repeat(64) },
        }),
      /哈希不匹配/,
    );
    assert.throws(
      () =>
        h.call("apply_patch", {
          projectId: "rw",
          patch,
          expectedHashes: { "limit.txt": "f".repeat(64) },
        }),
      /哈希不匹配/,
    );
    assert.equal(fs.readFileSync(path.join(rwRoot, "limit.txt"), "utf8"), "hello\n");
  });
});
