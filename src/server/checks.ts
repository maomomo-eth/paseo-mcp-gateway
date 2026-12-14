import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { idSchema, type Project } from "../shared/types";
import { Denied, Sandbox, existing } from "./sandbox";
import type { Register } from "./mcp-server";
import { readRawFile, sha256Hex } from "./tools/fs-tools";
import {
  BATCH_LIMITS,
  batchEditOpSchema,
  commitPlannedChanges,
  expectedHashesSchema,
  planBatchEdit,
  planUnifiedPatch,
  type CommittedTransaction,
} from "./tools/batch-tools";

const execFileAsync = promisify(execFile);
const noFollow = fs.constants.O_NOFOLLOW ?? 0;

// 固定允许的 npm 检查脚本白名单，禁止执行任意命令或自定义参数
export const CHECK_KINDS = ["test", "typecheck", "lint", "build"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
export const checkKindSchema = z.enum(CHECK_KINDS);

export const operationIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9._:-]{1,120}$/, "无效的 operationId");

export const checkIdSchema = z
  .string()
  .regex(/^chk_[a-zA-Z0-9_-]{8,80}$/, "无效的 checkId");

export const TRUSTED_IMAGE_RE =
  /^[a-z0-9][a-z0-9._/:-]{0,199}(?:@sha256:[a-f0-9]{64})?$/;

export const CHECK_LIMITS = {
  maxConcurrentGlobal: 2,
  maxConcurrentPerRoot: 1,
  defaultTimeoutMs: 120_000,
  minTimeoutMs: 5_000,
  maxTimeoutMs: 300_000,
  maxCopyFiles: 5_000,
  maxCopyFileBytes: 2 * 1024 * 1024,
  maxCopyTotalBytes: 64 * 1024 * 1024,
  maxOutputBytes: 256 * 1024,
  maxReceipts: 200,
  maxLocations: 20,
  maxHighlights: 10,
  maxLineChars: 200,
} as const;

// ==================== Schema 导出 ====================

export const projectRunCheckShape = {
  projectId: idSchema,
  check: checkKindSchema,
  background: z.boolean().default(false),
  timeoutMs: z
    .int()
    .min(CHECK_LIMITS.minTimeoutMs)
    .max(CHECK_LIMITS.maxTimeoutMs)
    .default(CHECK_LIMITS.defaultTimeoutMs),
  operationId: operationIdSchema.optional(),
};
export const projectRunCheckSchema = z.strictObject(projectRunCheckShape);
export type ProjectRunCheckInput = z.output<typeof projectRunCheckSchema>;

export const applyAndVerifyShape = {
  projectId: idSchema,
  operations: z
    .array(batchEditOpSchema)
    .min(1)
    .max(BATCH_LIMITS.maxEditFiles)
    .optional(),
  patch: z.string().min(1).max(BATCH_LIMITS.maxPatchBytes).optional(),
  strip: z.int().min(0).max(5).optional(),
  createDirs: z.boolean().default(true),
  allowDelete: z.boolean().default(false),
  expectedHashes: expectedHashesSchema.optional(),
  checks: z
    .array(checkKindSchema)
    .min(1)
    .max(CHECK_KINDS.length),
  rollbackOnFailure: z.boolean().default(true),
  background: z.boolean().default(false).describe("多步或耗时检查建议开启，返回后用 check_status 查询终态及回滚结果"),
  timeoutMs: z
    .int()
    .min(CHECK_LIMITS.minTimeoutMs)
    .max(CHECK_LIMITS.maxTimeoutMs)
    .default(CHECK_LIMITS.defaultTimeoutMs),
  operationId: operationIdSchema.optional(),
};
export const applyAndVerifySchema = z.strictObject(applyAndVerifyShape);
export type ApplyAndVerifyInput = z.output<typeof applyAndVerifySchema>;

export const checkStatusShape = {
  projectId: idSchema,
  checkId: checkIdSchema.optional(),
  operationId: operationIdSchema.optional(),
};
export const checkStatusSchema = z.strictObject(checkStatusShape);
export type CheckStatusInput = z.output<typeof checkStatusSchema>;

export const checkCancelShape = {
  projectId: idSchema,
  checkId: checkIdSchema.optional(),
  operationId: operationIdSchema.optional(),
};
export const checkCancelSchema = z.strictObject(checkCancelShape);
export type CheckCancelInput = z.output<typeof checkCancelSchema>;

// ==================== 类型定义 ====================

export type CheckRunStatus =
  | "queued"
  | "running"
  | "passed"
  | "failed"
  | "timed_out"
  | "cancelled";

export interface FailureLocation {
  file: string;
  line?: number;
  column?: number;
  code?: string;
  message: string;
}

export interface CheckSummary {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  outputTruncated: boolean;
  failureCount: number;
  locations: FailureLocation[];
  highlights: string[];
}

export interface CheckStepReceipt {
  check: CheckKind;
  status: CheckRunStatus;
  exitCode: number | null;
  durationMs: number;
  summary?: CheckSummary;
}

export interface CheckReceipt {
  checkId: string;
  kind: "check" | "apply_and_verify";
  projectId: string;
  rootHash: string;
  operationId?: string;
  fingerprint: string;
  checks: CheckKind[];
  status: CheckRunStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  steps: CheckStepReceipt[];
  apply?: {
    mode: "batch_edit" | "patch";
    filesChanged: number;
    created: number;
    modified: number;
    deleted: number;
    rolledBack: boolean;
    rollbackError?: string;
  };
}

export interface CheckReceiptResponse extends CheckReceipt {
  deduplicated?: boolean;
  alreadyFinished?: boolean;
}

