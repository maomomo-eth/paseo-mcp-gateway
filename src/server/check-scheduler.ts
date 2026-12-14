import { Denied } from "./sandbox";

export type QueueWaitingReason =
  | "global_concurrency"
  | "project_concurrency"
  | "root_busy"
  | "memory_budget";

export interface QueueInfo {
  position: number;
  queueLength: number;
  waitingReason: QueueWaitingReason;
}

export interface CheckSchedulerConfig {
  maxConcurrentGlobal?: number;
  maxConcurrentPerProject?: number;
  maxConcurrentPerRoot?: number;
  maxMemoryMiB?: number;
  maxQueueSize?: number;
  queueTimeoutMs?: number;
  rejectSameRootWhenBusy?: boolean;
  now?: () => number;
}

export interface CheckSchedulerStats {
  activeGlobal: number;
  usedMemoryMiB: number;
  maxConcurrentGlobal: number;
  maxConcurrentPerProject: number;
  maxConcurrentPerRoot: number;
  maxMemoryMiB: number;
  queuedTotal: number;
  maxQueueSize: number;
}

export interface AcquireRequest {
  checkId: string;
  projectId: string;
  rootHash: string;
  memoryMiB: number;
  signal?: AbortSignal;
  onQueueUpdate?: (info: QueueInfo) => void;
}

export interface SchedulerLease {
  readonly checkId: string;
  readonly projectId: string;
  readonly rootHash: string;
  readonly memoryMiB: number;
  readonly acquiredAt: number;
  readonly waitedMs: number;
  release(): void;
}

export class QueueTimeoutError extends Denied {
  readonly code = "QUEUE_TIMEOUT" as const;
  constructor(message = "等待检查资源排队超时") {
    super(message);
  }
}

export class QueueCancelledError extends Denied {
  readonly code = "QUEUE_CANCELLED" as const;
  constructor(message = "检查已取消") {
    super(message);
  }
}

export const SCHEDULER_DEFAULTS = {
  maxConcurrentGlobal: 2,
  maxConcurrentPerProject: 1,
  maxConcurrentPerRoot: 1,
  maxMemoryMiB: 4096,
  maxQueueSize: 20,
  queueTimeoutMs: 60_000,
} as const;

interface QueuedTicket {
  req: AcquireRequest;
  rootKey: string;
  enqueuedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  settled: boolean;
  resolve: (lease: SchedulerLease) => void;
  reject: (err: Error) => void;
}

interface ActiveSlot {
  checkId: string;
  projectId: string;
  rootKey: string;
  memoryMiB: number;
  released: boolean;
}

function makeRootKey(projectId: string, rootHash: string): string {
  return `${projectId}:${rootHash}`;
}

/**
 * Docker 检查资源公平调度器：
 * - 全局并发上限、每项目并发上限、同工作树互斥、全局内存预算（均由可信配置控制）
 * - 跨项目轮询（round-robin）公平排队，避免单一项目独占资源
 * - 支持队列长度上限、队列等待超时、主动取消、撤权清理与异常退出后的幂等资源回收
 */
export class CheckScheduler {
  private readonly maxConcurrentGlobal: number;
  private readonly maxConcurrentPerProject: number;
  private readonly maxConcurrentPerRoot: number;
  private readonly maxMemoryMiB: number;
  private readonly maxQueueSize: number;
  private readonly queueTimeoutMs: number;
  private readonly rejectSameRootWhenBusy: boolean;
  private readonly now: () => number;

  private readonly active = new Map<string, ActiveSlot>();
  private readonly activePerProject = new Map<string, number>();
  private readonly activePerRoot = new Map<string, number>();
  private usedMemoryMiB = 0;

  // 按项目分桶实现跨项目轮询公平调度
  private readonly projectOrder: string[] = [];
  private readonly projectQueues = new Map<string, QueuedTicket[]>();
  private readonly ticketById = new Map<string, QueuedTicket>();
  private stopped = false;

