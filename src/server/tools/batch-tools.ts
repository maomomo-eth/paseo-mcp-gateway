import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { idSchema, type Permission } from "../../shared/types";
import { Sandbox, Denied, existing } from "../sandbox";
import type { Register } from "../mcp-server";
import {
  MAX_FILE_BYTES,
  locationSchema,
  sha256Schema,
  sha256Hex,
  normalizeSha256,
  readRawFile,
  readUtf8File,
  writeRawFile,
  writeUtf8File,
} from "./fs-tools";

// 批量读写与补丁操作的数量与体积限制
export const BATCH_LIMITS = {
  maxReadFiles: 50,
  maxReadTotalChars: 200_000,
  defaultPerFileChars: 64_000,
  maxEditFiles: 50,
  maxEditsPerFile: 50,
  maxTotalEdits: 200,
  maxPatchBytes: MAX_FILE_BYTES,
  maxPatchHunks: 500,
  maxTotalWriteBytes: 8 * 1024 * 1024,
  maxPreviewChars: 120_000,
  maxHunkSearchDistance: 50,
} as const;

// ==================== Schema 导出（供 batchTools 与 apply_and_verify 复用） ====================

export const readBatchItemSchema = z.strictObject({
  path: locationSchema,
  startLine: z.int().positive().default(1),
  endLine: z.int().positive().optional(),
});

export const fsReadBatchShape = {
  projectId: idSchema,
  files: z.array(readBatchItemSchema).min(1).max(BATCH_LIMITS.maxReadFiles),
  maxCharsPerFile: z
    .int()
    .min(1)
    .max(BATCH_LIMITS.defaultPerFileChars)
    .default(BATCH_LIMITS.defaultPerFileChars),
  maxTotalChars: z
    .int()
    .min(1)
    .max(BATCH_LIMITS.maxReadTotalChars)
    .default(BATCH_LIMITS.maxReadTotalChars),
  continueOnError: z.boolean().default(false),
};
export const fsReadBatchSchema = z.strictObject(fsReadBatchShape);
export type FsReadBatchInput = z.output<typeof fsReadBatchSchema>;

export const batchTextEditSchema = z.strictObject({
  oldText: z.string().min(1).max(MAX_FILE_BYTES),
  newText: z.string().max(MAX_FILE_BYTES),
  replaceAll: z.boolean().default(false),
});

export const batchEditOpSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("edit"),
    path: locationSchema,
    expectedHash: sha256Schema.optional(),
    edits: z
      .array(batchTextEditSchema)
      .min(1)
      .max(BATCH_LIMITS.maxEditsPerFile),
  }),
  z.strictObject({
    action: z.literal("write"),
    path: locationSchema,
    content: z.string().max(MAX_FILE_BYTES),
    createDirs: z.boolean().default(false),
    overwrite: z.boolean().default(true),
    expectedHash: sha256Schema.optional(),
  }),
  z.strictObject({
    action: z.literal("delete"),
    path: locationSchema,
    expectedHash: sha256Schema.optional(),
  }),
]);
export type BatchEditOperation = z.output<typeof batchEditOpSchema>;

export const fsBatchEditShape = {
  projectId: idSchema,
  operations: z
    .array(batchEditOpSchema)
    .min(1)
    .max(BATCH_LIMITS.maxEditFiles),
  allowDelete: z.boolean().default(false),
  dryRun: z.boolean().default(false),
};
export const fsBatchEditSchema = z.strictObject(fsBatchEditShape);
export type FsBatchEditInput = z.output<typeof fsBatchEditSchema>;

export const expectedHashesSchema = z
  .record(locationSchema, sha256Schema)
  .refine((obj) => Object.keys(obj).length <= BATCH_LIMITS.maxEditFiles, {
    message: `expectedHashes 最多包含 ${BATCH_LIMITS.maxEditFiles} 项`,
  });

export const patchInputShape = {
  projectId: idSchema,
  patch: z.string().min(1).max(BATCH_LIMITS.maxPatchBytes),
  strip: z.int().min(0).max(5).optional(),
  createDirs: z.boolean().default(true),
  allowDelete: z.boolean().default(false),
  expectedHashes: expectedHashesSchema.optional(),
};

export const patchPreviewShape = {
  ...patchInputShape,
  includeContent: z.boolean().default(false),
};
export const patchPreviewSchema = z.strictObject(patchPreviewShape);
export type PatchPreviewInput = z.output<typeof patchPreviewSchema>;

export const applyPatchShape = {
  ...patchInputShape,
};
export const applyPatchSchema = z.strictObject(applyPatchShape);
export type ApplyPatchInput = z.output<typeof applyPatchSchema>;

// ==================== 类型定义 ====================

export interface ReadBatchEntryOk {
  path: string;
  ok: true;
  content: string;
  truncated: boolean;
  sha256: string;
  bytes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
}

export interface ReadBatchEntryError {
  path: string;
  ok: false;
  error: string;
}

export type ReadBatchEntry = ReadBatchEntryOk | ReadBatchEntryError;

export interface ReadBatchResult {
  files: ReadBatchEntry[];
  totalChars: number;
  truncated: boolean;
}

export type PlannedAction = "create" | "modify" | "delete";

export interface PlannedFileChange {
  path: string;
  absPath: string;
  action: PlannedAction;
  createDirs: boolean;
  existed: boolean;
  beforeHash: string | null;
  afterHash: string | null;
  beforeBytes: number;
  afterBytes: number;
  beforeMode?: number;
  nextContent?: string;
  // 用于额外回滚快照（若预检时未读取内容，落盘前会自动补充读取）
  beforeRaw?: Buffer;
}

export interface CommitHooks {
  onBeforeApply?: (change: PlannedFileChange, index: number) => void;
}

export interface CommittedTransaction {
  backups: Map<string, string>;
  rollback: () => void;
}

export interface HunkLine {
  type: "context" | "remove" | "add";
  text: string;
}

export interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: HunkLine[];
  oldNoNewline: boolean;
  newNoNewline: boolean;
}

export interface ParsedFilePatch {
  path: string;
  kind: PlannedAction;
  hunks: ParsedHunk[];
  addedLines: number;
  removedLines: number;
}

export interface BatchEditFileSummary {
  path: string;
  action: "edit" | "write" | "delete";
  change: PlannedAction;
  beforeHash: string | null;
  afterHash: string | null;
  beforeBytes: number;
  afterBytes: number;
  changed: boolean;
  replacements?: number;
  backup?: string;
}

export interface BatchEditResult {
  applied: boolean;
  dryRun: boolean;
  files: BatchEditFileSummary[];
  summary: {
    filesChanged: number;
    created: number;
    modified: number;
    deleted: number;
    totalWriteBytes: number;
  };
}

