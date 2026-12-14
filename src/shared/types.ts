import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const defaultDeny = [
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/.git/config",
  "**/node_modules/**",
];
const flag = z.boolean().default(false);
export const permissionsSchema = z.strictObject({
  fsRead: flag,
  fsWrite: flag,
  fsDelete: flag,
  gitRead: flag,
  gitWrite: flag,
  gitPush: flag,
  allowWorktreeAccess: flag,
  runChecks: flag,
  allowAgentOrchestration: flag,
});
export type Permission = keyof z.infer<typeof permissionsSchema>;
export const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const list = z.array(z.string().trim().min(1).max(256)).max(64);
const defaultModes = z
  .array(
    z
      .string()
      .trim()
      .regex(
        /^(?:[a-zA-Z0-9_.-]{1,100}\/)?[a-zA-Z0-9_.:-]{1,100}$/,
        "请填写 modeId 或 Provider/modeId",
      ),
  )
  .max(64)
  .refine(
    (values) => {
      const providers = values.map((s) => (s.includes("/") ? s.split("/")[0] : ""));
      return new Set(providers).size === values.length;
    },
    "每个 Provider 和通用默认模式只能各填一项",
  );
const rulesSchema = z.strictObject({
  allowedProviders: list.default([]),
  allowedModes: list.default([]),
  defaultModes: defaultModes.default([]),
  denyGlobs: list.default([]),
});
export type Rules = z.infer<typeof rulesSchema>;
export const checkMemoryOptions = [512, 1024, 2048, 4096] as const;
export const checkMemorySchema = z.literal(checkMemoryOptions).default(1024);
export const projectSchema = rulesSchema.extend({
  id: idSchema,
  name: z.string().trim().min(1).max(120),
  rootPath: z.string().min(1).max(4096),
  permissions: permissionsSchema,
  checkMemoryMiB: checkMemorySchema,
  checkImage: z.string().trim().max(200).regex(/^(?:[a-z0-9][a-z0-9._/:-]*(?:@sha256:[a-f0-9]{64})?)?$/).optional(),
  denyGlobs: list.default(defaultDeny),
});
const relayHost = z
  .string()
  .trim()
  .max(253)
  .regex(/^[a-zA-Z0-9_.:-]*$/);