  constructor(config?: CheckSchedulerConfig) {
    this.maxConcurrentGlobal = Math.max(
      1,
      config?.maxConcurrentGlobal ?? SCHEDULER_DEFAULTS.maxConcurrentGlobal,
    );
    this.maxConcurrentPerProject = Math.max(
      1,
      config?.maxConcurrentPerProject ??
        SCHEDULER_DEFAULTS.maxConcurrentPerProject,
    );
    this.maxConcurrentPerRoot = Math.max(
      1,
      config?.maxConcurrentPerRoot ?? SCHEDULER_DEFAULTS.maxConcurrentPerRoot,
    );
    this.maxMemoryMiB = Math.max(
      512,
      config?.maxMemoryMiB ?? SCHEDULER_DEFAULTS.maxMemoryMiB,
    );
    this.maxQueueSize = Math.max(
      0,
      config?.maxQueueSize ?? SCHEDULER_DEFAULTS.maxQueueSize,
    );
    this.queueTimeoutMs = Math.max(
      10,
      config?.queueTimeoutMs ?? SCHEDULER_DEFAULTS.queueTimeoutMs,
    );
    this.rejectSameRootWhenBusy = config?.rejectSameRootWhenBusy ?? true;
    this.now = config?.now ?? (() => Date.now());
  }

  getStats(): CheckSchedulerStats {
    return {
      activeGlobal: this.active.size,
      usedMemoryMiB: this.usedMemoryMiB,
      maxConcurrentGlobal: this.maxConcurrentGlobal,
      maxConcurrentPerProject: this.maxConcurrentPerProject,
      maxConcurrentPerRoot: this.maxConcurrentPerRoot,
      maxMemoryMiB: this.maxMemoryMiB,
      queuedTotal: this.ticketById.size,
      maxQueueSize: this.maxQueueSize,
    };
  }

  /**
   * 预检查是否允许提交到调度器（不占用资源）。
   * 同步拦截：服务停止、单任务内存超出全局预算上限、同工作树并发互斥、队列已满。
   */
  assertCanAccept(
    projectId: string,
    rootHash: string,
    memoryMiB: number,
  ): void {
    if (this.stopped) {
      throw new Denied("检查服务已停止");
    }
    if (memoryMiB > this.maxMemoryMiB) {
      throw new Denied(
        `项目检查内存需求（${memoryMiB} MiB）超过全局内存预算上限（${this.maxMemoryMiB} MiB）`,
      );
    }
    const rootKey = makeRootKey(projectId, rootHash);
    if (this.rejectSameRootWhenBusy && this.countRootOccupancy(rootKey) >= this.maxConcurrentPerRoot) {
      throw new Denied("当前工作区已有检查正在运行，请等待完成或先取消");
    }
    if (!this.canRunImmediately(projectId, rootKey, memoryMiB)) {
      if (this.ticketById.size >= this.maxQueueSize) {
        throw new Denied(
          `检查排队队列已满（上限 ${this.maxQueueSize}），请稍后重试`,
        );
      }
    }
  }