export interface PatchFileSummary {
  path: string;
  action: PlannedAction;
  hunks: number;
  addedLines: number;
  removedLines: number;
  beforeHash: string | null;
  afterHash: string | null;
  beforeBytes: number;
  afterBytes: number;
  offsetLines: number[];
  contentPreview?: string;
  previewTruncated?: boolean;
  backup?: string;
}

export interface PatchResult {
  applied: boolean;
  dryRun: boolean;
  files: PatchFileSummary[];
  summary: {
    filesChanged: number;
    created: number;
    modified: number;
    deleted: number;
    addedLines: number;
    removedLines: number;
    totalWriteBytes: number;
  };
}

// ==================== 内部工具函数 ====================

function toPosixRelative(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

function validateFileTarget(
  box: Sandbox,
  projectId: string,
  inputPath: string,
  permissions: Permission[],
): { abs: string; rel: string; root: string } {
  let abs = "";
  let root = "";
  for (const perm of permissions) {
    const p = box.project(projectId, perm);
    root = p.rootPath;
    abs = box.validatePath(projectId, inputPath, perm);
  }
  if (!abs || abs === root) throw new Denied(`需要具体文件路径：${inputPath}`);
  const st = existing(abs);
  if (st?.isDirectory()) throw new Denied(`目标路径是目录而非文件：${inputPath}`);
  return { abs, rel: toPosixRelative(root, abs), root };
}

function checkParentDirectory(
  root: string,
  absPath: string,
  relPath: string,
  createDirs: boolean,
) {
  const dir = path.dirname(absPath);
  if (dir === root) return;
  const st = existing(dir);
  if (st) {
    if (!st.isDirectory()) throw new Denied(`父路径不是目录：${relPath}`);
    return;
  }
  if (!createDirs) throw new Denied(`父目录不存在：${relPath}`);
  // 检查从根目录到父目录的路径中是否存在同名普通文件
  let cur = root;
  for (const seg of path.relative(root, dir).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    const segStat = existing(cur);
    if (segStat && !segStat.isDirectory())
      throw new Denied(`父路径不是目录：${relPath}`);
  }
}

// 逐级校验并创建缺失父目录，返回本次新建的目录列表用于失败时清理。
function ensureParentDirs(
  box: Sandbox,
  projectId: string,
  absTarget: string,
  permission: Permission,
): string[] {
  const root = box.project(projectId, permission).rootPath;
  const targetDir = path.dirname(absTarget);
  if (targetDir === root) return [];
  const created: string[] = [];
  let cur = root;
  for (const seg of path
    .relative(root, targetDir)
    .split(path.sep)
    .filter(Boolean)) {
    cur = path.join(cur, seg);
    box.validatePath(projectId, cur, permission);
    const st = existing(cur);
    if (st) {
      if (!st.isDirectory()) throw new Denied("父路径不是有效目录");
      continue;
    }
    fs.mkdirSync(cur, { mode: 0o755 });
    created.push(cur);
  }
  return created;
}

function cleanupEmptyDirs(dirs: string[]) {
  for (let i = dirs.length - 1; i >= 0; i--) {
    try {
      fs.rmdirSync(dirs[i]);
    } catch {
      // 目录非空或已被删除时忽略
    }
  }
}

// ==================== 事务落地与失败自动恢复（可供 apply_and_verify 复用） ====================

interface AppliedRecord {
  change: PlannedFileChange;
  createdDirs: string[];
  backupAbs?: string;
}

export function commitPlannedChanges(
  box: Sandbox,
  projectId: string,
  changes: PlannedFileChange[],
  hooks?: CommitHooks,
): CommittedTransaction {
  // 阶段一：为所有将被覆写/删除但尚未持有原始字节快照的已有文件补齐内存快照
  const snapshots = new Map<
    string,
    { raw: Buffer; hash: string; mode: number }
  >();
  for (const change of changes) {
    if (!change.existed) continue;
    if (change.beforeRaw && change.beforeHash) {
      snapshots.set(change.absPath, {
        raw: change.beforeRaw,
        hash: change.beforeHash,
        mode: change.beforeMode ?? 0o600,
      });
      continue;
    }
    const rawInfo = readRawFile(change.absPath);
    if (change.beforeHash && rawInfo.sha256 !== change.beforeHash) {
      throw new Denied(`文件在写入前发生并发变更：${change.path}`);
    }
    snapshots.set(change.absPath, {
      raw: rawInfo.data,
      hash: rawInfo.sha256,
      mode: rawInfo.mode,
    });
  }

  const applied: AppliedRecord[] = [];
  const backups = new Map<string, string>();

  const rollback = () => {
    const failures: string[] = [];
    for (let i = applied.length - 1; i >= 0; i--) {
      const rec = applied[i];
      const { change, createdDirs, backupAbs } = rec;
      try {
        const perm = change.action === "delete" ? "fsDelete" : "fsWrite";
        const target = box.validatePath(projectId, change.path, perm);
        if (target !== change.absPath || (change.action === "delete"
          ? existing(target) !== undefined
          : readRawFile(target).sha256 !== change.afterHash))
          throw new Denied("文件在回滚前被其他操作修改");
        if (change.action === "create") {
          if (existing(change.absPath)?.isFile()) {
            fs.unlinkSync(change.absPath);
          }
        } else if (change.action === "modify") {
          const snap = snapshots.get(change.absPath);
          if (!snap) throw new Error("缺少原始快照");
          writeRawFile(change.absPath, snap.raw, { mode: snap.mode });
        } else if (change.action === "delete") {
          const snap = snapshots.get(change.absPath);
          if (snap) {
            writeRawFile(change.absPath, snap.raw, { mode: snap.mode });
          } else if (backupAbs && existing(backupAbs)?.isFile()) {
            const data = fs.readFileSync(backupAbs);
            writeRawFile(change.absPath, data, {
              mode: change.beforeMode ?? 0o600,
            });
          } else {
            throw new Error("缺少删除前备份");
          }
        }
        cleanupEmptyDirs(createdDirs);
      } catch {
        failures.push(change.path);
      }
    }
    if (failures.length > 0) {
      throw new Denied(`自动恢复部分失败：${failures.join(", ")}`);
    }
  };

  // 阶段二：顺序落地，每次落盘前执行二次路径与并发哈希保护
  try {
    for (let i = 0; i < changes.length; i++) {
      const change = changes[i];
      hooks?.onBeforeApply?.(change, i);

      const requiredPerm: Permission =
        change.action === "delete" ? "fsDelete" : "fsWrite";
      const verifiedAbs = box.validatePath(projectId, change.path, requiredPerm);
      if (verifiedAbs !== change.absPath)
        throw new Denied(`路径在写入前发生变化：${change.path}`);

      if (change.existed) {
        const snap = snapshots.get(change.absPath);
        if (!snap) throw new Denied(`缺少文件快照：${change.path}`);
        const current = readRawFile(change.absPath);
        if (current.sha256 !== snap.hash)
          throw new Denied(`文件在写入前发生并发变更：${change.path}`);
      } else {
        if (existing(change.absPath))
          throw new Denied(`目标文件在写入前已被创建：${change.path}`);
      }

      if (change.action === "create") {
        const createdDirs = change.createDirs
          ? ensureParentDirs(box, projectId, change.absPath, "fsWrite")
          : [];
        try {
          writeUtf8File(change.absPath, change.nextContent ?? "", {
            createOnly: true,
          });
        } catch (err) {
          cleanupEmptyDirs(createdDirs);
          throw err;
        }
        applied.push({ change, createdDirs });
      } else if (change.action === "modify") {
        const snap = snapshots.get(change.absPath);
        writeUtf8File(change.absPath, change.nextContent ?? "", {
          mode: snap?.mode,
        });
        applied.push({ change, createdDirs: [] });
      } else if (change.action === "delete") {
        const trashed = box.trash(projectId, change.path);
        backups.set(change.path, trashed.backup);
        applied.push({
          change,
          createdDirs: [],
          backupAbs: path.join(box.dataDir, trashed.backup),
        });
      }
    }
  } catch (err) {
    const reason =
      err instanceof Denied
        ? err.message
        : "写入失败";
    if (applied.length > 0) {
      try {
        rollback();
      } catch (rbErr) {
        const rbMsg = rbErr instanceof Denied ? rbErr.message : "恢复异常";
        throw new Denied(`批量修改失败（${reason}），且${rbMsg}`);
      }
      throw new Denied(`批量修改失败，已自动恢复所有变更：${reason}`);
    }
    throw err instanceof Denied ? err : new Denied(`批量修改失败：${reason}`);
  }

  return { backups, rollback };
}

// ==================== 1. fs_read_batch ====================

export function readBatchFiles(
  box: Sandbox,
  input: FsReadBatchInput,
): ReadBatchResult {
  const root = box.project(input.projectId, "fsRead").rootPath;

  // 预检全部路径和行号范围（安全边界错误始终立即拒绝，不受 continueOnError 影响）
  const validated = input.files.map((item) => {
    if (item.endLine !== undefined && item.endLine < item.startLine) {
      throw new Denied(`行号范围无效：${item.path}`);
    }
    const abs = box.validatePath(input.projectId, item.path, "fsRead");
    if (abs === root) throw new Denied(`需要具体文件路径：${item.path}`);
    return { item, abs, rel: toPosixRelative(root, abs) };
  });

  const results: ReadBatchEntry[] = [];
  let totalChars = 0;
  let anyTruncated = false;

  for (const { item, abs, rel } of validated) {
    let info: ReturnType<typeof readUtf8File>;
    try {
      info = readUtf8File(abs);
    } catch (err) {
      if (input.continueOnError && err instanceof Denied) {
        results.push({ path: rel, ok: false, error: err.message });
        continue;
      }
      throw err instanceof Denied
        ? new Denied(`${err.message}：${rel}`)
        : err;
    }

    const lines = info.text.split(/\n/);
    const totalLines = lines.length;
    const slicedLines = lines.slice(item.startLine - 1, item.endLine);
    const fullSlice = slicedLines.join("\n");
    const actualEndLine =
      slicedLines.length === 0
        ? Math.min(item.startLine - 1, totalLines)
        : item.startLine + slicedLines.length - 1;

    const remainingBudget = Math.max(0, input.maxTotalChars - totalChars);
    const allowedChars = Math.min(input.maxCharsPerFile, remainingBudget);
    const content = fullSlice.slice(0, allowedChars);
    const truncated = content.length < fullSlice.length;
    totalChars += content.length;
    if (truncated) anyTruncated = true;

    results.push({
      path: rel,
      ok: true,
      content,
      truncated,
      sha256: info.sha256,
      bytes: info.bytes,
      totalLines,
      startLine: item.startLine,
      endLine: actualEndLine,
    });
  }

  return {
    files: results,
    totalChars,
    truncated: anyTruncated,
  };
}

// ==================== 2. fs_batch_edit ====================

function applyTextEdits(
  original: string,
  edits: z.output<typeof batchTextEditSchema>[],
  relPath: string,
): { next: string; replacements: number } {
  let current = original;
  let totalReplacements = 0;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (edit.replaceAll) {
      let count = 0;
      let at = 0;
      while ((at = current.indexOf(edit.oldText, at)) >= 0) {
        count++;
        at += edit.oldText.length;
      }
      if (count === 0)
        throw new Denied(`未匹配，请检查上下文：${relPath}（第 ${i + 1} 处）`);
      const delta = Buffer.byteLength(edit.newText) - Buffer.byteLength(edit.oldText);
      if (Buffer.byteLength(current) + delta * count > MAX_FILE_BYTES)
        throw new Denied(`修改后内容超过 2 MiB：${relPath}`);
      current = current.replaceAll(edit.oldText, () => edit.newText);
      totalReplacements += count;
    } else {
      const idx = current.indexOf(edit.oldText);
      if (idx < 0)
        throw new Denied(`未匹配，请检查上下文：${relPath}（第 ${i + 1} 处）`);
      if (current.lastIndexOf(edit.oldText) !== idx)
        throw new Denied(
          `匹配多处，请提供更精确的上下文：${relPath}（第 ${i + 1} 处）`,
        );
      current =
        current.slice(0, idx) +
        edit.newText +
        current.slice(idx + edit.oldText.length);
      totalReplacements += 1;
    }
    if (Buffer.byteLength(current, "utf8") > MAX_FILE_BYTES) {
      throw new Denied(`修改后内容超过 2 MiB：${relPath}`);
    }
  }
  return { next: current, replacements: totalReplacements };
}

