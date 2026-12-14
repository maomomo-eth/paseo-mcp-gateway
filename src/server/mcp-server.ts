import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  CancelledNotificationSchema,
  isJSONRPCNotification,
  isJSONRPCRequest,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  idSchema,
  type CloudflaredBinaryInfo,
  type Config,
  type RelayPasswords,
} from "../shared/types";
import { Sandbox, Denied } from "./sandbox";
import { Audit } from "./audit-log";
import { Store } from "./config-store";
import { Bridge, type PaseoHostAdapter } from "./paseo-bridge";
import { agentTools } from "./tools/agent-tools";
import { GeminiOAuth } from "./gemini-oauth";
import { GostRelay } from "./gost-relay";
import {
  CloudflaredTunnel,
  resolveCloudflaredBinary,
  type CloudflaredOptions,
} from "./cloudflared";
import {
  CLOUDFLARED_ASSETS,
  CLOUDFLARED_VERSION,
  detectCloudflaredVersion,
  installCloudflared,
  isPlatformSupported,
  sanitizeInstallError,
  type InstallCloudflaredOptions,
} from "./cloudflared-installer";
import { fsTools } from "./tools/fs-tools";
import { gitTools } from "./tools/git-tools";
import { contextTools } from "./tools/context-tools";
import { SnapshotStore } from "./snapshot-store";
import { batchTools } from "./tools/batch-tools";
import { AGENT_CALL_TOOLS, Tasks } from "./tasks";
import { Checks, checkContainersIdle, type ChecksOptions } from "./checks";
import { GatewayMetrics } from "./metrics";
import { recover } from "./recovery";
import {
  analyzeWorktreeConflicts,
  inspectWorktreeLifecycle,
} from "./workspaces";

export type Register = <S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  fn: (args: z.output<z.ZodObject<S>>, signal: AbortSignal) => unknown,
) => void;

type TrackRequest = (
  requestId: string | number,
  signal: AbortSignal,
) => { signal: AbortSignal; cleanup: () => void };