  /**
   * 申请执行资源租约。若当前资源充足则立即同步获得租约；否则进入跨项目公平排队。
   */
  acquire(req: AcquireRequest): {
    immediate?: SchedulerLease;
    promise: Promise<SchedulerLease>;
    queueInfo?: QueueInfo;
  } {
    this.assertCanAccept(req.projectId, req.rootHash, req.memoryMiB);
    if (req.signal?.aborted) {
      throw new QueueCancelledError("检查已取消");
    }

    const rootKey = makeRootKey(req.projectId, req.rootHash);
    if (
      this.ticketById.size === 0 &&
      this.canRunImmediately(req.projectId, rootKey, req.memoryMiB)
    ) {
      const lease = this.grantLease(req, rootKey, 0);
      return { immediate: lease, promise: Promise.resolve(lease) };
    }

    if (this.ticketById.size >= this.maxQueueSize) {
      throw new Denied(
        `检查排队队列已满（上限 ${this.maxQueueSize}），请稍后重试`,
      );
    }

    const enqueuedAt = this.now();
    let resolveFn!: (lease: SchedulerLease) => void;
    let rejectFn!: (err: Error) => void;
    let syncLease: SchedulerLease | undefined;
    const promise = new Promise<SchedulerLease>((resolve, reject) => {
      resolveFn = (lease) => {
        syncLease = lease;
        resolve(lease);
      };
      rejectFn = reject;
    });

    const ticket: QueuedTicket = {
      req,
      rootKey,
      enqueuedAt,
      settled: false,
      resolve: resolveFn,
      reject: rejectFn,
    };

    this.enqueueTicket(ticket);

    // 队列超时保护（在出队、取消或 stop() 时由 clearTimeout 清理）
    ticket.timer = setTimeout(() => {
      this.rejectTicket(ticket, new QueueTimeoutError("等待检查资源排队超时"));
    }, this.queueTimeoutMs);

    // 主动取消监听
    if (req.signal) {
      ticket.onAbort = () => {
        this.rejectTicket(ticket, new QueueCancelledError("检查已取消"));
      };
      req.signal.addEventListener("abort", ticket.onAbort, { once: true });
    }

    // 尝试立即调度（例如队列非空但其他项目因互斥/内存受阻，而当前项目可直接运行）
    this.dispatch();

    if (ticket.settled) {
      return {
        ...(syncLease ? { immediate: syncLease } : {}),
        promise,
      };
    }

    this.notifyQueuePositions();
    const queueInfo = this.getQueueInfo(req.checkId);
    return { promise, queueInfo };
  }

  /**
   * 查询指定任务当前的排队位置与等待原因。
   */
  getQueueInfo(checkId: string): QueueInfo | undefined {
    const ticket = this.ticketById.get(checkId);
    if (!ticket) return undefined;
    const ordered = this.flattenRoundRobinOrder();
    const idx = ordered.findIndex((t) => t.req.checkId === checkId);
    if (idx < 0) return undefined;
    return {
      position: idx + 1,
      queueLength: ordered.length,
      waitingReason: this.diagnoseWaitingReason(
        ticket.req.projectId,
        ticket.rootKey,
        ticket.req.memoryMiB,
      ),
    };
  }

  /**
   * 取消队列中的指定任务（若已运行则返回 false，由调用方通过 AbortController 终止容器）。
   */
  cancelQueued(checkId: string, reason = "检查已取消"): boolean {
    const ticket = this.ticketById.get(checkId);
    if (!ticket) return false;
    this.rejectTicket(ticket, new QueueCancelledError(reason));
    return true;
  }

  /**
   * 撤销某项目在队列中等待的所有任务（用于权限撤销或配置失效）。
   */
  cancelQueuedByProject(
    projectId: string,
    reason = "检查权限已撤销或配置变化",
  ): string[] {
    const queue = this.projectQueues.get(projectId);
    if (!queue || queue.length === 0) return [];
    const cancelledIds: string[] = [];
    for (const ticket of [...queue]) {
      cancelledIds.push(ticket.req.checkId);
      this.rejectTicket(ticket, new QueueCancelledError(reason));
    }
    return cancelledIds;
  }

  /**
   * 停止调度器，拒绝所有排队任务并禁止接收新任务。
   */
  stop(reason = "检查服务已停止"): void {
    this.stopped = true;
    for (const ticket of Array.from(this.ticketById.values())) {
      this.rejectTicket(ticket, new QueueCancelledError(reason));
    }
    this.projectOrder.length = 0;
    this.projectQueues.clear();
    this.ticketById.clear();
  }

  private countRootOccupancy(rootKey: string): number {
    let count = this.activePerRoot.get(rootKey) ?? 0;
    for (const ticket of this.ticketById.values()) {
      if (ticket.rootKey === rootKey) count++;
    }
    return count;
  }