const relayEndpoint = z.strictObject({
  host: relayHost.default(""),
  port: z.int().min(1).max(65535),
  username: z.string().max(255).default(""),
  hasPassword: z.boolean().default(false),
});
const socksSchema = relayEndpoint.extend({
  enabled: z.boolean().default(false),
  port: relayEndpoint.shape.port.default(1080),
});
export const relaySchema = relayEndpoint.extend({
  port: relayEndpoint.shape.port.default(8420),
  transport: z.enum(["tcp", "tls"]).default("tls"),
  serverName: relayHost.default(""),
  mux: z.union([z.literal(1), z.literal(2)]).default(1),
  socks: socksSchema.prefault({}),
});
export type RelaySettings = z.infer<typeof relaySchema>;
export const cloudflaredSchema = z.strictObject({
  hasToken: z.boolean().default(false),
  protocol: z.enum(["auto", "quic", "http2"]).default("auto"),
  edgeIpVersion: z.enum(["auto", "4", "6"]).default("auto"),
  socks: socksSchema.prefault({}),
});
export type CloudflaredSettings = z.infer<typeof cloudflaredSchema>;
export const relayPasswords = z.strictObject({
  relay: z.string().max(255).optional(),
  socks: z.string().max(255).optional(),
  cloudflaredToken: z.string().max(4096).optional(),
  cloudflaredSocks: z.string().max(255).optional(),
  clearCloudflaredToken: z.boolean().optional(),
});
export type RelayPasswords = z.infer<typeof relayPasswords>;
export const configSchema = z.strictObject({
  server: z.strictObject({
    enabled: z.boolean().default(true),
    publicOrigin: z
      .string()
      .trim()
      .max(260)
      .regex(
        /^$|^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
      )
      .default(""),
    proxyPort: z.int().min(1024).max(65535).default(6769),
    gostRelay: z.boolean().default(false),
    gostRemotePort: z.int().min(1024).max(65535).default(16769),
    cloudflared: z.boolean().default(false),
  }),
  relay: relaySchema.prefault({}),
  cloudflared: cloudflaredSchema.prefault({}),
  globalRules: rulesSchema.prefault({}),
  projects: z.array(projectSchema).max(100).default([]),
  worktreeRoot: z.string().trim().max(4096).default(""),
  maxConcurrentAgents: z.number().int().min(1).max(20).default(3),
  webFirst: z.boolean().default(true),
});
export type Config = z.infer<typeof configSchema>;
const recoverySchema = z.strictObject({
  eligible: z.int(), bytes: z.number(), removed: z.int(), freed: z.number(),
  skipped: z.int(), errors: z.int(),
});
export const storageManagement = defineRpc({
  name: "gateway.storage",
  input: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("inspect") }),
    z.strictObject({ action: z.literal("cleanup"), confirmed: z.literal(true) }),
    z.strictObject({ action: z.literal("retention"), days: z.int().min(0).max(3650), confirmed: z.literal(true) }),
  ]),
  output: z.strictObject({
    days: z.int().min(0).max(3650),
    runs: recoverySchema,
    trash: recoverySchema,
    worktrees: z.array(z.strictObject({
      projectId: idSchema, workspaceId: idSchema, branch: z.string().nullable(),
      main: z.boolean(), bytes: z.number(), partial: z.boolean(),
      openTasks: z.int(), closedTasks: z.int(),
    })),
    worktreeRoot: z.string(),
  }),
});
export type Project = z.infer<typeof projectSchema>;
export const auditSchema = z.object({
  timestamp: z.string(),
  tool: z.string(),
  projectId: z.string().optional(),
  summary: z.string(),
  durationMs: z.number(),
  ok: z.boolean(),
  error: z.string().optional(),
});
export type AuditEntry = z.infer<typeof auditSchema>;
export const management = defineRpc({
  name: "gateway.manage",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("get") }),
    z.object({ action: z.literal("revoke") }),
    z.object({
      action: z.literal("save"),
      config: configSchema,
      passwords: relayPasswords.optional(),
    }),
  ]),
  output: z.object({
    config: configSchema,
    running: z.boolean(),
    error: z.string().optional(),
  }),
});
const relayStatusSchema = z.enum([
  "off",
  "connecting",
  "connected",
  "retrying",
  "invalid",
  "failed",
]);
export type RelayStatus = z.infer<typeof relayStatusSchema>;
export const relayStatus = defineRpc({
  name: "gateway.relay",
  input: z.object({}),
  output: relayStatusSchema,
});
export const cloudflaredStatusSchema = z.enum([
  "off",
  "connecting",
  "connected",
  "retrying",
  "invalid",
  "missing",
  "failed",
]);
export type CloudflaredStatus = z.infer<typeof cloudflaredStatusSchema>;
export const cloudflaredStatus = defineRpc({
  name: "gateway.cloudflared",
  input: z.object({}),
  output: cloudflaredStatusSchema,
});
export const cloudflaredBinaryInfoSchema = z.object({
  installed: z.boolean(),
  source: z.enum(["data", "system", "none"]),
  version: z.string().optional(),
  pinnedVersion: z.string(),
  supported: z.boolean(),
  installing: z.boolean(),
  progress: z
    .object({
      stage: z.enum(["downloading", "verifying", "extracting"]),
      downloaded: z.number(),
      total: z.number().optional(),
    })
    .optional(),
  error: z.string().optional(),
});
export type CloudflaredBinaryInfo = z.infer<
  typeof cloudflaredBinaryInfoSchema
>;
export const cloudflaredBinary = defineRpc({
  name: "gateway.cloudflared.binary",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("info") }),
    z.object({ action: z.literal("install") }),
  ]),
  output: cloudflaredBinaryInfoSchema,
});
export const pairing = defineRpc({
  name: "gateway.pair",
  input: z.object({}),
  output: z.object({ code: z.string(), expiresAt: z.number() }),
});
export const recent = defineRpc({
  name: "gateway.recent",
  input: z.object({}),
  output: z.array(auditSchema),
});
export const taskBoard = defineRpc({
  name: "gateway.tasks",
  input: z.object({}),
  output: z.array(z.object({
    projectId: idSchema, taskId: idSchema, workspaceId: idSchema.optional(),
    linkedPath: z.string().optional(), workspaceCleaned: z.boolean().optional(),
    goal: z.string(), summary: z.string(), status: z.enum(["open", "closed"]),
    changedFiles: z.array(z.string()), updatedAt: z.number(), leaseUntil: z.number(),
    stats: z.object({ calls: z.number(), failed: z.number(), writes: z.number() }),
    agentCalls: z.number(), lastCheck: z.string().optional(),
  })),
});
export const closeTask = defineRpc({
  name: "gateway.tasks.close",
  input: z.strictObject({
    projectId: idSchema, taskId: idSchema, workspaceId: idSchema.optional(),
    status: z.enum(["open", "closed"]), updatedAt: z.int().nonnegative(),
    cleanup: z.boolean(),
    deletion: z.strictObject({
      discardChanges: z.literal(true),
      otherOpenTasks: z.array(z.strictObject({
        taskId: idSchema, updatedAt: z.int().nonnegative(),
      })).max(200),
    }).optional(),
  }),
  output: z.object({ cleaned: z.boolean() }),
});
export const delegateTask = defineRpc({
  name: "gateway.delegate",
  input: z.strictObject({
    goal: z.string(), summary: z.string(),
    projectId: idSchema, taskId: idSchema,
    provider: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/),
    model: z.string().trim().min(1).max(200).optional(),
  }),
  output: z.object({ agentId: z.string() }),
});