export function planBatchEdit(
  box: Sandbox,
  input: FsBatchEditInput,
): { changes: PlannedFileChange[]; files: BatchEditFileSummary[]; totalWriteBytes: number } {
  // 1. 默认不删除 + 总操作数限制
  let totalOps = 0;
  for (const op of input.operations) {
    if (op.action === "delete" && !input.allowDelete) {
      throw new Denied("默认禁止删除文件，请显式设置 allowDelete: true");
    }
    totalOps += op.action === "edit" ? op.edits.length : 1;
  }
  if (totalOps > BATCH_LIMITS.maxTotalEdits) {
    throw new Denied(
      `单次批量编辑最多包含 ${BATCH_LIMITS.maxTotalEdits} 项子操作`,
    );
  }

  // 2. 逐项按需权限校验、去重、预检和内存演算
  const seen = new Set<string>();
  const changes: PlannedFileChange[] = [];
  const files: BatchEditFileSummary[] = [];
  let totalWriteBytes = 0;

  for (const op of input.operations) {
    const perms: Permission[] = [];
    if (input.dryRun) {
      // 只读预演仅按需校验 fsRead
      perms.push("fsRead");
    } else if (op.action === "edit") {
      perms.push("fsRead", "fsWrite");
    } else if (op.action === "write") {
      perms.push("fsWrite");
      if (op.expectedHash !== undefined) perms.push("fsRead");
    } else if (op.action === "delete") {
      perms.push("fsDelete");
      if (op.expectedHash !== undefined) perms.push("fsRead");
    }

    const { abs, rel, root } = validateFileTarget(
      box,
      input.projectId,
      op.path,
      perms,
    );
    if (seen.has(abs)) {
      throw new Denied(`批量操作中包含重复路径：${rel}`);
    }
    seen.add(abs);

    if (op.action === "edit") {
      const info = readUtf8File(abs);
      if (
        op.expectedHash !== undefined &&
        info.sha256 !== normalizeSha256(op.expectedHash)
      ) {
        throw new Denied(`文件已变更，哈希不匹配：${rel}`);
      }
      const { next, replacements } = applyTextEdits(info.text, op.edits, rel);
      const nextBytes = Buffer.byteLength(next, "utf8");
      const afterHash = sha256Hex(next);
      totalWriteBytes += nextBytes;
      if (totalWriteBytes > BATCH_LIMITS.maxTotalWriteBytes) {
        throw new Denied("批量写入总大小超过 8 MiB 限制");
      }

      changes.push({
        path: rel,
        absPath: abs,
        action: "modify",
        createDirs: false,
        existed: true,
        beforeHash: info.sha256,
        afterHash,
        beforeBytes: info.bytes,
        afterBytes: nextBytes,
        beforeMode: info.mode,
        beforeRaw: info.raw,
        nextContent: next,
      });
      files.push({
        path: rel,
        action: "edit",
        change: "modify",
        beforeHash: info.sha256,
        afterHash,
        beforeBytes: info.bytes,
        afterBytes: nextBytes,
        changed: afterHash !== info.sha256,
        replacements,
      });
    } else if (op.action === "write") {
      const nextBytes = Buffer.byteLength(op.content, "utf8");
      if (nextBytes > MAX_FILE_BYTES) {
        throw new Denied(`内容超过 2 MiB：${rel}`);
      }
      checkParentDirectory(root, abs, rel, op.createDirs);
      const st = existing(abs);
      const existed = !!st;
      if (existed && !st.isFile()) {
        throw new Denied(`仅支持普通文件：${rel}`);
      }
      if (existed && !op.overwrite) {
        throw new Denied(`目标文件已存在且禁止覆盖：${rel}`);
      }
      if (!existed && op.expectedHash !== undefined) {
        throw new Denied(`哈希校验失败，目标文件不存在：${rel}`);
      }

      let beforeHash: string | null = null;
      let beforeBytes = 0;
      let beforeMode: number | undefined;
      let beforeRaw: Buffer | undefined;
      if (existed) {
        const rawInfo = readRawFile(abs);
        if (
          op.expectedHash !== undefined &&
          rawInfo.sha256 !== normalizeSha256(op.expectedHash)
        ) {
          throw new Denied(`文件已变更，哈希不匹配：${rel}`);
        }
        beforeHash = rawInfo.sha256;
        beforeBytes = rawInfo.bytes;
        beforeMode = rawInfo.mode;
        beforeRaw = rawInfo.data;
      }

      const afterHash = sha256Hex(op.content);
      totalWriteBytes += nextBytes;
      if (totalWriteBytes > BATCH_LIMITS.maxTotalWriteBytes) {
        throw new Denied("批量写入总大小超过 8 MiB 限制");
      }
      const changeKind: PlannedAction = existed ? "modify" : "create";
      changes.push({
        path: rel,
        absPath: abs,
        action: changeKind,
        createDirs: op.createDirs,
        existed,
        beforeHash,
        afterHash,
        beforeBytes,
        afterBytes: nextBytes,
        beforeMode,
        beforeRaw,
        nextContent: op.content,
      });
      files.push({
        path: rel,
        action: "write",
        change: changeKind,
        beforeHash,
        afterHash,
        beforeBytes,
        afterBytes: nextBytes,
        changed: !existed || afterHash !== beforeHash,
      });
    } else if (op.action === "delete") {
      const st = existing(abs);
      if (!st?.isFile()) {
        throw new Denied(`目标文件不存在或不是普通文件：${rel}`);
      }
      const rawInfo = readRawFile(abs);
      if (
        op.expectedHash !== undefined &&
        rawInfo.sha256 !== normalizeSha256(op.expectedHash)
      ) {
        throw new Denied(`文件已变更，哈希不匹配：${rel}`);
      }
      changes.push({
        path: rel,
        absPath: abs,
        action: "delete",
        createDirs: false,
        existed: true,
        beforeHash: rawInfo.sha256,
        afterHash: null,
        beforeBytes: rawInfo.bytes,
        afterBytes: 0,
        beforeMode: rawInfo.mode,
        beforeRaw: rawInfo.data,
      });
      files.push({
        path: rel,
        action: "delete",
        change: "delete",
        beforeHash: rawInfo.sha256,
        afterHash: null,
        beforeBytes: rawInfo.bytes,
        afterBytes: 0,
        changed: true,
      });
    }
  }

  return { changes, files, totalWriteBytes };
}

