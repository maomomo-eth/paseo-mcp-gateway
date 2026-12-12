import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { endpoint, idSchema, type Config } from "../shared/types";
import { Sandbox, Denied } from "./sandbox";
import { Audit } from "./audit-log";
import { Store, token } from "./config-store";
import { Bridge, type PaseoHostAdapter } from "./paseo-bridge";
import { agentTools } from "./tools/agent-tools";
import { fsTools } from "./tools/fs-tools";
import { gitTools } from "./tools/git-tools";

export type Register = <S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  fn: (args: z.output<z.ZodObject<S>>, signal: AbortSignal) => unknown,
) => void;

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
    tools.push({ name, description, inputSchema });
    actions.set(name, (input, signal) => fn(schema.parse(input), signal));
  };
  fsTools(add, box);
  gitTools(add, box);
  agentTools(add, bridge);
  return () => {
    const server = new Server(
      { name: "paseo-mcp-gateway", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    server.setRequestHandler(
      CallToolRequestSchema,
      async ({ params }, { signal }) => {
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
          const text = JSON.stringify(await action(args, signal));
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

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 5 * 1024 * 1024) throw new Denied("请求过大");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

export class Gateway {
  readonly audit: Audit;
  private server?: ReturnType<typeof createServer>;
  private makeServer: ReturnType<typeof catalog>;
  private pending = Promise.resolve();
  private error?: string;
  constructor(
    readonly store: Store,
    adapter: PaseoHostAdapter,
  ) {
    const box = new Sandbox(() => store.config, store.dir);
    this.audit = new Audit(store.dir);
    this.makeServer = catalog(box, new Bridge(box, adapter), this.audit);
  }
  state() {
    return {
      config: this.store.config,
      running: !!this.server?.listening,
      error: this.error,
    };
  }
  private async listen(cfg: Config) {
    const http = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(400);
        res.end();
      });
    });
    http.maxConnections = 64;
    http.requestTimeout = 15000;
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(cfg.server.port, cfg.server.host, () => resolve());
    });
    return http;
  }
  async start() {
    if (this.store.config.server.enabled) {
      try {
        this.server = await this.listen(this.store.config);
      } catch {
        this.error = "监听失败，请检查端口是否被占用";
      }
    }
  }
  private close(http = this.server) {
    if (http) {
      http.close();
      http.closeAllConnections();
    }
  }
  async stop() {
    await this.pending;
    this.close();
    this.server = undefined;
  }
  update(input?: unknown) {
    const job = this.pending.then(async () => {
      const old = this.store.config;
      const next =
        input === undefined ? structuredClone(old) : this.store.validate(input);
      if (input === undefined) next.server.authToken = token();
      else if (next.server.authToken !== old.server.authToken)
        throw new Denied("凭证已变更，请刷新");
      const before = this.server;
      const after = !next.server.enabled
        ? undefined
        : before?.listening && endpoint(next.server) === endpoint(old.server)
          ? before
          : await this.listen(next);
      try {
        this.store.save(next);
      } catch (e) {
        if (after && after !== before) this.close(after);
        throw e;
      }
      this.server = after;
      this.error = undefined;
      if (before && before !== after) {
        // 管理请求可能来自旧端口，先允许响应写完。
        before.close();
        setTimeout(() => before.closeAllConnections(), 500).unref();
      }
      return this.state();
    });
    this.pending = job.then(
      () => {},
      () => {},
    );
    return job;
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const mcp = req.url === "/mcp";
    const auth = Buffer.from(req.headers.authorization ?? "");
    const valid = () => {
      const expected = Buffer.from(
        "Bearer " +
          (mcp ? this.store.config.server.authToken : this.store.admin),
      );
      return auth.length === expected.length && timingSafeEqual(auth, expected);
    };
    res.setHeader("Cache-Control", "no-store");
    if (!valid()) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end("Unauthorized");
      return;
    }
    const url = new URL(endpoint(this.store.config.server));
    if (
      (req.headers.host !== url.host &&
        req.headers.host !==
          url.hostname + ":" + this.store.config.server.port) ||
      (req.headers.origin !== undefined && req.headers.origin !== url.origin)
    ) {
      res.writeHead(403).end();
      return;
    }
    const data =
      (req.method === "POST" || req.method === "PUT") &&
      req.url !== "/admin/reset-token"
        ? await body(req)
        : undefined;
    if (!valid() || !this.store.config.server.enabled) {
      res.writeHead(401).end();
      return;
    }
    if (!mcp) {
      let result: unknown;
      switch (req.method + " " + req.url) {
        case "GET /admin/config":
          result = this.state();
          break;
        case "PUT /admin/config":
          result = await this.update(data);
          break;
        case "POST /admin/reset-token":
          result = await this.update();
          break;
        case "GET /admin/logs":
          result = this.audit.recent();
          break;
        default:
          res.writeHead(404).end();
          return;
      }
      res
        .writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
        .end(JSON.stringify(result));
      return;
    }
    const server = this.makeServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.once("close", () => {
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, data);
  }
}