function catalog(
  box: Sandbox,
  bridge: Bridge,
  audit: Audit,
  tasks: Tasks,
  checks: Checks,
  metrics: GatewayMetrics,
  snapshotStore: SnapshotStore,
  currentSubjectKey: () => string | undefined,
) {
  const writers = tasks.writers;
  const allowed = (name: string) =>
    !box.config().webFirst ||
    (name !== "paseo_spawn_agent" && name !== "paseo_send_prompt");
  const tools: Tool[] = [];
  const actions = new Map<
    string,
    (input: unknown, signal: AbortSignal) => unknown
  >();
  const add: Register = (name, description, shape, fn) => {
    const scoped = /^(fs_|git_|patch_preview$|apply_patch$|apply_and_verify$|project_run_check$|check_status$|check_cancel$)/.test(name);
    const fields = scoped ? {
      workspaceId: idSchema.optional().describe("git_worktree_list 返回的工作树 ID"),
      taskId: idSchema.optional().describe("继续已有任务时传入，自动定位工作树"),
    } : {};
    const schema = z.strictObject({ ...shape, ...fields });
    const inputSchema = z.toJSONSchema(schema, {
      io: "input",
      target: "draft-7",
    }) as Tool["inputSchema"];
    const readOnlyHint = [
      "list_allowed_projects",
      "fs_read_file",
      "fs_list_dir",
      "fs_search",
      "fs_read_batch",
      "patch_preview",
      "context_pack",
      "git_review",
      "git_branch_list",
      "task_resume",
      "task_board",
      "check_status",
      "git_diff",
      "git_log",
      "git_status",
      "git_worktree_list",
      "worktree_conflict_predict",
      "worktree_lifecycle",
      "gateway_metrics",
      "paseo_list_providers",
      "paseo_list_workspaces",
      "paseo_list_agents",
      "paseo_get_agent_status",
      "paseo_wait_agent",
    ].includes(name);
    tools.push({
      name,
      description,
      inputSchema,
      annotations: {
        readOnlyHint,
        destructiveHint: !readOnlyHint,
        idempotentHint: readOnlyHint,
        openWorldHint: name.startsWith("paseo_") || name === "git_push",
      },
    });
    actions.set(name, (input, signal) => {
      if (!allowed(name)) throw new Denied("网页优先模式已关闭 Agent 调度");
      const args = schema.safeParse(input);
      if (!args.success) {
        const field = args.error.issues[0]?.path.join(".");
        throw new Denied(
          field ? "参数无效：" + field : "参数无效或包含未知字段",
        );
      }
      if (signal.aborted) throw new Denied("请求已取消");
      const run = () => fn(args.data as Parameters<typeof fn>[0], signal);
      if (!scoped) return run();
      const { projectId, workspaceId, taskId } = args.data as {
        projectId: string; workspaceId?: string; taskId?: string;
      };
      const target = tasks.resolve(projectId, taskId, workspaceId);
      if (target) Object.assign(args.data, { workspaceId: target });
      return box.inWorkspace(projectId, target, async () => {
        if (readOnlyHint || name === "check_cancel") return run();
        const root = box.workspaceRoot(projectId);
        if (writers.has(root)) {
          metrics.recordConcurrencyRejection(true);
          throw new Denied("工作区正在写入，请稍后重试");
        }
        try {
          tasks.claim(projectId, root, taskId);
        } catch (err) {
          if (err instanceof Denied && /写租约|后台验证事务/.test(err.message)) {
            metrics.recordConcurrencyRejection(true);
          }
          throw err;
        }
        writers.set(root, "write");
        let releaseLease: (() => void) | undefined;
        const release = () => {
          writers.delete(root);
          releaseLease?.();
          releaseLease = undefined;
        };
        let pending: Promise<unknown> | undefined;
        try {
          const result = await run();
          if (name === "apply_and_verify") {
            pending = checks.pendingApply(result);
            if (pending) {
              releaseLease = tasks.holdLease(projectId, root, taskId);
            }
          }
          return result;
        } finally {
          // 后台验证仍可能回滚，直到事务结束才允许下一次写入。
          if (pending) void pending.then(release, release);
          else release();
        }
      });
    });
  };
  fsTools(add, box);
  batchTools(add, box, { snapshots: snapshotStore, getSubjectKey: currentSubjectKey });
  tasks.register(add);
  checks.register(add);
  gitTools(add, box, tasks, root => checks.hasActiveCheck(root));
  add(
    "worktree_conflict_predict",
    "只读预测多工作树及跨任务间的潜在与已确认冲突（不执行实际合并）",
    {
      projectId: idSchema,
      workspaceIds: z.array(idSchema).max(20).optional(),
    },
    ({ projectId, workspaceIds }) =>
      analyzeWorktreeConflicts(box, projectId, tasks, workspaceIds),
  );
  add(
    "worktree_lifecycle",
    "只读巡检工作树活动、任务、未合入提交和清理阻塞原因；可按工作树筛选，不执行清理",
    {
      projectId: idSchema,
      workspaceIds: z.array(idSchema).min(1).max(20).optional(),
    },
    ({ projectId, workspaceIds }) => inspectWorktreeLifecycle(box, projectId, tasks, {
      workspaceIds,
      isWriting: root => writers.has(root),
      isChecking: root => checks.hasActiveCheck(root),
    }),
  );
  add(
    "gateway_metrics",
    "获取网关脱敏运行统计元数据（调用次数、字节数、快照命中率、冲突与回滚计数等）",
    {},
    () => metrics.snapshot(tasks.completionStats()),
  );
  contextTools(
    add,
    box,
    (name, input, signal) => actions.get(name)!(input, signal),
    {
      tasks,
      snapshotStore,
      metrics,
      subjectKey: currentSubjectKey,
    },
  );
  agentTools(add, bridge);
  return (track: TrackRequest) => {
    const publicOrigin = box.config().server.publicOrigin;
    const server = new Server(
      {
        name: "paseo-mcp-gateway",
        title: "Paseo MCP Gateway",
        version: "1.0.0",
        ...(publicOrigin
          ? {
              icons: [
                {
                  src: new URL("/icon.png", publicOrigin).href,
                  mimeType: "image/png",
                  sizes: ["256x256"],
                },
              ],
            }
          : {}),
      },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.filter(t => allowed(t.name)),
    }));
    server.setRequestHandler(
      CallToolRequestSchema,
      async ({ params }, { signal, requestId }) => {
        const tracked = track(requestId, signal);
        const start = Date.now();
        const action = actions.get(params.name);
        const args = params.arguments ?? {};
        const projectId =
          idSchema.safeParse(args.projectId).data ??
          (typeof args.agentId === "string"
            ? bridge.projectOf(args.agentId)
            : undefined);
        let error: string | undefined;
        let result: unknown;
        let responseBytes = 0;
        const requestBytes = Buffer.byteLength(JSON.stringify(args), "utf8");
        try {
          if (!action) throw new Denied("未知工具");
          result = await action(args, tracked.signal);
          const text = JSON.stringify(result);
          if (text.length > 512000)
            throw new Denied("返回内容过大，请缩小范围");
          responseBytes = Buffer.byteLength(text, "utf8");
          return { content: [{ type: "text", text }] };
        } catch (e) {
          error =
            e instanceof Denied
              ? e.message
              : e instanceof z.ZodError
                ? "参数无效：" + e.issues[0]?.path.join(".")
                : "执行失败，请检查路径、文件编码、仓库或 Provider 状态";
          if (e instanceof Denied) {
            if (/并发|已有检查正在运行/.test(e.message)) {
              metrics.recordConcurrencyRejection(false);
            } else if (/哈希|expectedHash|已变化|冲突/.test(e.message)) {
              metrics.recordWriteConflict();
            }
          }
          responseBytes = Buffer.byteLength(error, "utf8");
          return { isError: true, content: [{ type: "text", text: error }] };
        } finally {
          tracked.cleanup();
          metrics.recordCall(requestBytes, responseBytes);
          const pending =
            params.name === "apply_and_verify"
              ? checks.pendingApply(result)
              : undefined;
          if (!error) {
            if (params.name === "fs_read_file") {
              metrics.recordFileReads(1);
            } else if (
              params.name === "fs_read_batch" &&
              result &&
              typeof result === "object" &&
              "files" in result &&
              Array.isArray((result as { files: unknown[] }).files)
            ) {
              metrics.recordFileReads(
                (result as { files: Array<{ sha256?: string }> }).files.filter(
                  (f) => !!f?.sha256,
                ).length,
              );
            }
            if (AGENT_CALL_TOOLS.has(params.name)) {
              metrics.recordAgentCall();
            }
            const rec =
              result && typeof result === "object"
                ? (result as {
                    deduplicated?: boolean;
                    status?: string;
                    apply?: { rolledBack?: boolean };
                  })
                : undefined;
            if (rec?.deduplicated) {
              metrics.recordIdempotentHit();
            }
            if (!pending) {
              if (params.name === "apply_and_verify" && !rec?.deduplicated && rec?.apply?.rolledBack) {
                metrics.recordAutoRollback();
              }
              const isWriteTool = [
                "fs_write_file",
                "fs_edit_file",
                "fs_delete_file",
                "fs_move_file",
                "fs_batch_edit",
                "apply_patch",
              ].includes(params.name);
              const isPassedApply =
                params.name === "apply_and_verify" &&
                !rec?.deduplicated &&
                !rec?.apply?.rolledBack &&
                rec?.status === "passed";
              if ((isWriteTool && !args.dryRun) || isPassedApply) {
                metrics.recordFileWrites(1);
              }
            }
          }
          const taskId =
            typeof args.taskId === "string" && action && !params.name.startsWith("task_")
              ? args.taskId
              : undefined;
          const record = (ok: boolean, value?: unknown) => {
            if (!taskId) return;
            try {
              tasks.record(taskId, params.name, args, ok, value);
            } catch {
              // 统计落盘失败不能让已完成的写入被客户端重试。
              error ??= "任务统计保存失败";
            }
          };
          if (pending) {
            void pending.then(
              (value) => {
                const rec = value as
                  | { status?: string; apply?: { rolledBack?: boolean } }
                  | undefined;
                if (rec?.apply?.rolledBack) metrics.recordAutoRollback();
                const passed = rec?.status === "passed";
                if (passed && !rec?.apply?.rolledBack) metrics.recordFileWrites(1);
                record(passed, value);
              },
              () => record(false),
            );
          } else {
            record(!error, result);
          }
          const summary = Object.keys(args)
            .filter((k) => /^[a-zA-Z]{1,24}$/.test(k))
            .slice(0, 10)
            .join(", ");
          audit.record({
            timestamp: new Date().toISOString(),
            durationMs: Date.now() - start,
            projectId,
            tool: action ? params.name : "unknown",
            summary,
            ok: !error,
            error,
          });
        }
      },
    );
    return server;
  };
}