export function runBatchEdit(
  box: Sandbox,
  input: FsBatchEditInput,
  hooks?: CommitHooks,
): { result: BatchEditResult; transaction?: CommittedTransaction } {
  const { changes, files, totalWriteBytes } = planBatchEdit(box, input);
  let transaction: CommittedTransaction | undefined;

  if (!input.dryRun) {
    transaction = commitPlannedChanges(box, input.projectId, changes, hooks);
    for (const file of files) {
      const backup = transaction.backups.get(file.path);
      if (backup) file.backup = backup;
    }
  }

  const created = files.filter((f) => f.change === "create").length;
  const modified = files.filter((f) => f.change === "modify").length;
  const deleted = files.filter((f) => f.change === "delete").length;

  return {
    result: {
      applied: !input.dryRun,
      dryRun: input.dryRun,
      files,
      summary: {
        filesChanged: files.length,
        created,
        modified,
        deleted,
        totalWriteBytes,
      },
    },
    transaction,
  };
}

// ==================== 3. 标准统一 Diff 解析与应用引擎 ====================

// 解析 C/Git 风格的带引号路径（含八进制 UTF-8 转义）
function decodeQuotedPath(raw: string): { value: string; rest: string } {
  const bytes: number[] = [];
  let i = 1; // 跳过开头引号
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') {
      return {
        value: Buffer.from(bytes).toString("utf8"),
        rest: raw.slice(i + 1),
      };
    }
    if (ch === "\\") {
      i++;
      if (i >= raw.length) throw new Denied("补丁路径引号转义未闭合");
      const esc = raw[i];
      if (esc >= "0" && esc <= "7") {
        let oct = esc;
        if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") {
          oct += raw[++i];
          if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") {
            oct += raw[++i];
          }
        }
        bytes.push(parseInt(oct, 8) & 0xff);
      } else {
        const map: Record<string, number> = {
          "\\": 0x5c,
          '"': 0x22,
          t: 0x09,
          n: 0x0a,
          r: 0x0d,
          a: 0x07,
          b: 0x08,
          f: 0x0c,
          v: 0x0b,
        };
        if (map[esc] !== undefined) {
          bytes.push(map[esc]);
        } else {
          bytes.push(...Buffer.from(esc, "utf8"));
        }
      }
      i++;
      continue;
    }
    const cp = raw.codePointAt(i)!;
    const str = String.fromCodePoint(cp);
    bytes.push(...Buffer.from(str, "utf8"));
    i += str.length;
  }
  throw new Denied("补丁路径引号未闭合");
}

