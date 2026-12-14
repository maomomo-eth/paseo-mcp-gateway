import { execFile } from "node:child_process";
import { snapshotIdSchema, type SnapshotContext } from "../../shared/web2-types";
import { SnapshotStore } from "../snapshot-store";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { idSchema } from "../../shared/types";
import type { Register } from "../mcp-server";
import type { GatewayMetrics } from "../metrics";
import { Denied, type Sandbox } from "../sandbox";
import type { Tasks } from "../tasks";
import { locationSchema, readUtf8File, sha256Schema } from "./fs-tools";

const execFileAsync = promisify(execFile);

const refSchema = z
  .string()
  .max(180)
  .regex(/^[\w][\w./-]*$/)
  .refine((s) => !s.includes("..") && !s.includes("//"));

const packTarget = z.strictObject({
  projectId: idSchema,
  workspaceId: idSchema.optional(),
  taskId: idSchema.optional().describe("绑定任务以自动解析工作树、基线与增量变更文件"),
  sinceSnapshotId: snapshotIdSchema.optional().describe("基于上次快照 ID 仅返回发生变化的文件"),
  sinceBaseline: z.boolean().optional().describe("按任务基线或 baseRef 自动筛选变更文件"),
  baseRef: refSchema.optional().describe("配合 sinceBaseline 使用的基准提交或分支"),
  createSnapshot: z.boolean().optional().describe("为本次读取的文件生成快照 ID 供下次增量续读"),
  includeDiff: z.boolean().optional().describe("附带自基线或未提交变更的精简差异"),
  maxChars: z.int().positive().max(200000).optional().describe("当前目标的字符预算上限"),
  fileCursor: z.int().nonnegative().default(0).describe("续读文件列表时的起始索引"),
  files: z.array(z.strictObject({
    path: locationSchema,
    knownHash: sha256Schema.optional().describe("已有完整内容时传入，未变则省略正文"),
    offset: z.int().nonnegative().default(0),
    length: z.int().positive().max(64000).default(8000),
  })).max(30).default([]),
  directory: locationSchema.optional(),
  git: z.enum(["status", "review"]).optional(),
});

async function discoverBaselineFiles(
  box: Sandbox,
  projectId: string,
  baseRef: string | null,
  includeDiff: boolean,
  diffBudget: number,
): Promise<{
  files: string[];
  discoveredFileCount: number;
  filesTruncated: boolean;
  diff?: string;
  diffTruncated?: boolean;
}> {
  try {
    const { cwd, gitDir } = box.gitRepository(projectId, "gitRead");
    const runGit = async (args: string[]) => {
      const { stdout } = await execFileAsync(
        "git",
        [
          "--no-pager",
          "--literal-pathspecs",
          "--git-dir=" + gitDir,
          "--work-tree=" + cwd,
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.quotepath=false",
          "-c",
          "submodule.recurse=false",
          ...args,
        ],
        {
          cwd,
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            LANG: "C.UTF-8",
            GIT_TERMINAL_PROMPT: "0",
            GIT_OPTIONAL_LOCKS: "0",
          },
        },
      );
      return stdout;
    };

    const visible = (rel: string): boolean => {
      try {
        const abs = box.validatePath(projectId, rel, "fsRead");
        return path.relative(cwd, abs).split(path.sep).join("/") === rel;
      } catch {
        return false;
      }
    };

    const found = new Set<string>();
    const statusOut = await runGit([
      "status", "--porcelain=v1", "-z", "--no-renames", "-uall", "--ignore-submodules=all",
    ]);
    for (const line of statusOut.split("\0").filter(Boolean)) {
      const name = line.slice(3);
      if (visible(name)) found.add(name);
    }

    if (baseRef) {
      try {
        const diffNames = await runGit([
          "diff", "--name-only", "--no-renames", "-z", baseRef,
        ]);
        for (const name of diffNames.split("\0").filter(Boolean)) {
          if (visible(name)) found.add(name);
        }
      } catch {
        // 基线不可用时退回工作区变更列表
      }
    }

    const discoveredFileCount = found.size;
    const filesTruncated = discoveredFileCount > 30;
    const files = [...found].slice(0, 30);
    if (!includeDiff || files.length === 0 || diffBudget <= 0) {
      return { files, discoveredFileCount, filesTruncated };
    }

    let diffText = "";
    try {
      const args = baseRef
        ? ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", baseRef, "--", ...files]
        : ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--", ...files];
      diffText = await runGit(args);
    } catch {
      diffText = "";
    }
    const diffTruncated = diffText.length > diffBudget;
    return {
      files,
      discoveredFileCount,
      filesTruncated,
      diff: diffText.slice(0, diffBudget),
      diffTruncated,
    };
  } catch {
    return { files: [], discoveredFileCount: 0, filesTruncated: false };
  }
}