type Cancel = (reason?: string, closeServer?: boolean, notifySdk?: boolean) => void;
export type GatewayOptions = {
  cloudflared?: CloudflaredOptions;
  installer?: Partial<InstallCloudflaredOptions>;
  snapshotStore?: SnapshotStore;
  leaseMs?: number;
  checks?: ChecksOptions;
};
export class Gateway {
  readonly tasks: Tasks;
  readonly box: Sandbox;
  readonly checks: Checks;
  readonly bridge: Bridge;
  readonly audit: Audit;
  readonly metrics: GatewayMetrics;
  readonly snapshotStore: SnapshotStore;
  readonly relay: GostRelay;
  readonly cloudflared: CloudflaredTunnel;
  private readonly installerOpts: Partial<InstallCloudflaredOptions>;
  private cfInstallState: {
    installing: boolean;
    progress?: CloudflaredBinaryInfo["progress"];
    error?: string;
  } = { installing: false };
  private cfInstallPromise?: Promise<void>;
  private proxy?: ReturnType<typeof createServer>;
  private oauth?: GeminiOAuth;
  private inflight = new Map<string, Set<Cancel>>();
  private makeServer: ReturnType<typeof catalog>;
  private pending = Promise.resolve();
  private stopped = false;
  private error?: string;
  private revocationEpoch = 0;
  private currentSessionKey() {
    if (this.stopped || !this.oauth) return undefined;
    const session = this.store.getSession();
    return session && session.expiresAt > Math.floor(Date.now() / 1000)
      ? `${this.oauth.origin}:${session.client.client_id}:${this.revocationEpoch}`
      : undefined;
  }
  // 高危 Agent 创建前仍按 accessHash 核验令牌未轮换，保持严格撤权与既有测试兼容。
  private currentAccessSessionKey() {
    if (this.stopped || !this.oauth) return undefined;
    const session = this.store.getSession();
    return session && session.expiresAt > Math.floor(Date.now() / 1000)
      ? `${this.oauth.origin}:${session.accessHash}`
      : undefined;
  }
  private cancelAllInflight(reason = "unauthorized") {
    for (const group of this.inflight.values())
      for (const cancel of group) cancel(reason, true);
    this.inflight.clear();
  }
  private cancelSessionInflight(sessionKey: string, reason = "unauthorized") {
    const prefix = sessionKey + ":";
    for (const [key, group] of this.inflight) {
      if (key.startsWith(prefix)) {
        this.inflight.delete(key);
        for (const cancel of group) cancel(reason, true);
      }
    }
  }
  private cancelInflight(
    sessionKey: string,
    requestId: string | number,
    reason = "cancelled",
  ): boolean {
    const key = this.cancelKey(sessionKey, requestId);
    // 不同聊天可以共享授权并独立分配 ID。跨请求取消必须唯一命中，歧义取消严禁误杀。
    const group = this.inflight.get(key);
    if (!group || group.size === 0) return false;
    if (group.size > 1) {
      this.metrics.recordConcurrencyRejection(false);
      return false;
    }
    for (const cancel of group) cancel(reason, false);
    return true;
  }
  constructor(
    readonly store: Store,
    adapter: PaseoHostAdapter,
    options: GatewayOptions = {},
  ) {
    const box = new Sandbox(() => store.config, store.dir);
    this.box = box;
    this.audit = new Audit(store.dir);
    this.metrics = new GatewayMetrics();
    const getSubjectKey = () => this.currentSessionKey();
    this.snapshotStore = options.snapshotStore ?? new SnapshotStore({ subjectProvider: getSubjectKey });
    this.relay = new GostRelay(store.dir);
    this.cloudflared = new CloudflaredTunnel(store.dir, options.cloudflared);
    this.installerOpts = options.installer ?? {};
    this.tasks = new Tasks(box, { leaseMs: options.leaseMs });
    this.checks = new Checks(box, {
      ...options.checks,
      snapshotStore: this.snapshotStore,
      getSubjectKey,
    });
    this.bridge = new Bridge(box, adapter, () => this.currentAccessSessionKey(), this.tasks);
    this.makeServer = catalog(
      box,
      this.bridge,
      this.audit,
      this.tasks,
      this.checks,
      this.metrics,
      this.snapshotStore,
      getSubjectKey,
    );
  }
  async cloudflaredBinaryInfo(): Promise<CloudflaredBinaryInfo> {
    const resolved = resolveCloudflaredBinary(
      this.store.dir,
      this.cloudflared.systemPaths,
    );
    const version = resolved.ok
      ? await detectCloudflaredVersion(resolved.path)
      : undefined;
    const supported = isPlatformSupported(
      this.installerOpts.platform,
      this.installerOpts.arch,
      this.installerOpts.assets ?? CLOUDFLARED_ASSETS,
    );
    return {
      installed: resolved.ok,
      source: resolved.ok ? resolved.source : "none",
      version,
      pinnedVersion: CLOUDFLARED_VERSION,
      supported,
      installing: this.cfInstallState.installing,
      progress: this.cfInstallState.progress,
      error: this.cfInstallState.error,
    };
  }
  async startCloudflaredInstall(): Promise<CloudflaredBinaryInfo> {
    if (this.stopped) throw new Denied("网关已停止");
    if (this.cfInstallState.installing) {
      throw new Denied("cloudflared 正在安装中，请稍候");
    }
    const supported = isPlatformSupported(
      this.installerOpts.platform,
      this.installerOpts.arch,
      this.installerOpts.assets ?? CLOUDFLARED_ASSETS,
    );
    if (!supported) {
      throw new Denied("当前系统架构暂不支持自动下载 cloudflared");
    }
    const proxy =
      this.installerOpts.proxy ?? this.store.cloudflaredSocksProxy();
    this.cfInstallState = {
      installing: true,
      progress: { stage: "downloading", downloaded: 0 },
    };
    this.cfInstallPromise = (async () => {
      try {
        await installCloudflared(this.store.dir, {
          ...this.installerOpts,
          proxy,
          onProgress: (progress) => {
            if (this.cfInstallState.installing) {
              this.cfInstallState = { installing: true, progress };
            }
          },
        });
        this.cfInstallState = { installing: false };
        await this.enqueue(async () => {
          if (
            !this.stopped &&
            this.proxy &&
            this.store.config.server.enabled &&
            this.store.config.server.cloudflared
          ) {
            await this.cloudflared.stop();
            await this.syncCloudflared(this.store.config);
          }
        });
      } catch (err) {
        this.cfInstallState = {
          installing: false,
          error: sanitizeInstallError(err),
        };
      }
    })();
    void this.cfInstallPromise.finally(() => {
      this.cfInstallPromise = undefined;
    });
    return this.cloudflaredBinaryInfo();
  }
  state() {
    return {
      config: this.store.config,
      running: !!this.proxy?.listening && !!this.oauth,
      error: this.error,
    };
  }
  pair() {
    if (!this.oauth || !this.proxy?.listening)
      throw new Denied("请先启用公网入口");
    return this.oauth.pair();
  }
  revoke() {
    if (this.oauth) this.oauth.revoke();
    else this.store.saveSession();
    this.cancelAllInflight();
    this.proxy?.closeAllConnections();
    return this.state();
  }
  private async listen(port: number) {
    const http = createServer((req, res) => {
      if (http !== this.proxy || !this.publicApp) {
        res.writeHead(503).end();
        return;
      }
      this.publicApp(req, res);
    });
    http.maxConnections = 64;
    http.requestTimeout = 15000;
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(port, "127.0.0.1", resolve);
    });
    return http;
  }
  private publicApp?: ReturnType<GeminiOAuth["app"]>;
  private prepare(origin: string) {
    const oauth = origin
      ? new GeminiOAuth(
          origin,
          this.store,
          (_prevAccessHash, reason, prevClientId) => {
            if (reason !== "revoked") return;
            const prevEpoch = this.revocationEpoch;
            this.revocationEpoch += 1;
            if (prevClientId) {
              const prevKey = `${origin}:${prevClientId}:${prevEpoch}`;
              this.snapshotStore.invalidateBySubject?.(prevKey);
              this.cancelSessionInflight(prevKey, "session_invalidated");
            }
          },
          (reason) => {
            this.metrics.recordAuthFailure(reason);
          },
        )
      : undefined;
    const app = oauth?.app(async (req, res) => {
      if (this.oauth !== oauth) {
        this.metrics.recordAuthFailure("session_mismatch");
        res.set("X-Gateway-Auth-Reason", "session_mismatch");
        res.sendStatus(401);
        return;
      }
      await this.serve(req, res, req.body);
    });
    return { oauth, app };
  }
  private syncRelay({ server }: Config) {
    return this.relay.sync(server.proxyPort, this.store.relayPayload());
  }
  private async syncCloudflared({ server }: Config) {
    const payload =
      server.enabled && server.cloudflared
        ? this.store.cloudflaredPayload()
        : undefined;
    await this.cloudflared.sync(payload);
    if (server.enabled && server.cloudflared && !payload && !this.stopped) {
      this.cloudflared.status = "invalid";
    }
  }
  private enqueue<T>(fn: () => Promise<T>) {
    const job = this.pending.then(fn);
    this.pending = job.then(
      () => {},
      () => {},
    );
    return job;
  }
  start() {
    return this.enqueue(async () => {
      if (this.stopped) return;
      await recover(this.store.dir, true, checkContainersIdle);
      if (this.stopped) return;
      const { server } = this.store.config;
      if (
        !server.enabled ||
        (!server.publicOrigin && !server.gostRelay && !server.cloudflared)
      )
        return;
      try {
        const { oauth, app } = this.prepare(server.publicOrigin);
        const proxy = await this.listen(server.proxyPort);
        if (this.stopped) {
          this.close(proxy);
          return;
        }
        oauth?.restoreClient();
        this.proxy = proxy;
        this.oauth = oauth;
        this.publicApp = app;
        if (server.gostRelay) await this.syncRelay(this.store.config);
        if (server.cloudflared) await this.syncCloudflared(this.store.config);
        if (this.stopped) {
          await Promise.all([this.relay.stop(), this.cloudflared.stop()]);
        }
      } catch {
        this.error = "监听失败，请检查端口是否被占用";
      }
    });
  }
  private close(http: ReturnType<typeof createServer>) {
    http.close();
    http.closeAllConnections();
  }
  stop() {
    this.stopped = true;
    this.checks.stop();
    this.cancelAllInflight();
    return this.enqueue(async () => {
      await Promise.all([this.relay.stop(), this.cloudflared.stop()]);
      if (this.proxy) this.close(this.proxy);
      this.oauth?.clearPending();
      this.proxy = undefined;
      this.oauth = undefined;
      this.publicApp = undefined;
    });
  }
  update(input: unknown, passwords?: RelayPasswords) {
    return this.enqueue(async () => {
      if (this.stopped) throw new Denied("网关已停止");
      const old = this.store.config;
      const next = this.store.validate(input);
      const prev = this.proxy;
      const origin = next.server.enabled ? next.server.publicOrigin : "";
      const prepared =
        origin &&
        origin === this.oauth?.origin &&
        old.server.proxyPort === next.server.proxyPort
          ? { oauth: this.oauth, app: this.publicApp }
          : this.prepare(origin);
      let proxy: typeof this.proxy;
      try {
        if (
          origin ||
          (next.server.enabled &&
            (next.server.gostRelay || next.server.cloudflared))
        )
          proxy =
            prev?.listening && old.server.proxyPort === next.server.proxyPort
              ? prev
              : await this.listen(next.server.proxyPort);
        if (this.stopped) throw new Denied("网关已停止");
        this.store.save(next, passwords);
      } catch (e) {
        if (proxy && proxy !== prev) this.close(proxy);
        throw e;
      }
      if (this.oauth !== prepared.oauth) {
        this.revocationEpoch += 1;
        this.oauth?.clearPending();
        this.cancelAllInflight();
        prev?.closeAllConnections();
        prepared.oauth?.restoreClient();
      }
      this.proxy = proxy;
      this.oauth = prepared.oauth;
      this.publicApp = prepared.app;
      // 与 WEB2-B 集成预留：项目移除或撤销 runChecks 时通知 Checks 清理队列/检查。
      const revokeProject = (
        this.checks as { revokeProject?: (projectId: string) => void }
      ).revokeProject?.bind(this.checks);
      if (revokeProject) {
        const nextById = new Map(next.projects.map((p) => [p.id, p]));
        for (const prevProject of old.projects) {
          const updated = nextById.get(prevProject.id);
          if (!updated || !updated.permissions.runChecks) {
            revokeProject(prevProject.id);
          }
        }
      }
      if (prev !== proxy || !next.server.enabled || !next.server.gostRelay)
        await this.relay.stop();
      if (prev !== proxy || !next.server.enabled || !next.server.cloudflared)
        await this.cloudflared.stop();
      if (prev && prev !== proxy) this.close(prev);
      if (this.stopped) {
        await Promise.all([this.relay.stop(), this.cloudflared.stop()]);
        if (this.proxy) this.close(this.proxy);
        this.proxy = undefined;
        this.oauth = undefined;
        this.publicApp = undefined;
        throw new Denied("网关已停止");
      }
      if (proxy && next.server.enabled && next.server.gostRelay)
        await this.syncRelay(next);
      if (proxy && next.server.enabled && next.server.cloudflared)
        await this.syncCloudflared(next);
      this.error = undefined;
      return this.state();
    });
  }
  private cancelKey(sessionKey: string, requestId: string | number) {
    return `${sessionKey}:${typeof requestId}:${String(requestId)}`;
  }
  private async serve(
    req: IncomingMessage,
    res: ServerResponse,
    data: unknown,
  ) {
    const sessionKey = this.currentSessionKey();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    const batchCancels = new Map<
      string | number,
      (reason?: string, closeServer?: boolean, notifySdk?: boolean) => void
    >();
    const toolControllers = new Map<string | number, AbortController>();
    const pendingIds = new Set<string | number>();
    const cancelledIds = new Set<string | number>();
    let hadCancelled = false;
    let sdkOnMessage: typeof transport.onmessage;
    let server!: ReturnType<Gateway["makeServer"]>;
    const maybeClose = () => {
      queueMicrotask(() => {
        if (hadCancelled && pendingIds.size === 0 && !res.writableEnded) {
          void server.close();
        }
      });
    };
    const cleanupRequest = (requestId: string | number) => {
      const cancel = batchCancels.get(requestId);
      batchCancels.delete(requestId);
      toolControllers.delete(requestId);
      if (sessionKey && cancel) {
        const key = this.cancelKey(sessionKey, requestId);
        const group = this.inflight.get(key);
        if (group?.delete(cancel) && !group.size) this.inflight.delete(key);
      }
    };
    const registerRequest = (requestId: string | number) => {
      pendingIds.add(requestId);
      const key = sessionKey ? this.cancelKey(sessionKey, requestId) : undefined;
      const cancel = (
        reason = "cancelled",
        closeServer = false,
        notifySdk = true,
      ) => {
        const firstCancel = !cancelledIds.has(requestId);
        cancelledIds.add(requestId);
        hadCancelled = true;
        pendingIds.delete(requestId);
        const controller = toolControllers.get(requestId);
        if (controller && !controller.signal.aborted) controller.abort();
        cleanupRequest(requestId);
        if (notifySdk && firstCancel) {
          sdkOnMessage?.({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId, reason },
          });
        }
        if (closeServer) void server.close();
        else maybeClose();
      };
      batchCancels.set(requestId, cancel);
      if (key) {
        const group = this.inflight.get(key) ?? new Set<Cancel>();
        group.add(cancel);
        this.inflight.set(key, group);
      }
      if (!sessionKey || this.currentSessionKey() !== sessionKey) {
        cancel("unauthorized", true, true);
      } else if (cancelledIds.has(requestId)) {
        cancel("cancelled", false, true);
      }
      return cancel;
    };
    server = this.makeServer((requestId, signal) => {
      const controller = new AbortController();
      toolControllers.set(requestId, controller);
      if (!batchCancels.has(requestId) && !cancelledIds.has(requestId)) {
        registerRequest(requestId);
      }
      const onAbort = () => {
        if (!controller.signal.aborted) controller.abort();
        if (!cancelledIds.has(requestId)) {
          batchCancels.get(requestId)?.("cancelled", false, false);
        }
      };
      if (!sessionKey || this.currentSessionKey() !== sessionKey) {
        if (!controller.signal.aborted) controller.abort();
        batchCancels.get(requestId)?.("unauthorized", true, true);
      } else if (signal.aborted || cancelledIds.has(requestId)) {
        if (!controller.signal.aborted) controller.abort();
        batchCancels.get(requestId)?.("cancelled", false, false);
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      return {
        signal: controller.signal,
        cleanup: () => {
          signal.removeEventListener("abort", onAbort);
          if (toolControllers.get(requestId) === controller)
            toolControllers.delete(requestId);
        },
      };
    });
    res.once("close", () => {
      if (!res.writableEnded) {
        for (const cancel of Array.from(batchCancels.values()))
          cancel("disconnected", true, true);
      } else {
        for (const id of Array.from(batchCancels.keys())) cleanupRequest(id);
      }
      void server.close();
    });
    await server.connect(transport);
    const sdkSend = transport.send.bind(transport);
    transport.send = async (message, options) => {
      const msgId =
        message &&
        typeof message === "object" &&
        "id" in message &&
        (typeof message.id === "string" || typeof message.id === "number")
          ? message.id
          : undefined;
      if (msgId !== undefined && cancelledIds.has(msgId)) {
        pendingIds.delete(msgId);
        cleanupRequest(msgId);
        maybeClose();
        return;
      }
      try {
        return await sdkSend(message, options);
      } finally {
        if (msgId !== undefined) {
          pendingIds.delete(msgId);
          cleanupRequest(msgId);
        }
        maybeClose();
      }
    };
    sdkOnMessage = transport.onmessage;
    transport.onmessage = (message, extra) => {
      if (isJSONRPCRequest(message)) {
        registerRequest(message.id);
      } else if (sessionKey && isJSONRPCNotification(message)) {
        const parsed = CancelledNotificationSchema.safeParse(message);
        if (parsed.success && parsed.data.params.requestId !== undefined) {
          const targetId = parsed.data.params.requestId;
          const reason = parsed.data.params.reason ?? "cancelled";
          const localCancel = batchCancels.get(targetId);
          if (localCancel) {
            localCancel(reason, false, false);
          } else if (this.cancelInflight(sessionKey, targetId, reason)) {
            cancelledIds.add(targetId);
          }
        }
      }
      sdkOnMessage?.(message, extra);
    };
    await transport.handleRequest(req, res, data);
  }
}