function decodeHeaderPath(raw: string): string {
  const trimmed = raw.trimEnd();
  if (!trimmed) throw new Denied("补丁文件头缺少路径");
  const value = trimmed.startsWith('"')
    ? decodeQuotedPath(trimmed).value
    : trimmed.split("\t")[0];
  if (!value || /[\0\r\n]/.test(value))
    throw new Denied("补丁文件路径包含非法字符");
  return value;
}

function parseGitDiffHeaderPaths(
  line: string,
): { oldRaw?: string; newRaw?: string } {
  const body = line.slice("diff --git ".length).trim();
  if (!body) return {};
  if (body.startsWith('"')) {
    const first = decodeQuotedPath(body);
    const rest = first.rest.trimStart();
    if (!rest) return {};
    const second = rest.startsWith('"') ? decodeQuotedPath(rest).value : rest;
    return { oldRaw: first.value, newRaw: second };
  }
  const parts = body.split(" ");
  if (parts.length === 2) {
    return { oldRaw: parts[0], newRaw: parts[1] };
  }
  return {};
}

function stripPatchPath(
  rawPath: string,
  side: "old" | "new",
  strip?: number,
): string | null {
  if (rawPath === "/dev/null") return null;
  if (rawPath.includes("\\"))
    throw new Denied(`补丁路径不允许包含反斜杠：${rawPath}`);
  if (rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath))
    throw new Denied(`补丁路径不允许使用绝对路径：${rawPath}`);

  let normalized = rawPath;
  if (strip !== undefined) {
    const segments = rawPath.split("/");
    if (segments.length <= strip)
      throw new Denied(`补丁路径前缀剥离后为空：${rawPath}`);
    normalized = segments.slice(strip).join("/");
  } else {
    const prefix = side === "old" ? "a/" : "b/";
    if (rawPath.startsWith(prefix)) {
      normalized = rawPath.slice(2);
    }
  }

  const parts = normalized.split("/");
  if (
    !normalized ||
    normalized === "." ||
    parts.some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new Denied(`补丁文件路径无效：${rawPath}`);
  }
  return normalized;
}

