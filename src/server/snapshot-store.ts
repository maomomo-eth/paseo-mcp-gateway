import { createHash, randomBytes } from "node:crypto";
import { Denied } from "./sandbox";
import type {
  SnapshotContext,
  SnapshotCreated,
  SnapshotStats,
} from "../shared/web2-types";

export const SNAPSHOT_LIMITS = {
  defaultTtlMs: 15 * 60 * 1000,
  minTtlMs: 1_000,
  maxTtlMs: 60 * 60 * 1000,
  maxSnapshots: 200,
  maxSnapshotsPerSubject: 100,
  maxFilesPerSnapshot: 100,
} as const;

export interface SnapshotStoreOptions {
  ttlMs?: number;
  maxSnapshots?: number;
  maxSnapshotsPerSubject?: number;
  maxFilesPerSnapshot?: number;
  now?: () => number;
  subjectProvider?: () => string | undefined;
}

interface SnapshotRecord {
  snapshotId: string;
  projectId: string;
  rootHash: string;
  workspaceId?: string;
  taskId?: string;
  subjectKey: string;
  // 仅保存归一化相对路径与 64 位小写 SHA-256，绝不保存文件源码内容
  files: Map<string, string>;
  createdAt: number;
  expiresAt: number;
}

const SHA256_RE = /^[0-9a-fA-F]{64}$/;

export function hashRootPath(rootPath: string): string {
  return createHash("sha256").update(rootPath, "utf8").digest("hex");
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "");
}

function generateSnapshotId(): string {
  return "snp_" + randomBytes(9).toString("base64url");
}

export class SnapshotStore {
  private readonly records = new Map<string, SnapshotRecord>();
  private readonly ttlMs: number;
  private readonly maxSnapshots: number;
  private readonly maxSnapshotsPerSubject: number;
  private readonly maxFilesPerSnapshot: number;
  private readonly now: () => number;
  private readonly subjectProvider?: () => string | undefined;

  private createdTotal = 0;
  private hits = 0;
  private misses = 0;
  private expired = 0;
  private rejectedScope = 0;
  private rejectedSubject = 0;
  private invalidated = 0;
  private evicted = 0;
  private savedPayloadBytes = 0;
  private recordedRequests = 0;

  constructor(options: SnapshotStoreOptions = {}) {
    const rawTtl = options.ttlMs ?? SNAPSHOT_LIMITS.defaultTtlMs;
    this.ttlMs = Math.min(
      SNAPSHOT_LIMITS.maxTtlMs,
      Math.max(SNAPSHOT_LIMITS.minTtlMs, rawTtl),
    );
    this.maxSnapshots = Math.max(
      1,
      options.maxSnapshots ?? SNAPSHOT_LIMITS.maxSnapshots,
    );
    this.maxSnapshotsPerSubject = Math.max(
      1,
      options.maxSnapshotsPerSubject ?? SNAPSHOT_LIMITS.maxSnapshotsPerSubject,
    );
    this.maxFilesPerSnapshot = Math.max(
      1,
      options.maxFilesPerSnapshot ?? SNAPSHOT_LIMITS.maxFilesPerSnapshot,
    );
    this.now = options.now ?? (() => Date.now());
    this.subjectProvider = options.subjectProvider;
  }

  private resolveSubjectKey(ctx: SnapshotContext): string {
    if (ctx.subjectKey !== undefined) return ctx.subjectKey;
    if (this.subjectProvider) {
      const current = this.subjectProvider();
      if (!current) {
        this.rejectedSubject++;
        throw new Denied("授权主体已失效，快照不可用");
      }
      return current;
    }
    return "";
  }

  purgeExpired(): number {
    const now = this.now();
    let removed = 0;
    for (const [id, rec] of this.records) {
      if (rec.expiresAt <= now) {
        this.records.delete(id);
        removed++;
      }
    }
    if (removed > 0) this.expired += removed;
    return removed;
  }