interface CheckConfig {
  rootHash: string;
  checkImage: string;
  checkMemoryMiB: Project["checkMemoryMiB"];
}

export interface DockerRunRequest {
  image: string;
  memoryMiB: Project["checkMemoryMiB"];
  containerName: string;
  workDir: string;
  check: CheckKind;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
}

export interface DockerRunOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
}

export interface DockerRunner {
  verifyLocalImage(
    image: string,
    signal?: AbortSignal,
  ): Promise<{ imageId: string }>;
  runCheck(req: DockerRunRequest): Promise<DockerRunOutcome>;
  forceRemoveContainer?(containerName: string): Promise<void>;
}

export interface ChecksOptions {
  runner?: DockerRunner;
  maxConcurrentGlobal?: number;
  maxConcurrentPerRoot?: number;
  now?: () => number;
}

// ==================== Docker 安全参数与默认执行器 ====================

export function validateTrustedImageName(raw: string | undefined): string {
  const image = raw?.trim() ?? "";
  if (!image) {
    throw new Denied(
      "项目未配置可信本地检查镜像（checkImage），拒绝回退到宿主执行",
    );
  }
  if (
    image.startsWith("-") ||
    image.includes("..") ||
    image.includes("::") ||
    image.endsWith(":") ||
    image.endsWith("/") ||
    !TRUSTED_IMAGE_RE.test(image)
  ) {
    throw new Denied("项目检查镜像名称无效或不符合可信本地镜像格式");
  }
  return image;
}

export function buildDockerRunArgs(
  req: Pick<DockerRunRequest, "image" | "memoryMiB" | "containerName" | "workDir" | "check">,
): string[] {
  // 给 npm、临时文件和 Node 堆外内存保留四分之一的容器预算。
  const heapMiB = req.memoryMiB * 3 / 4;
  return [
    "run",
    "--rm",
    "--init",
    "--pull=never",
    "--network=none",
    "--user=65532:65532",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--read-only",
    "--pids-limit=128",
    `--memory=${req.memoryMiB}m`,
    `--memory-swap=${req.memoryMiB}m`,
    "--cpus=1",
    "--tmpfs=/tmp:rw,noexec,nosuid,size=64m",
    // 集成测试需要执行副本中生成的模拟程序；宿主输入仍只读，/tmp 仍禁止执行。
    "--tmpfs=/workspace:rw,exec,nosuid,nodev,size=256m,uid=65532,gid=65532",
    "--workdir=/workspace",
    "--name",
    req.containerName,
    "-v",
    `${req.workDir}:/input:ro`,
    "-e",
    "HOME=/tmp",
    "-e",
    "npm_config_cache=/tmp/.npm",
    "-e",
    `NODE_OPTIONS=--max-old-space-size=${heapMiB}`,
    "-e",
    "CI=true",
    "-e",
    "LANG=C.UTF-8",
    "-e",
    "LC_ALL=C.UTF-8",
    "--entrypoint=/bin/sh",
    req.image,
    "-ec",
    'cp -R /input/. /workspace/; exec npm run "$1"',
    "check",
    req.check,
  ];
}

function cleanDockerEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    DOCKER_HOST: process.env.DOCKER_HOST,
  };
}

class DefaultDockerRunner implements DockerRunner {
  async verifyLocalImage(
    image: string,
    signal?: AbortSignal,
  ): Promise<{ imageId: string }> {
    try {
      const { stdout } = await execFileAsync(
        "docker",
        ["image", "inspect", "--format", "{{.Id}}", image],
        {
          timeout: 10_000,
          maxBuffer: 64 * 1024,
          encoding: "utf8",
          env: cleanDockerEnv(),
          signal,
        },
      );
      const imageId = stdout.trim();
      if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) {
        throw new Denied(`本地未找到检查镜像：${image}`);
      }
      return { imageId };
    } catch (err) {
      if (err instanceof Denied) throw err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        throw new Denied("本地 Docker 不可用，拒绝回退到宿主执行");
      }
      if (signal?.aborted) {
        throw new Denied("检查已取消");
      }
      throw new Denied(
        `本地可信镜像校验失败（需先在本地准备镜像且确保 Docker 可用）：${image}`,
      );
    }
  }

  async forceRemoveContainer(containerName: string): Promise<void> {
    try {
      await execFileAsync("docker", ["rm", "-f", containerName], {
        timeout: 10_000,
        maxBuffer: 32 * 1024,
        encoding: "utf8",
        env: cleanDockerEnv(),
      });
    } catch {
      // 容器已退出或自动清理时忽略
    }
  }

  runCheck(req: DockerRunRequest): Promise<DockerRunOutcome> {
    return new Promise<DockerRunOutcome>((resolve, reject) => {
      if (req.signal.aborted) {
        resolve({
          exitCode: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          cancelled: true,
          truncated: false,
        });
        return;
      }

      const args = buildDockerRunArgs(req);
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn("docker", args, {
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          env: cleanDockerEnv(),
        });
      } catch {
        reject(new Denied("启动本地 Docker 容器失败，拒绝回退到宿主执行"));
        return;
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let cancelled = false;
      let settled = false;

      const collect = (chunks: Buffer[], chunk: Buffer) => {
        const remaining = req.maxOutputBytes - totalBytes;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
          truncated = true;
        } else {
          chunks.push(chunk);
          totalBytes += chunk.length;
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => collect(stdoutChunks, chunk));
      child.stderr?.on("data", (chunk: Buffer) => collect(stderrChunks, chunk));

      const killContainer = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // 忽略已退出子进程
        }
        void this.forceRemoveContainer(req.containerName);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killContainer();
      }, req.timeoutMs);

      const onAbort = () => {
        cancelled = true;
        killContainer();
      };
      req.signal.addEventListener("abort", onAbort, { once: true });

      const cleanupListeners = () => {
        clearTimeout(timer);
        req.signal.removeEventListener("abort", onAbort);
      };

      child.once("error", (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (err.code === "ENOENT") {
          reject(new Denied("本地 Docker 不可用，拒绝回退到宿主执行"));
        } else {
          reject(new Denied("执行本地 Docker 检查容器失败"));
        }
      });

      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve({
          exitCode: code,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timedOut,
          cancelled,
          truncated,
        });
      });
    });
  }
}