const HUNK_HEADER_RE =
  /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function parseUnifiedDiff(
  patchText: string,
  options?: { strip?: number },
): ParsedFilePatch[] {
  const patchBytes = Buffer.byteLength(patchText, "utf8");
  if (patchBytes === 0) throw new Denied("补丁内容为空");
  if (patchBytes > BATCH_LIMITS.maxPatchBytes)
    throw new Denied("补丁体积超过 2 MiB 限制");
  if (patchText.includes("\0")) throw new Denied("补丁不支持二进制内容");

  const rawLines = patchText.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const files: ParsedFilePatch[] = [];
  let totalHunks = 0;
  let i = 0;

  while (i < rawLines.length) {
    // 跳过文件块之间的空行
    if (rawLines[i] === "") {
      i++;
      continue;
    }

    let gitOldRaw: string | undefined;
    let gitNewRaw: string | undefined;
    let sawNewFileMode = false;
    let sawDeletedFileMode = false;

    if (rawLines[i].startsWith("diff --git ")) {
      const parsed = parseGitDiffHeaderPaths(rawLines[i]);
      gitOldRaw = parsed.oldRaw;
      gitNewRaw = parsed.newRaw;
      i++;

      // 读取 git 扩展头行
      while (
        i < rawLines.length &&
        !rawLines[i].startsWith("--- ") &&
        !rawLines[i].startsWith("diff --git ")
      ) {
        const line = rawLines[i];
        if (
          line.startsWith("Binary files ") ||
          line === "GIT binary patch"
        ) {
          throw new Denied("不支持二进制补丁");
        }
        if (line.startsWith("rename from ") || line.startsWith("rename to ")) {
          throw new Denied("暂不支持重命名补丁，请拆分为明确的文件操作");
        }
        if (line.startsWith("copy from ") || line.startsWith("copy to ")) {
          throw new Denied("暂不支持复制补丁");
        }
        if (line.startsWith("new file mode ")) {
          sawNewFileMode = true;
          i++;
          continue;
        }
        if (line.startsWith("deleted file mode ")) {
          sawDeletedFileMode = true;
          i++;
          continue;
        }
        if (
          line.startsWith("index ") ||
          line.startsWith("old mode ") ||
          line.startsWith("new mode ") ||
          line.startsWith("similarity index ") ||
          line.startsWith("dissimilarity index ")
        ) {
          i++;
          continue;
        }
        if (line === "") {
          i++;
          break;
        }
        throw new Denied(`无法识别的补丁头行（第 ${i + 1} 行）`);
      }
    }

    let oldPath: string | null = null;
    let newPath: string | null = null;
    let hasStandardHeaders = false;

    if (i < rawLines.length && rawLines[i].startsWith("--- ")) {
      const oldRaw = decodeHeaderPath(rawLines[i].slice(4));
      i++;
      if (i >= rawLines.length || !rawLines[i].startsWith("+++ ")) {
        throw new Denied(`补丁缺少配对的 +++ 文件头（第 ${i + 1} 行）`);
      }
      const newRaw = decodeHeaderPath(rawLines[i].slice(4));
      i++;
      oldPath = stripPatchPath(oldRaw, "old", options?.strip);
      newPath = stripPatchPath(newRaw, "new", options?.strip);
      hasStandardHeaders = true;
    } else if (sawNewFileMode && gitNewRaw) {
      oldPath = null;
      newPath = stripPatchPath(gitNewRaw, "new", options?.strip);
    } else if (sawDeletedFileMode && gitOldRaw) {
      oldPath = stripPatchPath(gitOldRaw, "old", options?.strip);
      newPath = null;
    } else {
      throw new Denied(`补丁缺少有效的 --- / +++ 文件头（第 ${i + 1} 行）`);
    }

    let kind: PlannedAction;
    let targetPath: string;
    if (oldPath === null && newPath === null) {
      throw new Denied("无效补丁：源路径和目标路径不能同时为 /dev/null");
    } else if (oldPath === null) {
      kind = "create";
      targetPath = newPath!;
    } else if (newPath === null) {
      kind = "delete";
      targetPath = oldPath;
    } else {
      if (oldPath !== newPath) {
        throw new Denied(
          `补丁源路径与目标路径不一致（暂不支持重命名）：${oldPath} -> ${newPath}`,
        );
      }
      kind = "modify";
      targetPath = newPath;
    }

    const hunks: ParsedHunk[] = [];
    let addedLines = 0;
    let removedLines = 0;

    while (i < rawLines.length && rawLines[i].startsWith("@@ ")) {
      const m = HUNK_HEADER_RE.exec(rawLines[i]);
      if (!m) {
        throw new Denied(`无效的 hunk 头（第 ${i + 1} 行）`);
      }
      const oldStart = Number(m[1]);
      const oldCount = m[2] !== undefined ? Number(m[2]) : 1;
      const newStart = Number(m[3]);
      const newCount = m[4] !== undefined ? Number(m[4]) : 1;
      const header = m[5] ?? "";
      i++;

      totalHunks++;
      if (totalHunks > BATCH_LIMITS.maxPatchHunks) {
        throw new Denied(
          `补丁 hunk 数量超过上限（最多 ${BATCH_LIMITS.maxPatchHunks} 个）`,
        );
      }

      const lines: HunkLine[] = [];
      let oldSeen = 0;
      let newSeen = 0;
      let lastKind: HunkLine["type"] | null = null;
      let oldNoNewline = false;
      let newNoNewline = false;

      const markNoNewline = () => {
        if (lastKind === "remove") oldNoNewline = true;
        else if (lastKind === "add") newNoNewline = true;
        else if (lastKind === "context") {
          oldNoNewline = true;
          newNoNewline = true;
        } else {
          throw new Denied(`补丁无换行标记位置无效（第 ${i + 1} 行）`);
        }
      };

      while (oldSeen < oldCount || newSeen < newCount) {
        if (i >= rawLines.length) {
          throw new Denied(`补丁 hunk 提前结束，行数不足：${targetPath}`);
        }
        const line = rawLines[i];
        if (line.startsWith(" ")) {
          lines.push({ type: "context", text: line.slice(1) });
          oldSeen++;
          newSeen++;
          lastKind = "context";
          i++;
        } else if (line.startsWith("-")) {
          lines.push({ type: "remove", text: line.slice(1) });
          oldSeen++;
          removedLines++;
          lastKind = "remove";
          i++;
        } else if (line.startsWith("+")) {
          lines.push({ type: "add", text: line.slice(1) });
          newSeen++;
          addedLines++;
          lastKind = "add";
          i++;
        } else if (line.startsWith("\\ ")) {
          markNoNewline();
          i++;
        } else if (line === "" && oldSeen < oldCount && newSeen < newCount) {
          // 兼容被剥离前导空格的纯空上下文行
          lines.push({ type: "context", text: "" });
          oldSeen++;
          newSeen++;
          lastKind = "context";
          i++;
        } else {
          throw new Denied(`补丁 hunk 包含非法行（第 ${i + 1} 行）`);
        }
      }

      // 消费紧跟在 hunk 末尾的 "\ No newline at end of file" 标记
      while (i < rawLines.length && rawLines[i].startsWith("\\ ")) {
        markNoNewline();
        i++;
      }

      if (oldSeen !== oldCount || newSeen !== newCount) {
        throw new Denied(`补丁 hunk 行数与头声明不匹配：${targetPath}`);
      }

      if (kind === "create" && oldCount !== 0) {
        throw new Denied(`新建文件补丁的旧行数必须为 0：${targetPath}`);
      }
      if (kind === "delete" && newCount !== 0) {
        throw new Denied(`删除文件补丁的新行数必须为 0：${targetPath}`);
      }

      hunks.push({
        oldStart,
        oldCount,
        newStart,
        newCount,
        header,
        lines,
        oldNoNewline,
        newNoNewline,
      });
    }

    if (kind === "modify" && hunks.length === 0) {
      throw new Denied(`修改文件补丁缺少 hunk：${targetPath}`);
    }
    if (!hasStandardHeaders && hunks.length > 0) {
      throw new Denied(`补丁缺少 --- / +++ 文件头：${targetPath}`);
    }

    files.push({
      path: targetPath,
      kind,
      hunks,
      addedLines,
      removedLines,
    });
    if (files.length > BATCH_LIMITS.maxEditFiles) {
      throw new Denied(
        `单次补丁涉及文件数超过上限（最多 ${BATCH_LIMITS.maxEditFiles} 个）`,
      );
    }
  }

  if (files.length === 0) {
    throw new Denied("补丁未包含任何文件变更");
  }
  return files;
}

function splitDocument(text: string): {
  lines: string[];
  trailingNewline: boolean;
  eol: "\n" | "\r\n";
} {
  if (text.length === 0) {
    return { lines: [], trailingNewline: false, eol: "\n" };
  }
  const hasCrlf = text.includes("\r\n");
  const hasBareLf = /(?:^|[^\r])\n/.test(text);
  const eol: "\n" | "\r\n" = hasCrlf && !hasBareLf ? "\r\n" : "\n";
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline
    ? text.endsWith("\r\n")
      ? text.slice(0, -2)
      : text.slice(0, -1)
    : text;
  const lines = body.split(/\r?\n/);
  return { lines, trailingNewline, eol };
}

function joinDocument(
  lines: string[],
  trailingNewline: boolean,
  eol: "\n" | "\r\n",
): string {
  if (lines.length === 0) return "";
  return lines.join(eol) + (trailingNewline ? eol : "");
}

