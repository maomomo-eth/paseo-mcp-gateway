import { z } from "zod";

export const snapshotIdSchema = z
  .string()
  .regex(/^snp_[a-zA-Z0-9_-]{8,32}$/, "无效的 snapshotId");

export type SnapshotId = z.infer<typeof snapshotIdSchema>;

export interface SnapshotContext {
  projectId: string;
  rootPath: string;
  workspaceId?: string;
  taskId?: string;
  subjectKey?: string;
}

export interface SnapshotStoreLike {
  resolveHashes(snapshotId: string, ctx: SnapshotContext): Record<string, string>;
  recordPayloadSavings?(legacyBytes: number, actualBytes: number): void;
}

export interface SnapshotCreated {
  snapshotId: string;
  expiresAt: number;
  fileCount: number;
}

export interface SnapshotStats {
  activeCount: number;
  createdTotal: number;
  hits: number;
  misses: number;
  expired: number;
  rejectedScope: number;
  rejectedSubject: number;
  invalidated: number;
  evicted: number;
  hitRate: number;
  savedPayloadBytes: number;
  recordedRequests: number;
}

export interface BatchFailureDetail {
  index: number;
  path: string;
  phase: "validate" | "hash" | "match" | "limit" | "write";
  reason: string;
}