export interface ContextToolsOptions {
  tasks?: Tasks;
  snapshotStore?: SnapshotStore;
  metrics?: GatewayMetrics;
  subjectKey?: () => string | undefined;
}

export function contextTools(
  add: Register,
  box: Sandbox,
  read: (name: string, args: unknown, signal: AbortSignal) => unknown,
  options: ContextToolsOptions = {},
) {
  const snapshotStore = options.snapshotStore ?? new SnapshotStore();

  add("context_pack", "一次汇总多个项目或工作树的目录、增量文件及 Git 状态或差异。支持按任务、快照或基线增量读取并用 nextOffset/nextFileIndex 续读。", {
    targets: z.array(packTarget).min(1).max(10),
  }, async ({ targets }, signal) => {
    let bytes = 32 * 1024 * 1024;
    let totalChars = 200000;
    const results = [];

    for (const target of targets) {
      if (signal.aborted) throw new Denied("请求已取消");
      const {
        projectId,
        taskId,
        sinceSnapshotId,
        sinceBaseline,
        baseRef,
        createSnapshot,
        includeDiff,
        maxChars,
        fileCursor,
        files: explicitFiles,
        directory,
        git,
      } = target;

      const resolvedWorkspaceId =
        options.tasks && taskId
          ? options.tasks.resolve(projectId, taskId, target.workspaceId)
          : target.workspaceId;
      const taskView =
        options.tasks && taskId ? options.tasks.getTask(projectId, taskId) : undefined;
      const scope = { projectId, workspaceId: resolvedWorkspaceId };

      const entries = directory === undefined ? undefined :
        await read("fs_list_dir", { ...scope, path: directory }, signal);
      const changes = git
        ? await read(git === "review" ? "git_review" : "git_status", scope, signal)
        : undefined;

      const targetBudgetInit = Math.min(totalChars, maxChars ?? totalChars);
      let targetChars = targetBudgetInit;
      let diffPayload: { diff?: string; diffTruncated?: boolean } = {};
      let candidateFiles = [...explicitFiles];

      const packResult = await box.inWorkspace(projectId, resolvedWorkspaceId, async () => {
        box.project(projectId, "fsRead");
        const rootPath = box.workspaceRoot(projectId);
        const snapCtx: SnapshotContext = {
          projectId,
          rootPath,
          ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
          ...(taskId ? { taskId } : {}),
          ...(options.subjectKey?.() ? { subjectKey: options.subjectKey() } : {}),
        };

        let snapshotHashes: Record<string, string> = {};
        if (sinceSnapshotId) {
          snapshotHashes = snapshotStore.resolveHashes(sinceSnapshotId, snapCtx);
        }

        let discoveredFileCount: number | undefined;
        let baselineTruncated = false;

        if (sinceBaseline || (taskView && candidateFiles.length === 0)) {
          const effectiveBase = baseRef ?? taskView?.baseline ?? null;
          const discovered = await discoverBaselineFiles(
            box,
            projectId,
            effectiveBase,
            !!includeDiff,
            Math.min(16000, Math.floor(targetChars / 4)),
          );
          if (discovered.diff !== undefined) {
            diffPayload = {
              diff: discovered.diff,
              diffTruncated: discovered.diffTruncated,
            };
            targetChars = Math.max(0, targetChars - discovered.diff.length);
            totalChars = Math.max(0, totalChars - discovered.diff.length);
          }
          const existingSet = new Set<string>();
          for (const f of candidateFiles) {
            try {
              const abs = box.validatePath(projectId, f.path, "fsRead");
              existingSet.add(path.relative(rootPath, abs).split(path.sep).join("/"));
            } catch {
              existingSet.add(f.path);
            }
          }
          const mergedSet = new Set<string>([
            ...discovered.files,
            ...(taskView?.changedFiles ?? []),
          ]);
          discoveredFileCount = Math.max(discovered.discoveredFileCount, mergedSet.size);
          if (discovered.filesTruncated) baselineTruncated = true;
          for (const p of mergedSet) {
            if (existingSet.has(p)) continue;
            if (candidateFiles.length >= 30) {
              baselineTruncated = true;
              break;
            }
            existingSet.add(p);
            candidateFiles.push({ path: p, offset: 0, length: 8000 });
          }
        }

        const pages = [];
        const currentHashes: Record<string, string> = {};
        let nextFileIndex: number | undefined;
        let budgetExhausted = false;

        for (let i = fileCursor; i < candidateFiles.length; i++) {
          const { path: filePath, knownHash, offset, length } = candidateFiles[i];
          let dest: string;
          try {
            dest = box.validatePath(projectId, filePath, "fsRead");
          } catch (err) {
            if (sinceBaseline || taskView) continue;
            throw err;
          }
          const relPath = path.relative(rootPath, dest).split(path.sep).join("/");
          let file: ReturnType<typeof readUtf8File>;
          try {
            file = readUtf8File(dest, Math.min(bytes, 2 * 1024 * 1024));
          } catch (err) {
            if (sinceBaseline || taskView) continue;
            throw err;
          }
          bytes -= file.bytes;
          options.metrics?.recordFileReads(1);
          currentHashes[relPath] = file.sha256;

          const effectiveKnownHash = knownHash ?? snapshotHashes[relPath];
          const info = { path: relPath, sha256: file.sha256, size: file.text.length };
          if (effectiveKnownHash !== undefined) {
            const hit = effectiveKnownHash.toLowerCase() === file.sha256;
            options.metrics?.recordSnapshotLookup(hit);
            if (hit) {
              pages.push({ ...info, unchanged: true });
              continue;
            }
          }

          if (targetChars <= 0 || totalChars <= 0) {
            nextFileIndex = i;
            budgetExhausted = true;
            break;
          }

          const sliceLen = Math.min(targetChars, totalChars, length);
          const content = file.text.slice(offset, offset + sliceLen);
          targetChars -= content.length;
          totalChars -= content.length;
          const end = offset + content.length;
          pages.push({
            ...info,
            content,
            nextOffset: end < file.text.length ? end : undefined,
          });
        }

        let snapshot: { snapshotId: string; expiresAt: number } | undefined;
        if (createSnapshot && Object.keys(currentHashes).length > 0) {
          snapshot = snapshotStore.create(snapCtx, currentHashes);
        }

        return {
          pages,
          snapshot,
          nextFileIndex,
          budgetExhausted,
          discoveredFileCount,
          baselineTruncated,
        };
      });

      const isTruncated =
        packResult.nextFileIndex !== undefined || packResult.baselineTruncated;
      results.push({
        ...scope,
        ...(taskId ? { taskId } : {}),
        entries,
        changes,
        files: packResult.pages,
        ...(diffPayload.diff !== undefined ? { diff: diffPayload.diff, diffTruncated: diffPayload.diffTruncated } : {}),
        ...(packResult.snapshot ? { snapshotId: packResult.snapshot.snapshotId, snapshotExpiresAt: packResult.snapshot.expiresAt } : {}),
        ...(packResult.discoveredFileCount !== undefined ? { discoveredFileCount: packResult.discoveredFileCount } : {}),
        ...(packResult.nextFileIndex !== undefined ? { nextFileIndex: packResult.nextFileIndex } : {}),
        ...(isTruncated ? { truncated: true } : {}),
      });
      if (JSON.stringify(results).length > 500000)
        throw new Denied("上下文过大，请减少文件或使用 Git 状态摘要");
    }
    return results;
  });
}
