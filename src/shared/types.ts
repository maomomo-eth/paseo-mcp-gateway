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
  allowAgentOrchestration: flag,
});
export type Permission = keyof z.infer<typeof permissionsSchema>;
export const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const list = z.array(z.string().trim().min(1).max(256)).max(64);
export const projectSchema = z.strictObject({
  id: idSchema,
  name: z.string().trim().min(1).max(120),
  rootPath: z.string().min(1).max(4096),
  permissions: permissionsSchema,
  allowedProviders: list.default([]),
  denyGlobs: list.default(defaultDeny),
});
export const configSchema = z.strictObject({
  server: z.strictObject({
    enabled: z.boolean().default(true),
    host: z.enum(["127.0.0.1", "::1"]).default("127.0.0.1"),
    port: z.number().int().min(1).max(65535).default(6768),
    authToken: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  }),
  projects: z.array(projectSchema).max(100).default([]),
  maxConcurrentAgents: z.number().int().min(1).max(20).default(3),
});
export type Config = z.infer<typeof configSchema>;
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
    z.object({ action: z.literal("reset") }),
    z.object({ action: z.literal("save"), config: configSchema }),
  ]),
  output: z.object({
    config: configSchema,
    running: z.boolean(),
    error: z.string().optional(),
  }),
});
export const recent = defineRpc({
  name: "gateway.recent",
  input: z.object({}),
  output: z.array(auditSchema),
});
export function endpoint({ host, port }: Config["server"]) {
  return "http://" + (host === "::1" ? "[::1]" : host) + ":" + port + "/mcp";
}