// ==================== 脱敏与失败位置提取 ====================

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function redactText(raw: string, extraPaths: string[] = []): string {
  let text = raw.replace(ANSI_RE, "");
  for (const p of extraPaths) {
    if (p) text = text.split(p).join("<redacted-path>");
  }
  return text
    .replace(/-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g, "[REDACTED_KEY]")
    .replace(/-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----/g, "[REDACTED_KEY]")
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
    .replace(
      /\b(authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|token)\s*([:=])\s*([^\s,;'"`]+)/gi,
      "$1$2[REDACTED]",
    )
    .replace(
      /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
      "[REDACTED]",
    )
    .replace(/([a-z]+:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]")
    .replace(/\/workspace\//g, "")
    .replace(/(?:\/(?:home|Users|root|tmp|var|etc|private|opt)\/[^\s:'"()[\]]+)/g, "<redacted-path>")
    .replace(/[A-Za-z]:\\(?:Users|Windows|ProgramData|Temp)\\[^\s:'"()[\]]+/gi, "<redacted-path>");
}

function sanitizeRelativeFile(rawFile: string): string | undefined {
  let clean = rawFile
    .trim()
    .replace(/^file:\/\//, "")
    .replace(/^\/workspace\//, "")
    .replace(/^\.\//, "")
    .replace(/\\/g, "/");
  if (!clean || clean.startsWith("/") || /^[a-zA-Z]:/.test(clean)) return undefined;
  if (clean.includes("..") || clean.includes("\0") || clean.startsWith("<redacted"))
    return undefined;
  if (/^\.?env|node_modules\/|\.git\/|\.pem$|\.key$/i.test(clean)) return undefined;
  return clean.slice(0, 180);
}

function clipMessage(text: string, extraPaths: string[] = []): string {
  const clean = redactText(text, extraPaths).replace(/\s+/g, " ").trim();
  if (clean.length <= CHECK_LIMITS.maxLineChars) return clean;
  return clean.slice(0, CHECK_LIMITS.maxLineChars - 1) + "…";
}

// 匹配常见 TypeScript / ESLint / Node test / Vitest / Jest 报错位置
const LOC_PATTERNS: Array<{
  re: RegExp;
  extract: (m: RegExpExecArray) => {
    file: string;
    line: number;
    column?: number;
    code?: string;
    message: string;
  };
}> = [
  // src/a.ts(12,5): error TS2322: ...
  {
    re: /^([^\s()<>:]+)\((\d+),(\d+)\):\s*(?:error|warning)\s+([A-Z]+\d+):\s*(.+)$/,
    extract: (m) => ({
      file: m[1],
      line: Number(m[2]),
      column: Number(m[3]),
      code: m[4],
      message: m[5],
    }),
  },
  // src/a.ts:12:5 - error TS2322: ...
  {
    re: /^([^\s()<>:]+):(\d+):(\d+)\s*-\s*(?:error|warning)\s+([A-Z]+\d+):\s*(.+)$/,
    extract: (m) => ({
      file: m[1],
      line: Number(m[2]),
      column: Number(m[3]),
      code: m[4],
      message: m[5],
    }),
  },
  // src/a.ts:12:5: message 或 src/a.ts:12:5 message
  {
    re: /^([^\s()<>:]+\.[a-zA-Z0-9]{1,8}):(\d+):(\d+):?\s+(.+)$/,
    extract: (m) => ({
      file: m[1],
      line: Number(m[2]),
      column: Number(m[3]),
      message: m[4],
    }),
  },
  // node:test / stack frame: at ... (/workspace/src/a.ts:12:5) 或 test at tests/a.test.ts:12:1
  {
    re: /(?:test at |at\s+(?:[^\s()]+\s+\()?)(?:file:\/\/)?([^\s()<>:]+\.[a-zA-Z0-9]{1,8}):(\d+):(\d+)\)?/,
    extract: (m) => ({
      file: m[1],
      line: Number(m[2]),
      column: Number(m[3]),
      message: m[0],
    }),
  },
];

const HIGHLIGHT_RE =
  /\b(?:error|failed|fail|assertionerror|syntaxerror|typeerror|ts\d{4}|✖|not ok)\b/i;

export function summarizeCheckOutput(
  outcome: DockerRunOutcome,
  extraRedactPaths: string[] = [],
): CheckSummary {
  const passed =
    !outcome.timedOut && !outcome.cancelled && outcome.exitCode === 0;
  const combined = `${outcome.stderr}\n${outcome.stdout}`;
  const rawLines = combined.split(/\r?\n/);

  const locations: FailureLocation[] = [];
  const seenLoc = new Set<string>();
  const highlights: string[] = [];
  const seenHighlight = new Set<string>();

  for (const rawLine of rawLines) {
    const cleanLine = rawLine.replace(ANSI_RE, "").trim();
    if (!cleanLine) continue;

    let matchedLoc = false;
    if (locations.length < CHECK_LIMITS.maxLocations) {
      for (const p of LOC_PATTERNS) {
        const m = p.re.exec(cleanLine);
        if (!m) continue;
        const parsed = p.extract(m);
        const rel = sanitizeRelativeFile(parsed.file);
        if (!rel) continue;
        const key = `${rel}:${parsed.line}:${parsed.column ?? 0}:${parsed.code ?? ""}`;
        if (!seenLoc.has(key)) {
          seenLoc.add(key);
          locations.push({
            file: rel,
            line: parsed.line,
            ...(parsed.column ? { column: parsed.column } : {}),
            ...(parsed.code ? { code: parsed.code } : {}),
            message: clipMessage(parsed.message, extraRedactPaths),
          });
        }
        matchedLoc = true;
        break;
      }
    }

    if (
      !passed &&
      !matchedLoc &&
      highlights.length < CHECK_LIMITS.maxHighlights &&
      HIGHLIGHT_RE.test(cleanLine)
    ) {
      const clipped = clipMessage(cleanLine, extraRedactPaths);
      if (clipped && !seenHighlight.has(clipped)) {
        seenHighlight.add(clipped);
        highlights.push(clipped);
      }
    }
  }

  return {
    passed,
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    cancelled: outcome.cancelled,
    outputTruncated: outcome.truncated,
    failureCount: passed ? 0 : Math.max(locations.length, highlights.length, 1),
    locations,
    highlights,
  };
}

// ==================== 持久化回执存储（不持久化原始日志） ====================

interface StoredReceiptFile {
  version: 1;
  receipts: CheckReceipt[];
}

class ReceiptStore {
  private readonly dir: string;
  private readonly file: string;
  private receipts: CheckReceipt[] = [];

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, ".checks");
    this.file = path.join(this.dir, "receipts.json");
    this.load();
  }

  private load() {
    if (!existing(this.file)?.isFile()) {
      this.receipts = [];
      return;
    }
    try {
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredReceiptFile>;
      if (!Array.isArray(parsed.receipts)) {
        this.receipts = [];
        return;
      }
      let dirty = false;
      const nowIso = new Date().toISOString();
      this.receipts = parsed.receipts
        .slice(-CHECK_LIMITS.maxReceipts)
        .map((rec) => {
          // 网关重启后，遗留的未完成状态统一收敛为失败，防止僵尸状态
          if (rec.status === "queued" || rec.status === "running") {
            dirty = true;
            return {
              ...rec,
              status: "failed" as const,
              finishedAt: rec.finishedAt ?? nowIso,
              error: rec.error ?? "网关重启导致检查中断",
            };
          }
          return rec;
        });
      if (dirty) this.flush();
    } catch {
      this.receipts = [];
    }
  }

  private flush() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const payload: StoredReceiptFile = {
      version: 1,
      receipts: this.receipts.slice(-CHECK_LIMITS.maxReceipts),
    };
    const tmp = path.join(this.dir, `receipts.${randomUUID()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, this.file);
  }

  save(receipt: CheckReceipt) {
    const clone: CheckReceipt = JSON.parse(JSON.stringify(receipt));
    const idx = this.receipts.findIndex((r) => r.checkId === clone.checkId);
    if (idx >= 0) {
      this.receipts[idx] = clone;
    } else {
      this.receipts.push(clone);
      if (this.receipts.length > CHECK_LIMITS.maxReceipts) {
        this.receipts.splice(0, this.receipts.length - CHECK_LIMITS.maxReceipts);
      }
    }
    this.flush();
  }

  findByCheckId(
    projectId: string,
    rootHash: string,
    checkId: string,
  ): CheckReceipt | undefined {
    const rec = this.receipts.find(
      (r) =>
        r.checkId === checkId &&
        r.projectId === projectId &&
        r.rootHash === rootHash,
    );
    return rec ? (JSON.parse(JSON.stringify(rec)) as CheckReceipt) : undefined;
  }

  findByOperationId(
    projectId: string,
    rootHash: string,
    operationId: string,
  ): CheckReceipt | undefined {
    const rec = this.receipts.find(
      (r) =>
        r.operationId === operationId &&
        r.projectId === projectId &&
        r.rootHash === rootHash,
    );
    return rec ? (JSON.parse(JSON.stringify(rec)) as CheckReceipt) : undefined;
  }
}

// ==================== 隔离临时副本准备 ====================

interface IsolatedCopy {
  copyDir: string;
  copiedFiles: number;
  copiedBytes: number;
  cleanup: () => void;
}

function prepareIsolatedCopy(
  box: Sandbox,
  projectId: string,
  checks: CheckKind[],
): IsolatedCopy {
  const root = box.validatePath(projectId, ".", "fsRead");
  const runsBase = path.join(box.dataDir, ".checks", "runs");
  fs.mkdirSync(runsBase, { recursive: true, mode: 0o700 });
  const copyDir = fs.mkdtempSync(path.join(runsBase, "run-"));
  fs.chmodSync(copyDir, 0o755);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(copyDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  };

  let copiedFiles = 0;
  let copiedBytes = 0;

  try {
    const walk = (srcDir: string, dstDir: string) => {
      const handle = fs.opendirSync(srcDir);
      try {
        for (let entry; (entry = handle.readSync());) {
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          // 根目录的构建产物不作为验证输入，保留源码树内的同名目录。
          if (srcDir === root && entry.isDirectory() && entry.name === "dist")
            continue;
          if (!entry.isFile() && !entry.isDirectory()) continue;
          const srcPath = path.join(srcDir, entry.name);
          let safeSrc: string;
          try {
            safeSrc = box.validatePath(projectId, srcPath, "fsRead");
          } catch {
            // 命中黑名单、符号链接、硬链接或特殊文件一律跳过，绝不带入隔离副本
            continue;
          }
          const dstPath = path.join(dstDir, entry.name);
          if (entry.isDirectory()) {
            fs.mkdirSync(dstPath, { mode: 0o755 });
            walk(safeSrc, dstPath);
          } else {
            copiedFiles++;
            if (copiedFiles > CHECK_LIMITS.maxCopyFiles) {
              throw new Denied(
                `工作区文件数超过检查副本上限（最多 ${CHECK_LIMITS.maxCopyFiles} 个）`,
              );
            }
            let rawInfo: ReturnType<typeof readRawFile>;
            try {
              rawInfo = readRawFile(safeSrc, CHECK_LIMITS.maxCopyFileBytes);
            } catch (err) {
              if (!(err instanceof Denied)) throw err;
              const relative = path.relative(root, safeSrc).split(path.sep).join("/");
              throw new Denied(`${err.message}：${relative}`);
            }
            copiedBytes += rawInfo.bytes;
            if (copiedBytes > CHECK_LIMITS.maxCopyTotalBytes) {
              throw new Denied("工作区源码体积超过检查副本上限（64 MiB）");
            }
            const fd = fs.openSync(
              dstPath,
              fs.constants.O_WRONLY |
                fs.constants.O_CREAT |
                fs.constants.O_EXCL |
                noFollow,
              0o644,
            );
            try {
              fs.writeFileSync(fd, rawInfo.data);
              fs.fchmodSync(fd, 0o644);
            } finally {
              fs.closeSync(fd);
            }
          }
        }
      } finally {
        handle.closeSync();
      }
    };

    walk(root, copyDir);

    // 校验临时副本中的 package.json 存在且包含请求的固定脚本
    const pkgPath = path.join(copyDir, "package.json");
    if (!existing(pkgPath)?.isFile()) {
      throw new Denied("项目根目录缺少 package.json，无法执行 npm 检查脚本");
    }
    let pkg: { scripts?: Record<string, unknown> };
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, unknown>;
      };
    } catch {
      throw new Denied("项目 package.json 格式无效");
    }
    for (const check of checks) {
      const script = pkg.scripts?.[check];
      if (typeof script !== "string" || !script.trim()) {
        throw new Denied(`项目 package.json 未定义脚本：${check}`);
      }
    }

    return { copyDir, copiedFiles, copiedBytes, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

// ==================== Checks 主类 ====================

interface ActiveRun {
  checkId: string;
  projectId: string;
  rootHash: string;
  receipt: CheckReceipt;
  controller: AbortController;
  currentContainer?: string;
  cleanup: () => void;
  promise: Promise<void>;
}

function stableFingerprint(payload: unknown): string {
  return sha256Hex(JSON.stringify(payload));
}

function isTerminalStatus(status: CheckRunStatus): boolean {
  return (
    status === "passed" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "cancelled"
  );
}

export class Checks {
  private readonly runner: DockerRunner;
  private readonly store: ReceiptStore;
  private readonly active = new Map<string, ActiveRun>();
  private readonly maxConcurrentGlobal: number;
  private readonly maxConcurrentPerRoot: number;
  private readonly now: () => number;
  private stopped = false;

  constructor(
    private readonly box: Sandbox,
    options?: ChecksOptions,
  ) {
    this.runner = options?.runner ?? new DefaultDockerRunner();
    this.store = new ReceiptStore(box.dataDir);
    this.maxConcurrentGlobal =
      options?.maxConcurrentGlobal ?? CHECK_LIMITS.maxConcurrentGlobal;
    this.maxConcurrentPerRoot =
      options?.maxConcurrentPerRoot ?? CHECK_LIMITS.maxConcurrentPerRoot;
    this.now = options?.now ?? (() => Date.now());
  }

  register(add: Register): void {
    add(
      "project_run_check",
      "在隔离本地 Docker 镜像中运行固定 npm 检查脚本（test/typecheck/lint/build），支持后台与幂等回执",
      projectRunCheckShape,
      (args, signal) => this.runCheckTool(args, signal),
    );
    add(
      "apply_and_verify",
      "批量编辑或应用补丁并在隔离 Docker 中校验，失败可自动回滚；长检查建议用 background=true 和 operationId，随后用 check_status 查询",
      applyAndVerifyShape,
      (args, signal) => this.applyAndVerifyTool(args, signal),
    );
    add(
      "check_status",
      "查询当前项目与工作区绑定的检查任务状态与脱敏摘要",
      checkStatusShape,
      (args) => this.statusTool(args),
    );
    add(
      "check_cancel",
      "取消当前项目与工作区中正在运行的检查任务并清理容器",
      checkCancelShape,
      (args) => this.cancelTool(args),
    );
  }

  pendingApply(result: unknown): Promise<CheckReceipt> | undefined {
    if (!result || typeof result !== "object" || !("checkId" in result) ||
        typeof result.checkId !== "string") return;
    const run = this.active.get(result.checkId);
    if (run?.receipt.kind === "apply_and_verify")
      return run.promise.then(() => run.receipt);
  }

  stop(): void {
    this.stopped = true;
    const nowIso = new Date(this.now()).toISOString();
    for (const run of Array.from(this.active.values())) {
      if (!run.controller.signal.aborted) {
        run.controller.abort();
      }
      if (run.currentContainer && this.runner.forceRemoveContainer) {
        void this.runner.forceRemoveContainer(run.currentContainer);
      }
      if (!isTerminalStatus(run.receipt.status)) {
        run.receipt.status = "cancelled";
        run.receipt.finishedAt = nowIso;
        run.receipt.error = "检查服务已停止";
        this.store.save(run.receipt);
      }
      run.cleanup();
    }
    this.active.clear();
  }

  private assertScopeAndPermissions(projectId: string) {
    const project = this.box.project(projectId, "runChecks");
    const readProject = this.box.project(projectId, "fsRead");
    const rootPath = this.box.workspaceRoot(projectId);
    if (project.rootPath !== rootPath || readProject.rootPath !== rootPath) {
      throw new Denied("工作区作用域不一致");
    }
    return {
      project,
      rootPath,
      rootHash: sha256Hex(rootPath),
    };
  }

  private assertCheckStartReady(projectId: string, expected?: CheckConfig): CheckConfig {
    if (this.stopped) throw new Denied("检查服务已停止");
    const { project, rootHash } = this.assertScopeAndPermissions(projectId);
    const checkImage = validateTrustedImageName(project.checkImage);
    const { checkMemoryMiB } = project;
    if (expected && (rootHash !== expected.rootHash ||
      checkImage !== expected.checkImage || checkMemoryMiB !== expected.checkMemoryMiB))
      throw new Denied("检查配置或工作区已变化，请重试");
    return { rootHash, checkImage, checkMemoryMiB };
  }

  private assertConcurrencyAvailable(projectId: string, rootHash: string) {
    if (this.active.size >= this.maxConcurrentGlobal) {
      throw new Denied("全局并发检查数已达上限，请稍后重试");
    }
    let sameRoot = 0;
    for (const run of this.active.values()) {
      if (run.projectId === projectId && run.rootHash === rootHash) {
        sameRoot++;
      }
    }
    if (sameRoot >= this.maxConcurrentPerRoot) {
      throw new Denied("当前工作区已有检查正在运行，请等待完成或先取消");
    }
  }

  private lookupIdempotent(
    projectId: string,
    rootHash: string,
    operationId: string | undefined,
    fingerprint: string,
  ): CheckReceiptResponse | undefined {
    if (!operationId) return undefined;
    const existingRec = this.store.findByOperationId(
      projectId,
      rootHash,
      operationId,
    );
    if (!existingRec) return undefined;
    if (existingRec.fingerprint !== fingerprint) {
      throw new Denied("operationId 冲突：与已有任务的参数不一致");
    }
    return { ...existingRec, deduplicated: true };
  }

  private async executeStepsInContainer(
    run: ActiveRun,
    receipt: CheckReceipt,
    image: string,
    config: CheckConfig,
    copy: IsolatedCopy,
    checks: CheckKind[],
    totalTimeoutMs: number,
  ): Promise<void> {
    const startedMs = this.now();
    receipt.status = "running";
    receipt.startedAt = new Date(startedMs).toISOString();
    this.store.save(receipt);

    const deadline = startedMs + totalTimeoutMs;
    let finalStatus: CheckRunStatus = "passed";
    let errorMsg: string | undefined;

    for (const check of checks) {
      if (run.controller.signal.aborted || this.stopped) {
        finalStatus = "cancelled";
        errorMsg = "检查已取消";
        break;
      }

      const remainingMs = deadline - this.now();
      if (remainingMs <= 0) {
        finalStatus = "timed_out";
        errorMsg = "检查执行超时";
        break;
      }

      const stepStart = this.now();
      const containerName = `paseo-chk-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      run.currentContainer = containerName;

      let outcome: DockerRunOutcome;
      try {
        this.assertCheckStartReady(receipt.projectId, config);
        outcome = await this.runner.runCheck({
          image,
          memoryMiB: config.checkMemoryMiB,
          containerName,
          workDir: copy.copyDir,
          check,
          timeoutMs: remainingMs,
          maxOutputBytes: CHECK_LIMITS.maxOutputBytes,
          signal: run.controller.signal,
        });
      } catch (err) {
        run.currentContainer = undefined;
        const msg =
          err instanceof Denied
            ? err.message
            : "本地 Docker 检查容器执行失败";
        receipt.steps.push({
          check,
          status: run.controller.signal.aborted ? "cancelled" : "failed",
          exitCode: null,
          durationMs: Math.max(0, this.now() - stepStart),
        });
        finalStatus = run.controller.signal.aborted ? "cancelled" : "failed";
        errorMsg = msg;
        break;
      } finally {
        run.currentContainer = undefined;
      }

      const summary = summarizeCheckOutput(outcome, [
        copy.copyDir,
        this.box.dataDir,
      ]);
      const stepStatus: CheckRunStatus = outcome.cancelled
        ? "cancelled"
        : outcome.timedOut
          ? "timed_out"
          : summary.passed
            ? "passed"
            : "failed";

      receipt.steps.push({
        check,
        status: stepStatus,
        exitCode: outcome.exitCode,
        durationMs: Math.max(0, this.now() - stepStart),
        summary,
      });

      if (stepStatus !== "passed") {
        finalStatus = stepStatus;
        if (stepStatus === "timed_out") errorMsg = `脚本 ${check} 执行超时`;
        else if (stepStatus === "cancelled") errorMsg = "检查已取消";
        else errorMsg = `脚本 ${check} 未通过`;
        break;
      }
      this.store.save(receipt);
    }

    const finishedMs = this.now();
    receipt.status = finalStatus;
    receipt.finishedAt = new Date(finishedMs).toISOString();
    receipt.durationMs = Math.max(0, finishedMs - startedMs);
    if (errorMsg) receipt.error = errorMsg;
  }

  private async runCheckTool(
    input: ProjectRunCheckInput,
    signal: AbortSignal,
  ): Promise<CheckReceiptResponse> {
    const config = this.assertCheckStartReady(input.projectId);
    const { rootHash, checkImage, checkMemoryMiB } = config;
    const fingerprint = stableFingerprint({
      kind: "check",
      check: input.check,
      timeoutMs: input.timeoutMs,
      checkImage,
      checkMemoryMiB,
    });

    const dup = this.lookupIdempotent(
      input.projectId,
      rootHash,
      input.operationId,
      fingerprint,
    );
    if (dup) return dup;

    this.assertConcurrencyAvailable(input.projectId, rootHash);
    const { imageId } = await this.runner.verifyLocalImage(checkImage, signal);
    if (signal.aborted || this.stopped) throw new Denied("检查已取消");

    // 校验镜像异步完成后再次核对权限、幂等与并发槽位
    this.assertCheckStartReady(input.projectId, config);
    const dupAfter = this.lookupIdempotent(
      input.projectId,
      rootHash,
      input.operationId,
      fingerprint,
    );
    if (dupAfter) return dupAfter;
    this.assertConcurrencyAvailable(input.projectId, rootHash);

    const copy = prepareIsolatedCopy(this.box, input.projectId, [input.check]);
    const checkId = `chk_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const createdAt = new Date(this.now()).toISOString();
    const receipt: CheckReceipt = {
      checkId,
      kind: "check",
      projectId: input.projectId,
      rootHash,
      ...(input.operationId ? { operationId: input.operationId } : {}),
      fingerprint,
      checks: [input.check],
      status: "queued",
      createdAt,
      steps: [],
    };
    this.store.save(receipt);

    const controller = new AbortController();
    const onRequestAbort = () => {
      if (!controller.signal.aborted) controller.abort();
    };
    if (!input.background) {
      signal.addEventListener("abort", onRequestAbort, { once: true });
    }

    const activeRun: ActiveRun = {
      checkId,
      projectId: input.projectId,
      rootHash,
      receipt,
      controller,
      cleanup: copy.cleanup,
      promise: Promise.resolve(),
    };

    const runPromise = (async () => {
      try {
        await this.executeStepsInContainer(
          activeRun,
          receipt,
          imageId,
          config,
          copy,
          [input.check],
          input.timeoutMs,
        );
      } finally {
        if (!input.background) {
          signal.removeEventListener("abort", onRequestAbort);
        }
        copy.cleanup();
        this.active.delete(checkId);
        this.store.save(receipt);
      }
    })();

    activeRun.promise = runPromise;
    this.active.set(checkId, activeRun);

    if (input.background) {
      // 后台任务立即返回最新回执（此时已置为 queued/running）
      return this.store.findByCheckId(input.projectId, rootHash, checkId) ?? receipt;
    }

    await runPromise;
    return this.store.findByCheckId(input.projectId, rootHash, checkId) ?? receipt;
  }

  private async applyAndVerifyTool(
    input: ApplyAndVerifyInput,
    signal: AbortSignal,
  ): Promise<CheckReceiptResponse> {
    const hasOps = input.operations !== undefined;
    const hasPatch = input.patch !== undefined;
    if (hasOps === hasPatch) {
      throw new Denied("operations 与 patch 必须且只能提供其中一项");
    }
    if (new Set(input.checks).size !== input.checks.length) {
      throw new Denied("checks 不能包含重复项");
    }

    const config = this.assertCheckStartReady(input.projectId);
    const { rootHash, checkImage, checkMemoryMiB } = config;
    const fingerprint = stableFingerprint({
      kind: "apply_and_verify",
      operations: input.operations,
      patch: input.patch,
      strip: input.strip,
      createDirs: input.createDirs,
      allowDelete: input.allowDelete,
      expectedHashes: input.expectedHashes,
      checks: input.checks,
      rollbackOnFailure: input.rollbackOnFailure,
      timeoutMs: input.timeoutMs,
      checkImage,
      checkMemoryMiB,
    });

    const dup = this.lookupIdempotent(
      input.projectId,
      rootHash,
      input.operationId,
      fingerprint,
    );
    if (dup) return dup;

    this.assertConcurrencyAvailable(input.projectId, rootHash);
    const { imageId } = await this.runner.verifyLocalImage(checkImage, signal);
    if (signal.aborted || this.stopped) throw new Denied("检查已取消");

    // 二次确认权限、配置、幂等与并发槽位，然后再预检修改
    this.assertCheckStartReady(input.projectId, config);
    const dupAfter = this.lookupIdempotent(
      input.projectId,
      rootHash,
      input.operationId,
      fingerprint,
    );
    if (dupAfter) return dupAfter;
    this.assertConcurrencyAvailable(input.projectId, rootHash);

    // 预检批量编辑或标准统一补丁（若预检失败，零文件改动）
    let mode: "batch_edit" | "patch";
    let changes: ReturnType<typeof planBatchEdit>["changes"];
    let stats: {
      filesChanged: number;
      created: number;
      modified: number;
      deleted: number;
    };

    if (input.operations) {
      mode = "batch_edit";
      const planned = planBatchEdit(this.box, {
        projectId: input.projectId,
        operations: input.operations,
        allowDelete: input.allowDelete,
        dryRun: false,
      });
      changes = planned.changes;
      stats = {
        filesChanged: planned.files.length,
        created: planned.files.filter((f) => f.change === "create").length,
        modified: planned.files.filter((f) => f.change === "modify").length,
        deleted: planned.files.filter((f) => f.change === "delete").length,
      };
    } else {
      mode = "patch";
      const planned = planUnifiedPatch(
        this.box,
        {
          projectId: input.projectId,
          patch: input.patch!,
          strip: input.strip,
          createDirs: input.createDirs,
          allowDelete: input.allowDelete,
          expectedHashes: input.expectedHashes,
        },
        "apply",
      );
      changes = planned.changes;
      stats = {
        filesChanged: planned.files.length,
        created: planned.files.filter((f) => f.action === "create").length,
        modified: planned.files.filter((f) => f.action === "modify").length,
        deleted: planned.files.filter((f) => f.action === "delete").length,
      };
    }

    // 落盘修改并保留可回滚事务句柄
    const transaction: CommittedTransaction = commitPlannedChanges(
      this.box,
      input.projectId,
      changes,
    );

    const tryRollback = (receipt?: CheckReceipt) => {
      if (!input.rollbackOnFailure) return;
      try {
        transaction.rollback();
        if (receipt?.apply) receipt.apply.rolledBack = true;
      } catch (rbErr) {
        const rbMsg = rbErr instanceof Denied ? rbErr.message : "自动回滚失败";
        if (receipt?.apply) {
          receipt.apply.rolledBack = false;
          receipt.apply.rollbackError = rbMsg;
        }
      }
    };

    let copy: IsolatedCopy;
    try {
      copy = prepareIsolatedCopy(this.box, input.projectId, input.checks);
    } catch (err) {
      if (input.rollbackOnFailure) {
        try {
          transaction.rollback();
        } catch {
          // 忽略并抛出原错误
        }
      }
      throw err;
    }

    const checkId = `chk_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const receipt: CheckReceipt = {
      checkId,
      kind: "apply_and_verify",
      projectId: input.projectId,
      rootHash,
      ...(input.operationId ? { operationId: input.operationId } : {}),
      fingerprint,
      checks: [...input.checks],
      status: "queued",
      createdAt: new Date(this.now()).toISOString(),
      steps: [],
      apply: {
        mode,
        ...stats,
        rolledBack: false,
      },
    };
    try {
      this.store.save(receipt);
    } catch (err) {
      tryRollback(receipt);
      copy.cleanup();
      throw err;
    }

    const controller = new AbortController();
    const onRequestAbort = () => controller.abort();
    if (!input.background) {
      signal.addEventListener("abort", onRequestAbort, { once: true });
    }

    const activeRun: ActiveRun = {
      checkId,
      projectId: input.projectId,
      rootHash,
      receipt,
      controller,
      cleanup: copy.cleanup,
      promise: Promise.resolve(),
    };

    const runPromise = (async () => {
      try {
        await this.executeStepsInContainer(
          activeRun,
          receipt,
          imageId,
          config,
          copy,
          input.checks,
          input.timeoutMs,
        );
      } catch {
        receipt.status = "failed";
        receipt.error = "隔离验证执行失败";
        receipt.finishedAt = new Date(this.now()).toISOString();
      } finally {
        if (receipt.status !== "passed") tryRollback(receipt);
        signal.removeEventListener("abort", onRequestAbort);
        copy.cleanup();
        this.active.delete(checkId);
        this.store.save(receipt);
      }
    })();

    activeRun.promise = runPromise;
    this.active.set(checkId, activeRun);

    if (input.background) {
      // 后台请求已返回，持久化失败不能产生无人处理的 Promise 拒绝。
      void runPromise.catch(() => {});
      return receipt;
    }
    await runPromise;
    return this.store.findByCheckId(input.projectId, rootHash, checkId) ?? receipt;
  }

  private resolveReceipt(
    projectId: string,
    checkId?: string,
    operationId?: string,
  ): { receipt: CheckReceipt; rootHash: string } {
    if (!checkId && !operationId) {
      throw new Denied("必须提供 checkId 或 operationId");
    }
    const { rootHash } = this.assertScopeAndPermissions(projectId);
    const byId = checkId
      ? this.store.findByCheckId(projectId, rootHash, checkId)
      : undefined;
    const byOp = operationId
      ? this.store.findByOperationId(projectId, rootHash, operationId)
      : undefined;

    if (checkId && operationId) {
      if (!byId || !byOp || byId.checkId !== byOp.checkId) {
        throw new Denied("检查回执不存在或不属于当前项目工作区");
      }
      return { receipt: byId, rootHash };
    }
    const found = byId ?? byOp;
    if (!found) {
      throw new Denied("检查回执不存在或不属于当前项目工作区");
    }
    return { receipt: found, rootHash };
  }

  private statusTool(input: CheckStatusInput): CheckReceiptResponse {
    const { receipt } = this.resolveReceipt(
      input.projectId,
      input.checkId,
      input.operationId,
    );
    return receipt;
  }

  private async cancelTool(
    input: CheckCancelInput,
  ): Promise<CheckReceiptResponse> {
    const { receipt, rootHash } = this.resolveReceipt(
      input.projectId,
      input.checkId,
      input.operationId,
    );
    if (isTerminalStatus(receipt.status)) {
      return { ...receipt, alreadyFinished: true };
    }

    const activeRun = this.active.get(receipt.checkId);
    if (!activeRun) {
      const updated: CheckReceipt = {
        ...receipt,
        status: "cancelled",
        finishedAt: new Date(this.now()).toISOString(),
        error: "检查已取消",
      };
      this.store.save(updated);
      return updated;
    }

    if (!activeRun.controller.signal.aborted) {
      activeRun.controller.abort();
    }
    if (activeRun.currentContainer && this.runner.forceRemoveContainer) {
      void this.runner.forceRemoveContainer(activeRun.currentContainer);
    }
    await activeRun.promise;
    return (
      this.store.findByCheckId(input.projectId, rootHash, receipt.checkId) ??
      receipt
    );
  }
}