function applyFilePatch(
  filePatch: ParsedFilePatch,
  originalText: string | null,
): { nextText: string | null; offsetLines: number[] } {
  if (filePatch.kind === "create") {
    if (originalText !== null) {
      throw new Denied(`新建文件已存在：${filePatch.path}`);
    }
    if (filePatch.hunks.length === 0) {
      return { nextText: "", offsetLines: [] };
    }
    if (filePatch.hunks.length > 1) {
      throw new Denied(`新建文件补丁不支持多个 hunk：${filePatch.path}`);
    }
    const hunk = filePatch.hunks[0];
    if (hunk.oldStart > 1 || hunk.oldCount !== 0) {
      throw new Denied(`新建文件 hunk 范围无效：${filePatch.path}`);
    }
    const outLines = hunk.lines.map((l) => {
      if (l.type !== "add") {
        throw new Denied(`新建文件补丁只能包含新增行：${filePatch.path}`);
      }
      return l.text;
    });
    const trailingNewline = outLines.length > 0 && !hunk.newNoNewline;
    return {
      nextText: joinDocument(outLines, trailingNewline, "\n"),
      offsetLines: [0],
    };
  }

  if (originalText === null) {
    throw new Denied(`目标文件不存在：${filePatch.path}`);
  }

  const { lines: origLines, trailingNewline: origTrailingNewline, eol } =
    splitDocument(originalText);

  if (filePatch.kind === "delete" && filePatch.hunks.length === 0) {
    if (origLines.length > 0) {
      throw new Denied(`删除非空文件时补丁必须提供完整内容：${filePatch.path}`);
    }
    return { nextText: null, offsetLines: [] };
  }

  const outLines: string[] = [];
  const offsetLines: number[] = [];
  let cursor = 0;
  let minAllowedOrigIdx = 0;
  let newTrailingNewline = origTrailingNewline;
  let prevOldStart = -1;

  for (let hIdx = 0; hIdx < filePatch.hunks.length; hIdx++) {
    const hunk = filePatch.hunks[hIdx];
    if (hunk.oldStart < prevOldStart) {
      throw new Denied(
        `补丁 hunk 必须按行号升序排列：${filePatch.path}（第 ${hIdx + 1} 个 hunk）`,
      );
    }
    prevOldStart = hunk.oldStart;

    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (const line of hunk.lines) {
      if (line.type === "context") {
        oldLines.push(line.text);
        newLines.push(line.text);
      } else if (line.type === "remove") {
        oldLines.push(line.text);
      } else {
        newLines.push(line.text);
      }
    }

    const idealIdx =
      hunk.oldCount === 0
        ? hunk.oldStart === 0
          ? 0
          : hunk.oldStart
        : hunk.oldStart - 1;

    let matchIdx: number;
    if (oldLines.length === 0) {
      if (idealIdx < minAllowedOrigIdx || idealIdx > origLines.length) {
        throw new Denied(
          `补丁插入位置超出文件范围：${filePatch.path}（第 ${hIdx + 1} 个 hunk）`,
        );
      }
      matchIdx = idealIdx;
    } else {
      const matchesAt = (idx: number): boolean => {
        if (idx < minAllowedOrigIdx || idx + oldLines.length > origLines.length)
          return false;
        for (let j = 0; j < oldLines.length; j++) {
          if (origLines[idx + j] !== oldLines[j]) return false;
        }
        if (hunk.oldNoNewline) {
          if (idx + oldLines.length !== origLines.length || origTrailingNewline)
            return false;
        }
        return true;
      };

      if (matchesAt(idealIdx)) {
        matchIdx = idealIdx;
      } else {
        const candidates: number[] = [];
        const low = Math.max(
          minAllowedOrigIdx,
          idealIdx - BATCH_LIMITS.maxHunkSearchDistance,
        );
        const high = Math.min(
          origLines.length - oldLines.length,
          idealIdx + BATCH_LIMITS.maxHunkSearchDistance,
        );
        for (let idx = low; idx <= high; idx++) {
          if (idx !== idealIdx && matchesAt(idx)) {
            candidates.push(idx);
          }
        }
        if (candidates.length === 0) {
          throw new Denied(
            `补丁上下文未匹配：${filePatch.path}（第 ${hIdx + 1} 个 hunk）`,
          );
        }
        if (candidates.length > 1) {
          throw new Denied(
            `补丁上下文匹配多处，存在歧义：${filePatch.path}（第 ${hIdx + 1} 个 hunk）`,
          );
        }
        matchIdx = candidates[0];
      }
    }

    offsetLines.push(matchIdx - idealIdx);
    outLines.push(...origLines.slice(cursor, matchIdx));
    outLines.push(...newLines);

    const touchedEnd = matchIdx + oldLines.length === origLines.length;
    if (touchedEnd) {
      const lastLineType = hunk.lines[hunk.lines.length - 1]?.type;
      if (hunk.newNoNewline) {
        newTrailingNewline = false;
      } else if (hunk.oldNoNewline) {
        newTrailingNewline = true;
      } else if (outLines.length === 0) {
        newTrailingNewline = false;
      } else if (lastLineType === "add" || lastLineType === "remove") {
        newTrailingNewline = true;
      }
    }

    cursor = matchIdx + oldLines.length;
    minAllowedOrigIdx = cursor;
  }

  outLines.push(...origLines.slice(cursor));

  if (filePatch.kind === "delete") {
    if (cursor !== origLines.length || outLines.length !== 0) {
      throw new Denied(`删除补丁与原文件内容不完全匹配：${filePatch.path}`);
    }
    return { nextText: null, offsetLines };
  }

  const nextText = joinDocument(
    outLines,
    outLines.length === 0 ? false : newTrailingNewline,
    eol,
  );
  return { nextText, offsetLines };
}

// ==================== 4. patch_preview 与 apply_patch ====================