  private canRunImmediately(
    projectId: string,
    rootKey: string,
    memoryMiB: number,
  ): boolean {
    if (this.active.size >= this.maxConcurrentGlobal) return false;
    if ((this.activePerProject.get(projectId) ?? 0) >= this.maxConcurrentPerProject) {
      return false;
    }
    if ((this.activePerRoot.get(rootKey) ?? 0) >= this.maxConcurrentPerRoot) {
      return false;
    }
    if (this.usedMemoryMiB + memoryMiB > this.maxMemoryMiB) return false;
    return true;
  }

  private diagnoseWaitingReason(
    projectId: string,
    rootKey: string,
    memoryMiB: number,
  ): QueueWaitingReason {
    if ((this.activePerRoot.get(rootKey) ?? 0) >= this.maxConcurrentPerRoot) {
      return "root_busy";
    }
    if ((this.activePerProject.get(projectId) ?? 0) >= this.maxConcurrentPerProject) {
      return "project_concurrency";
    }
    if (this.active.size >= this.maxConcurrentGlobal) {
      return "global_concurrency";
    }
    if (this.usedMemoryMiB + memoryMiB > this.maxMemoryMiB) {
      return "memory_budget";
    }
    return "global_concurrency";
  }

  private enqueueTicket(ticket: QueuedTicket): void {
    const pid = ticket.req.projectId;
    let bucket = this.projectQueues.get(pid);
    if (!bucket) {
      bucket = [];
      this.projectQueues.set(pid, bucket);
      this.projectOrder.push(pid);
    }
    bucket.push(ticket);
    this.ticketById.set(ticket.req.checkId, ticket);
  }

  private removeTicket(ticket: QueuedTicket): void {
    if (ticket.timer) {
      clearTimeout(ticket.timer);
      ticket.timer = undefined;
    }
    if (ticket.onAbort && ticket.req.signal) {
      ticket.req.signal.removeEventListener("abort", ticket.onAbort);
      ticket.onAbort = undefined;
    }
    this.ticketById.delete(ticket.req.checkId);
    const pid = ticket.req.projectId;
    const bucket = this.projectQueues.get(pid);
    if (bucket) {
      const idx = bucket.indexOf(ticket);
      if (idx >= 0) bucket.splice(idx, 1);
      if (bucket.length === 0) {
        this.projectQueues.delete(pid);
        const orderIdx = this.projectOrder.indexOf(pid);
        if (orderIdx >= 0) this.projectOrder.splice(orderIdx, 1);
      }
    }
  }

  private rejectTicket(ticket: QueuedTicket, err: Error): void {
    if (ticket.settled) return;
    ticket.settled = true;
    this.removeTicket(ticket);
    ticket.reject(err);
    this.dispatch();
    this.notifyQueuePositions();
  }

  private grantLease(
    req: AcquireRequest,
    rootKey: string,
    waitedMs: number,
  ): SchedulerLease {
    const slot: ActiveSlot = {
      checkId: req.checkId,
      projectId: req.projectId,
      rootKey,
      memoryMiB: req.memoryMiB,
      released: false,
    };
    this.active.set(req.checkId, slot);
    this.activePerProject.set(
      req.projectId,
      (this.activePerProject.get(req.projectId) ?? 0) + 1,
    );
    this.activePerRoot.set(
      rootKey,
      (this.activePerRoot.get(rootKey) ?? 0) + 1,
    );
    this.usedMemoryMiB += req.memoryMiB;

    const acquiredAt = this.now();
    return {
      checkId: req.checkId,
      projectId: req.projectId,
      rootHash: req.rootHash,
      memoryMiB: req.memoryMiB,
      acquiredAt,
      waitedMs,
      release: () => this.releaseSlot(slot),
    };
  }

