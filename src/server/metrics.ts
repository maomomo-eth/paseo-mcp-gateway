import type { AuthFailureReason } from "./gemini-oauth";

export interface GatewayMetricsSnapshot {
  mcpCalls: number;
  requestBytes: number;
  responseBytes: number;
  fileReads: number;
  fileWrites: number;
  snapshotHits: number;
  snapshotLookups: number;
  snapshotHitRate: number;
  idempotentHits: number;
  concurrencyRejections: number;
  writeConflicts: number;
  autoRollbacks: number;
  agentCalls: number;
  tasksCompletedTotal: number;
  tasksCompletedWithoutAgent: number;
  noAgentCompletionRate: number;
  authFailures: {
    total: number;
    byReason: Record<AuthFailureReason, number>;
    lastReason?: AuthFailureReason;
    lastAt?: string;
  };
}

const AUTH_REASONS: readonly AuthFailureReason[] = [
  "token_missing",
  "token_expired",
  "token_revoked",
  "token_rotated",
  "session_mismatch",
  "token_invalid",
];

function emptyAuthCounts(): Record<AuthFailureReason, number> {
  return {
    token_missing: 0,
    token_expired: 0,
    token_revoked: 0,
    token_rotated: 0,
    session_mismatch: 0,
    token_invalid: 0,
  };
}

export class GatewayMetrics {
  private mcpCalls = 0;
  private requestBytes = 0;
  private responseBytes = 0;
  private fileReads = 0;
  private fileWrites = 0;
  private snapshotHits = 0;
  private snapshotLookups = 0;
  private idempotentHits = 0;
  private concurrencyRejections = 0;
  private writeConflicts = 0;
  private autoRollbacks = 0;
  private agentCalls = 0;
  private authTotal = 0;
  private authByReason: Record<AuthFailureReason, number> = emptyAuthCounts();
  private lastAuthReason?: AuthFailureReason;
  private lastAuthAt?: string;

  recordCall(requestBytes: number, responseBytes: number): void {
    this.mcpCalls += 1;
    this.requestBytes += Math.max(0, requestBytes);
    this.responseBytes += Math.max(0, responseBytes);
  }

  recordFileReads(count = 1): void {
    if (count > 0) this.fileReads += count;
  }

  recordFileWrites(count = 1): void {
    if (count > 0) this.fileWrites += count;
  }

  recordSnapshotLookup(hit: boolean): void {
    this.snapshotLookups += 1;
    if (hit) this.snapshotHits += 1;
  }

  recordIdempotentHit(): void {
    this.idempotentHits += 1;
  }

  recordConcurrencyRejection(isWriteConflict = false): void {
    this.concurrencyRejections += 1;
    if (isWriteConflict) this.writeConflicts += 1;
  }

  recordWriteConflict(): void {
    this.writeConflicts += 1;
  }

  recordAutoRollback(): void {
    this.autoRollbacks += 1;
  }

  recordAgentCall(): void {
    this.agentCalls += 1;
  }

  recordAuthFailure(reason: AuthFailureReason): void {
    const safeReason: AuthFailureReason = AUTH_REASONS.includes(reason)
      ? reason
      : "token_invalid";
    this.authTotal += 1;
    this.authByReason[safeReason] += 1;
    this.lastAuthReason = safeReason;
    this.lastAuthAt = new Date().toISOString();
  }

  snapshot(taskStats?: {
    completedTotal: number;
    completedWithoutAgent: number;
  }): GatewayMetricsSnapshot {
    const completedTotal = taskStats?.completedTotal ?? 0;
    const completedWithoutAgent = taskStats?.completedWithoutAgent ?? 0;
    const snapshotHitRate =
      this.snapshotLookups > 0
        ? Number((this.snapshotHits / this.snapshotLookups).toFixed(4))
        : 0;
    const noAgentCompletionRate =
      completedTotal > 0
        ? Number((completedWithoutAgent / completedTotal).toFixed(4))
        : 0;

    return {
      mcpCalls: this.mcpCalls,
      requestBytes: this.requestBytes,
      responseBytes: this.responseBytes,
      fileReads: this.fileReads,
      fileWrites: this.fileWrites,
      snapshotHits: this.snapshotHits,
      snapshotLookups: this.snapshotLookups,
      snapshotHitRate,
      idempotentHits: this.idempotentHits,
      concurrencyRejections: this.concurrencyRejections,
      writeConflicts: this.writeConflicts,
      autoRollbacks: this.autoRollbacks,
      agentCalls: this.agentCalls,
      tasksCompletedTotal: completedTotal,
      tasksCompletedWithoutAgent: completedWithoutAgent,
      noAgentCompletionRate,
      authFailures: {
        total: this.authTotal,
        byReason: { ...this.authByReason },
        ...(this.lastAuthReason ? { lastReason: this.lastAuthReason } : {}),
        ...(this.lastAuthAt ? { lastAt: this.lastAuthAt } : {}),
      },
    };
  }
}