  private evictIfNeeded(subjectKey: string): void {
    // 先按单主体限额淘汰最旧快照
    let subjectCount = 0;
    for (const rec of this.records.values()) {
      if (rec.subjectKey === subjectKey) subjectCount++;
    }
    if (subjectCount >= this.maxSnapshotsPerSubject) {
      for (const [id, rec] of this.records) {
        if (rec.subjectKey === subjectKey) {
          this.records.delete(id);
          this.evicted++;
          subjectCount--;
          if (subjectCount < this.maxSnapshotsPerSubject) break;
        }
      }
    }
    // 再按全局上限淘汰最旧快照（Map 保持插入顺序）
    while (this.records.size >= this.maxSnapshots) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
      this.evicted++;
    }
  }

  create(
    ctx: SnapshotContext,
    files: Record<string, string>,
  ): SnapshotCreated {
    this.purgeExpired();
    const subjectKey = this.resolveSubjectKey(ctx);
    const entries = Object.entries(files);
    if (entries.length === 0) {
      throw new Denied("快照至少需要包含 1 个有效文件");
    }
    if (entries.length > this.maxFilesPerSnapshot) {
      throw new Denied(
        `快照文件数超过上限（最多 ${this.maxFilesPerSnapshot} 个）`,
      );
    }

    const normalized = new Map<string, string>();
    for (const [rawPath, rawHash] of entries) {
      const rel = normalizeRelPath(rawPath);
      if (!rel || !SHA256_RE.test(rawHash)) {
        throw new Denied(`快照条目无效：${rawPath}`);
      }
      normalized.set(rel, rawHash.toLowerCase());
    }

    this.evictIfNeeded(subjectKey);

    let snapshotId = generateSnapshotId();
    while (this.records.has(snapshotId)) {
      snapshotId = generateSnapshotId();
    }
    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlMs;

    this.records.set(snapshotId, {
      snapshotId,
      projectId: ctx.projectId,
      rootHash: hashRootPath(ctx.rootPath),
      workspaceId: ctx.workspaceId,
      taskId: ctx.taskId,
      subjectKey,
      files: normalized,
      createdAt,
      expiresAt,
    });
    this.createdTotal++;

    return {
      snapshotId,
      expiresAt,
      fileCount: normalized.size,
    };
  }

  resolveHashes(
    snapshotId: string,
    ctx: SnapshotContext,
  ): Record<string, string> {
    const now = this.now();
    const rec = this.records.get(snapshotId);
    if (!rec) {
      this.misses++;
      throw new Denied("快照不存在或已失效，请重新读取文件");
    }
    if (rec.expiresAt <= now) {
      this.records.delete(snapshotId);
      this.expired++;
      this.misses++;
      throw new Denied("快照已过期，请重新读取文件");
    }

    const currentSubject = this.resolveSubjectKey(ctx);
    if (rec.subjectKey !== currentSubject) {
      this.rejectedSubject++;
      this.misses++;
      throw new Denied("快照不属于当前授权主体或授权已失效");
    }

    if (rec.projectId !== ctx.projectId) {
      this.rejectedScope++;
      this.misses++;
      throw new Denied("禁止跨项目使用快照");
    }

    const currentRootHash = hashRootPath(ctx.rootPath);
    if (rec.rootHash !== currentRootHash) {
      this.rejectedScope++;
      this.misses++;
      throw new Denied("禁止跨工作树使用快照");
    }

    if (
      rec.workspaceId !== undefined &&
      rec.workspaceId !== ctx.workspaceId
    ) {
      this.rejectedScope++;
      this.misses++;
      throw new Denied("快照与当前工作树不匹配");
    }

    if (rec.taskId !== undefined && rec.taskId !== ctx.taskId) {
      this.rejectedScope++;
      this.misses++;
      throw new Denied("快照与当前任务不匹配");
    }

    this.hits++;
    const out: Record<string, string> = {};
    for (const [rel, hash] of rec.files) {
      out[rel] = hash;
    }
    return out;
  }

  resolveFileHash(
    snapshotId: string,
    ctx: SnapshotContext,
    relPath: string,
  ): string | undefined {
    const hashes = this.resolveHashes(snapshotId, ctx);
    return hashes[normalizeRelPath(relPath)];
  }

  invalidate(snapshotId: string): boolean {
    const deleted = this.records.delete(snapshotId);
    if (deleted) this.invalidated++;
    return deleted;
  }

  invalidateBySubject(subjectKey: string): number {
    let count = 0;
    for (const [id, rec] of this.records) {
      if (rec.subjectKey === subjectKey) {
        this.records.delete(id);
        count++;
      }
    }
    if (count > 0) this.invalidated += count;
    return count;
  }

  invalidateByRoot(projectId: string, rootPathOrHash: string): number {
    const targetHash = SHA256_RE.test(rootPathOrHash)
      ? rootPathOrHash.toLowerCase()
      : hashRootPath(rootPathOrHash);
    let count = 0;
    for (const [id, rec] of this.records) {
      if (rec.projectId === projectId && rec.rootHash === targetHash) {
        this.records.delete(id);
        count++;
      }
    }
    if (count > 0) this.invalidated += count;
    return count;
  }

  clear(): void {
    const count = this.records.size;
    this.records.clear();
    if (count > 0) this.invalidated += count;
  }

  recordPayloadSavings(legacyBytes: number, actualBytes: number): void {
    this.recordedRequests++;
    if (legacyBytes > actualBytes) {
      this.savedPayloadBytes += legacyBytes - actualBytes;
    }
  }

  getStats(): SnapshotStats {
    this.purgeExpired();
    const totalLookups = this.hits + this.misses;
    return {
      activeCount: this.records.size,
      createdTotal: this.createdTotal,
      hits: this.hits,
      misses: this.misses,
      expired: this.expired,
      rejectedScope: this.rejectedScope,
      rejectedSubject: this.rejectedSubject,
      invalidated: this.invalidated,
      evicted: this.evicted,
      hitRate: totalLookups > 0 ? this.hits / totalLookups : 0,
      savedPayloadBytes: this.savedPayloadBytes,
      recordedRequests: this.recordedRequests,
    };
  }
}