  private releaseSlot(slot: ActiveSlot): void {
    if (slot.released) return;
    slot.released = true;
    this.active.delete(slot.checkId);

    const projCount = (this.activePerProject.get(slot.projectId) ?? 1) - 1;
    if (projCount <= 0) this.activePerProject.delete(slot.projectId);
    else this.activePerProject.set(slot.projectId, projCount);

    const rootCount = (this.activePerRoot.get(slot.rootKey) ?? 1) - 1;
    if (rootCount <= 0) this.activePerRoot.delete(slot.rootKey);
    else this.activePerRoot.set(slot.rootKey, rootCount);

    this.usedMemoryMiB = Math.max(0, this.usedMemoryMiB - slot.memoryMiB);

    if (!this.stopped) {
      this.dispatch();
      this.notifyQueuePositions();
    }
  }

  /**
   * 跨项目轮询（round-robin）调度：
   * 每次从队头项目取出一个可运行的任务；若成功调度且该项目仍有后续任务，将该项目轮转到队尾，
   * 确保多个项目之间公平交替获取执行资源。
   */
  private dispatch(): void {
    if (this.stopped || this.projectOrder.length === 0) return;

    let scanned = 0;
    while (
      this.projectOrder.length > 0 &&
      scanned < this.projectOrder.length &&
      this.active.size < this.maxConcurrentGlobal
    ) {
      const pid = this.projectOrder.shift()!;
      const bucket = this.projectQueues.get(pid);
      if (!bucket || bucket.length === 0) {
        this.projectQueues.delete(pid);
        continue;
      }

      // 优先选择该项目内队首可运行的任务（若队首因不同工作树/内存不满足，尝试同项目后续任务以防队头阻塞）
      let pickedIdx = -1;
      for (let i = 0; i < bucket.length; i++) {
        const cand = bucket[i];
        if (cand.settled) continue;
        if (
          this.canRunImmediately(
            cand.req.projectId,
            cand.rootKey,
            cand.req.memoryMiB,
          )
        ) {
          pickedIdx = i;
          break;
        }
      }

      if (pickedIdx < 0) {
        this.projectOrder.push(pid);
        scanned++;
        continue;
      }

      const ticket = bucket[pickedIdx];
      ticket.settled = true;
      this.removeTicket(ticket);

      // 若该项目仍有剩余任务，放到 projectOrder 队尾实现跨项目公平轮转
      if (this.projectQueues.has(pid) && !this.projectOrder.includes(pid)) {
        this.projectOrder.push(pid);
      } else if (this.projectQueues.has(pid)) {
        const curIdx = this.projectOrder.indexOf(pid);
        if (curIdx >= 0) {
          this.projectOrder.splice(curIdx, 1);
          this.projectOrder.push(pid);
        }
      }

      const waitedMs = Math.max(0, this.now() - ticket.enqueuedAt);
      const lease = this.grantLease(ticket.req, ticket.rootKey, waitedMs);
      ticket.resolve(lease);

      // 成功调度一个任务后重置扫描计数，继续尝试填充剩余并发/内存预算
      scanned = 0;
    }
  }

  private flattenRoundRobinOrder(): QueuedTicket[] {
    const result: QueuedTicket[] = [];
    const buckets = this.projectOrder
      .map((pid) => this.projectQueues.get(pid) ?? [])
      .filter((b) => b.length > 0);
    let depth = 0;
    while (true) {
      let added = false;
      for (const bucket of buckets) {
        if (depth < bucket.length) {
          result.push(bucket[depth]);
          added = true;
        }
      }
      if (!added) break;
      depth++;
    }
    return result;
  }

  private notifyQueuePositions(): void {
    const ordered = this.flattenRoundRobinOrder();
    const total = ordered.length;
    for (let i = 0; i < total; i++) {
      const ticket = ordered[i];
      if (ticket.settled) continue;
      ticket.req.onQueueUpdate?.({
        position: i + 1,
        queueLength: total,
        waitingReason: this.diagnoseWaitingReason(
          ticket.req.projectId,
          ticket.rootKey,
          ticket.req.memoryMiB,
        ),
      });
    }
  }
}