export function planUnifiedPatch(
  box: Sandbox,
  input: PatchPreviewInput | ApplyPatchInput,
  mode: "preview" | "apply",
): {
  changes: PlannedFileChange[];
  files: PatchFileSummary[];
  totalWriteBytes: number;
} {
  const parsedFiles = parseUnifiedDiff(input.patch, { strip: input.strip });

  // 1. 默认不删除
  for (const pf of parsedFiles) {
    if (pf.kind === "delete" && !input.allowDelete) {
      throw new Denied("默认禁止删除文件，请显式设置 allowDelete: true");
    }
  }

  // 2. 校验并归一化 expectedHashes（所有声明的预期哈希都必须经过安全路径校验并匹配磁盘现状）
  const expectedByAbs = new Map<string, { rel: string; hash: string }>();
  if (input.expectedHashes) {
    for (const [rawPath, hash] of Object.entries(input.expectedHashes)) {
      const { abs, rel } = validateFileTarget(
        box,
        input.projectId,
        rawPath,
        ["fsRead"],
      );
      if (expectedByAbs.has(abs)) {
        throw new Denied(`expectedHashes 包含重复路径：${rel}`);
      }
      if (!existing(abs)?.isFile()) {
        throw new Denied(`哈希校验失败，目标文件不存在：${rel}`);
      }
      const rawInfo = readRawFile(abs);
      const want = normalizeSha256(hash);
      if (rawInfo.sha256 !== want) {
        throw new Denied(`文件已变更，哈希不匹配：${rel}`);
      }
      expectedByAbs.set(abs, { rel, hash: want });
    }
  }

  // 3. 逐文件按需校验权限、去重、预检并在内存中应用补丁
  const seen = new Set<string>();
  const changes: PlannedFileChange[] = [];
  const files: PatchFileSummary[] = [];
  let totalWriteBytes = 0;
  const includeContent =
    mode === "preview" &&
    "includeContent" in input &&
    Boolean(input.includeContent);
  let previewBudget: number = BATCH_LIMITS.maxPreviewChars;

  for (const pf of parsedFiles) {
    const perms: Permission[] = [];
    if (mode === "preview") {
      // patch_preview 只读，绝不要求 fsWrite 或 fsDelete
      perms.push("fsRead");
    } else if (pf.kind === "create") {
      perms.push("fsWrite");
      if (input.expectedHashes) perms.push("fsRead");
    } else if (pf.kind === "modify") {
      perms.push("fsRead", "fsWrite");
    } else if (pf.kind === "delete") {
      perms.push("fsDelete", "fsRead");
    }

    const { abs, rel, root } = validateFileTarget(
      box,
      input.projectId,
      pf.path,
      perms,
    );
    if (seen.has(abs)) {
      throw new Denied(`补丁中包含重复目标路径：${rel}`);
    }
    seen.add(abs);

    let originalText: string | null = null;
    let beforeHash: string | null = null;
    let beforeBytes = 0;
    let beforeMode: number | undefined;
    let beforeRaw: Buffer | undefined;

    if (pf.kind === "create") {
      checkParentDirectory(root, abs, rel, input.createDirs);
      if (existing(abs)) {
        throw new Denied(`新建文件已存在：${rel}`);
      }
    } else {
      const st = existing(abs);
      if (!st?.isFile()) {
        throw new Denied(`目标文件不存在或不是普通文件：${rel}`);
      }
      const utf8Info = readUtf8File(abs);
      originalText = utf8Info.text;
      beforeHash = utf8Info.sha256;
      beforeBytes = utf8Info.bytes;
      beforeMode = utf8Info.mode;
      beforeRaw = utf8Info.raw;
    }

    const expected = expectedByAbs.get(abs);
    if (expected && beforeHash !== expected.hash) {
      throw new Denied(`文件已变更，哈希不匹配：${rel}`);
    }

    const { nextText, offsetLines } = applyFilePatch(pf, originalText);

    let afterHash: string | null = null;
    let afterBytes = 0;
    if (nextText !== null) {
      afterBytes = Buffer.byteLength(nextText, "utf8");
      if (afterBytes > MAX_FILE_BYTES) {
        throw new Denied(`应用补丁后内容超过 2 MiB：${rel}`);
      }
      totalWriteBytes += afterBytes;
      if (totalWriteBytes > BATCH_LIMITS.maxTotalWriteBytes) {
        throw new Denied("补丁写入总大小超过 8 MiB 限制");
      }
      afterHash = sha256Hex(nextText);
    }

    changes.push({
      path: rel,
      absPath: abs,
      action: pf.kind,
      createDirs: pf.kind === "create" ? input.createDirs : false,
      existed: pf.kind !== "create",
      beforeHash,
      afterHash,
      beforeBytes,
      afterBytes,
      beforeMode,
      beforeRaw,
      nextContent: nextText ?? undefined,
    });

    const summaryItem: PatchFileSummary = {
      path: rel,
      action: pf.kind,
      hunks: pf.hunks.length,
      addedLines: pf.addedLines,
      removedLines: pf.removedLines,
      beforeHash,
      afterHash,
      beforeBytes,
      afterBytes,
      offsetLines,
    };

    if (includeContent && nextText !== null) {
      const slice = nextText.slice(0, previewBudget);
      summaryItem.contentPreview = slice;
      summaryItem.previewTruncated = slice.length < nextText.length;
      previewBudget = Math.max(0, previewBudget - slice.length);
    }

    files.push(summaryItem);
  }

  return { changes, files, totalWriteBytes };
}

function summarizePatchResult(
  files: PatchFileSummary[],
  totalWriteBytes: number,
  applied: boolean,
): PatchResult {
  let created = 0;
  let modified = 0;
  let deleted = 0;
  let addedLines = 0;
  let removedLines = 0;
  for (const f of files) {
    if (f.action === "create") created++;
    else if (f.action === "modify") modified++;
    else deleted++;
    addedLines += f.addedLines;
    removedLines += f.removedLines;
  }
  return {
    applied,
    dryRun: !applied,
    files,
    summary: {
      filesChanged: files.length,
      created,
      modified,
      deleted,
      addedLines,
      removedLines,
      totalWriteBytes,
    },
  };
}

export function previewUnifiedPatch(
  box: Sandbox,
  input: PatchPreviewInput,
): PatchResult {
  const { files, totalWriteBytes } = planUnifiedPatch(box, input, "preview");
  return summarizePatchResult(files, totalWriteBytes, false);
}

export function applyUnifiedPatch(
  box: Sandbox,
  input: ApplyPatchInput,
  hooks?: CommitHooks,
): { result: PatchResult; transaction: CommittedTransaction } {
  const { changes, files, totalWriteBytes } = planUnifiedPatch(
    box,
    input,
    "apply",
  );
  const transaction = commitPlannedChanges(box, input.projectId, changes, hooks);
  for (const f of files) {
    const backup = transaction.backups.get(f.path);
    if (backup) f.backup = backup;
  }
  return {
    result: summarizePatchResult(files, totalWriteBytes, true),
    transaction,
  };
}

// ==================== MCP 工具注册入口 ====================

export function batchTools(add: Register, box: Sandbox) {
  add(
    "fs_read_batch",
    "批量按行读取多个 UTF-8 文件，返回完整文件 sha256 及总字符预算控制",
    fsReadBatchShape,
    (a) => readBatchFiles(box, a),
  );
  add(
    "fs_batch_edit",
    "原子化批量编辑/写入多个文件，支持全量预检、哈希并发保护、dryRun 与失败自动恢复（默认禁止删除）",
    fsBatchEditShape,
    (a) => runBatchEdit(box, a).result,
  );
  add(
    "patch_preview",
    "只读预览标准统一 diff 补丁的匹配情况、行统计与前后 sha256（不修改磁盘）",
    patchPreviewShape,
    (a) => previewUnifiedPatch(box, a),
  );
  add(
    "apply_patch",
    "原子化应用标准统一 diff 补丁，支持全量预检、哈希并发保护与失败自动恢复（默认禁止删除）",
    applyPatchShape,
    (a) => applyUnifiedPatch(box, a).result,
  );
}
