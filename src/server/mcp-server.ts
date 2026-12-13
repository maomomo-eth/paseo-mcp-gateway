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
import { idSchema, type Config, type RelayPasswords } from "../shared/types";
import { Sandbox, Denied } from "./sandbox";
import { Audit } from "./audit-log";
import { Store } from "./config-store";
import { Bridge, type PaseoHostAdapter } from "./paseo-bridge";
import { agentTools } from "./tools/agent-tools";
import { GeminiOAuth } from "./gemini-oauth";
import { GostRelay } from "./gost-relay";
import { fsTools } from "./tools/fs-tools";
import { gitTools } from "./tools/git-tools";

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

function catalog(box: Sandbox, bridge: Bridge, audit: Audit) {
  const tools: Tool[] = [];
  const actions = new Map<
    string,
    (input: unknown, signal: AbortSignal) => unknown
  >();
  const add: Register = (name, description, shape, fn) => {
    const schema = z.strictObject(shape);
    const inputSchema = z.toJSONSchema(schema, {
      io: "input",
      target: "draft-7",
    }) as Tool["inputSchema"];
    const readOnlyHint = [
      "list_allowed_projects",
      "fs_read_file",
      "fs_list_dir",
      "fs_search",
      "git_diff",
      "git_log",
      "git_status",
      "git_worktree_list",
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
      annotations: { readOnlyHint, destructiveHint: !readOnlyHint },
    });
    actions.set(name, (input, signal) => {
      const args = schema.safeParse(input);
      if (!args.success) {
        const field = args.error.issues[0]?.path.join(".");
        throw new Denied(
          field ? "参数无效：" + field : "参数无效或包含未知字段",
        );
      }
      return fn(args.data, signal);
    });
  };
  fsTools(add, box);
  gitTools(add, box);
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
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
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
        try {
          if (!action) throw new Denied("未知工具");
          const text = JSON.stringify(await action(args, tracked.signal));
          if (text.length > 512000)
            throw new Denied("返回内容过大，请缩小范围");
          return { content: [{ type: "text", text }] };
        } catch (e) {
          error =
            e instanceof Denied
              ? e.message
              : e instanceof z.ZodError
                ? "参数无效：" + e.issues[0]?.path.join(".")
                : "执行失败，请检查路径、文件编码、仓库或 Provider 状态";
          return { isError: true, content: [{ type: "text", text: error }] };
        } finally {
          tracked.cleanup();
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

export class Gateway {
  readonly audit: Audit;
  readonly relay: GostRelay;
  private proxy?: ReturnType<typeof createServer>;
  private oauth?: GeminiOAuth;
  private inflight = new Map<
    string,
    (reason?: string, closeServer?: boolean) => void
  >();
  private makeServer: ReturnType<typeof catalog>;
  private pending = Promise.resolve();
  private stopped = false;
  private error?: string;
  private currentSessionKey() {
    if (this.stopped || !this.oauth) return undefined;
    const session = this.store.getSession();
    return session && session.expiresAt > Math.floor(Date.now() / 1000)
      ? `${this.oauth.origin}:${session.accessHash}`
      : undefined;
  }
  private cancelAllInflight(reason = "unauthorized") {
    for (const cancel of Array.from(this.inflight.values()))
      cancel(reason, true);
    this.inflight.clear();
  }
  private cancelSessionInflight(sessionKey: string, reason = "unauthorized") {
    const prefix = sessionKey + ":";
    for (const [key, cancel] of Array.from(this.inflight)) {
      if (key.startsWith(prefix)) {
        this.inflight.delete(key);
        cancel(reason, true);
      }
    }
  }
  private cancelInflight(
    sessionKey: string,
    requestId: string | number,
    reason = "cancelled",
  ) {
    const key = this.cancelKey(sessionKey, requestId);
    const cancel = this.inflight.get(key);
    if (cancel) {
      this.inflight.delete(key);
      cancel(reason, false);
    }
  }
  constructor(
    readonly store: Store,
    adapter: PaseoHostAdapter,
  ) {
    const box = new Sandbox(() => store.config, store.dir);
    this.audit = new Audit(store.dir);
    this.relay = new GostRelay(store.dir);
    this.makeServer = catalog(
      box,
      new Bridge(box, adapter, () => this.currentSessionKey()),
      this.audit,
    );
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
      ? new GeminiOAuth(origin, this.store, (prevAccessHash) => {
          if (prevAccessHash)
            this.cancelSessionInflight(
              `${origin}:${prevAccessHash}`,
              "session_invalidated",
            );
        })
      : undefined;
    const app = oauth?.app(async (req, res) => {
      if (this.oauth !== oauth) {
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
      const { server } = this.store.config;
      if (!server.enabled || (!server.publicOrigin && !server.gostRelay))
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
        if (this.stopped) await this.relay.stop();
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
    this.cancelAllInflight();
    return this.enqueue(async () => {
      await this.relay.stop();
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
        if (origin || (next.server.enabled && next.server.gostRelay))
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
        this.oauth?.clearPending();
        this.cancelAllInflight();
        prev?.closeAllConnections();
        prepared.oauth?.restoreClient();
      }
      this.proxy = proxy;
      this.oauth = prepared.oauth;
      this.publicApp = prepared.app;
      if (prev !== proxy || !next.server.gostRelay) await this.relay.stop();
      if (prev && prev !== proxy) this.close(prev);
      if (this.stopped) {
        if (this.proxy) this.close(this.proxy);
        this.proxy = undefined;
        this.oauth = undefined;
        this.publicApp = undefined;
        throw new Denied("网关已停止");
      }
      if (proxy && next.server.gostRelay) await this.syncRelay(next);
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
        if (this.inflight.get(key) === cancel) this.inflight.delete(key);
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
        this.inflight.get(key)?.("replaced", false);
        this.inflight.set(key, cancel);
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
          } else {
            cancelledIds.add(targetId);
            this.cancelInflight(sessionKey, targetId, reason);
          }
        }
      }
      sdkOnMessage?.(message, extra);
    };
    await transport.handleRequest(req, res, data);
  }
}
