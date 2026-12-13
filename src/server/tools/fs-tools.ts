import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { RE2JS } from "re2js";
import { z } from "zod";
import { idSchema } from "../../shared/types";
import { Sandbox, Denied, matches, existing, effectiveProject } from "../sandbox";
import type { Register } from "../mcp-server";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const locationSchema = z.string().min(1).max(4096);
export const sha256Schema = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, "需要 64 位 SHA-256 十六进制字符串");

const file = { projectId: idSchema, path: locationSchema };
const noFollow = fs.constants.O_NOFOLLOW ?? 0;

export interface ReadFileResult {
  text: string;
  raw: Buffer;
  sha256: string;
  bytes: number;
  mode: number;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function normalizeSha256(hash: string): string {
  return hash.toLowerCase();
}

// 使用 O_NOFOLLOW 打开文件，避免检查与读取之间被替换为符号链接或硬链接。
export function readRawFile(
  target: string,
  maxBytes = MAX_FILE_BYTES,
): { data: Buffer; sha256: string; bytes: number; mode: number } {
  let fd: number;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | noFollow);
  } catch {
    throw new Denied("需要不超过 2 MiB 的普通文件");
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes)
      throw new Denied("需要不超过 2 MiB 的普通文件");
    const data = fs.readFileSync(fd);
    if (data.length > maxBytes)
      throw new Denied("需要不超过 2 MiB 的普通文件");
    return {
      data,
      sha256: sha256Hex(data),
      bytes: data.length,
      mode: stat.mode & 0o777,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function readUtf8File(
  target: string,
  maxBytes = MAX_FILE_BYTES,
): ReadFileResult {
  const { data, sha256, bytes, mode } = readRawFile(target, maxBytes);
  if (data.includes(0)) throw new Denied("不支持二进制内容");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      data,
    );
  } catch {
    throw new Denied("文件不是有效的 UTF-8 文本");
  }
  return { text, raw: data, sha256, bytes, mode };
}

export function checkExpectedHash(
  target: string,
  expectedHash?: string,
  label?: string,
): ReadFileResult | undefined {
  if (expectedHash === undefined) return undefined;
  const suffix = label ? `：${label}` : "";
  if (!existing(target))
    throw new Denied(`哈希校验失败，目标文件不存在${suffix}`);
  const info = readUtf8File(target);
  if (info.sha256 !== normalizeSha256(expectedHash))
    throw new Denied(`文件已变更，哈希不匹配${suffix}`);
  return info;
}

export function writeRawFile(
  target: string,
  data: Buffer,
  options?: { maxBytes?: number; mode?: number; createOnly?: boolean },
): { bytes: number; sha256: string } {
  const maxBytes = options?.maxBytes ?? MAX_FILE_BYTES;
  if (data.length > maxBytes) throw new Denied("内容超过 2 MiB");
  const stat = existing(target);
  if (stat && !stat.isFile()) throw new Denied("仅支持普通文件");
  if (stat && stat.nlink !== 1) throw new Denied("禁止特殊文件或硬链接");
  if (options?.createOnly && stat) throw new Denied("目标文件已存在");

  const mode = options?.mode ?? (stat ? stat.mode & 0o777 : 0o600);
  const tmp = path.join(path.dirname(target), ".gateway-" + randomUUID());
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
    if (stat) {
      const current = existing(target);
      if (!current || current.ino !== stat.ino || current.dev !== stat.dev ||
          current.ctimeMs !== stat.ctimeMs || current.nlink !== 1)
        throw new Denied("目标文件已变更");
      fs.renameSync(tmp, target);
    } else {
      fs.linkSync(tmp, target);
    }
  } finally {
    if (existing(tmp)) fs.unlinkSync(tmp);
  }
  return { bytes: data.length, sha256: sha256Hex(data) };
}

export function writeUtf8File(
  target: string,
  content: string,
  options?: { maxBytes?: number; mode?: number; createOnly?: boolean },
): { bytes: number; sha256: string } {
  return writeRawFile(target, Buffer.from(content, "utf8"), options);
}

function read(target: string) {
  return readUtf8File(target).text;
}

export function fsTools(add: Register, box: Sandbox) {
  function scan(
    id: string,
    start: string,
    depth: number,
    visit: (rel: string, abs: string, dir: boolean) => boolean,
  ) {
    const root = box.project(id, "fsRead").rootPath;
    let budget = 5000;
    function walk(dir: string, n: number): boolean {
      const handle = fs.opendirSync(dir);
      try {
        for (let entry; (entry = handle.readSync());) {
          if (--budget < 0) return false;
          if (!entry.isFile() && !entry.isDirectory()) continue;
          let abs: string;
          try {
            abs = box.validatePath(id, path.join(dir, entry.name), "fsRead");
          } catch {
            continue;
          }
          const rel = path.relative(root, abs).split(path.sep).join("/");
          if (!visit(rel, abs, entry.isDirectory())) return false;
          if (entry.isDirectory() && n > 1 && !walk(abs, n - 1)) return false;
        }
        return true;
      } finally {
        handle.closeSync();
      }
    }
    return walk(box.validatePath(id, start, "fsRead"), depth);
  }
  add("list_allowed_projects", "列出项目、根目录和权限", {}, () => {
    const { projects, globalRules } = box.config();
    return projects.map((project) => {
      const { denyGlobs, ...p } = effectiveProject(project, globalRules);
      return p;
    });
  });
  add(
    "fs_list_dir",
    "列出目录，路径相对项目根目录",
    {
      projectId: idSchema,
      path: locationSchema.default("."),
      maxDepth: z.int().min(1).max(10).default(1),
    },
    (a) => {
      const entries: { path: string; directory: boolean }[] = [];
      const done = scan(a.projectId, a.path, a.maxDepth, (rel, _, dir) => {
        entries.push({ path: rel, directory: dir });
        return entries.length < 1000;
      });
      return { entries, truncated: !done };
    },
  );
  add(
    "fs_read_file",
    "按行读取 UTF-8 文件，行号从 1 开始，返回完整文件 sha256",
    {
      ...file,
      startLine: z.int().positive().default(1),
      endLine: z.int().positive().optional(),
    },
    (a) => {
      if (a.endLine && a.endLine < a.startLine)
        throw new Denied("行号范围无效");
      const { text, sha256 } = readUtf8File(
        box.validatePath(a.projectId, a.path, "fsRead"),
      );
      const content = text
        .split(/\n/)
        .slice(a.startLine - 1, a.endLine)
        .join("\n");
      return {
        content: content.slice(0, 64000),
        truncated: content.length > 64000,
        sha256,
      };
    },
  );
  add(
    "fs_search",
    "搜索文字或 RE2 正则，支持 glob",
    {
      projectId: idSchema,
      query: z.string().min(1).max(256),
      isRegex: z.boolean().default(false),
      glob: z.string().min(1).max(256).optional(),
      maxResults: z.int().min(1).max(200).default(50),
      offset: z.int().min(0).default(0),
      contextLines: z.int().min(0).max(4).default(0),
    },
    (a) => {
      const match = a.glob ? matches([a.glob]) : () => true;
      let re: RE2JS | undefined;
      try {
        if (a.isRegex) re = RE2JS.compile(a.query);
      } catch {
        throw new Denied("无效的 RE2 表达式");
      }
      const results: { path: string; line: number; text: string; context?: string[] }[] = [];
      let seen = 0;
      let more = false;
      let remaining = 16 * 1024 * 1024;
      const done = scan(a.projectId, ".", 64, (rel, abs, dir) => {
        if (dir || !match(rel)) return true;
        let content: string;
        remaining -= Math.min(MAX_FILE_BYTES, fs.statSync(abs).size);
        if (remaining < 0) return false;
        try {
          content = read(abs);
        } catch {
          return true;
        }
        let line = 0;
        const lines = content.split(/\r?\n/);
        for (const text of lines) {
          line++;
          if (re ? re.matcher(text).find() : text.includes(a.query)) {
            if (seen++ < a.offset) continue;
            if (results.length >= a.maxResults) {
              more = true;
              return false;
            }
            const context = a.contextLines
              ? lines.slice(Math.max(0, line - 1 - a.contextLines), line + a.contextLines)
                .map(s => s.slice(0, 150))
              : undefined;
            results.push({ path: rel, line, text: text.slice(0, 512), context });
          }
        }
        return true;
      });
      return { results, truncated: !done, nextOffset: more ? a.offset + results.length : undefined };
    },
  );
  add(
    "fs_write_file",
    "新建或覆盖 UTF-8 文件，支持 expectedHash 并发保护",
    {
      ...file,
      content: z.string().max(MAX_FILE_BYTES),
      createDirs: z.boolean().default(false),
      expectedHash: sha256Schema.optional(),
    },
    (a) => {
      const dest = box.validatePath(a.projectId, a.path, "fsWrite");
      checkExpectedHash(dest, a.expectedHash, a.path);
      if (a.createDirs) fs.mkdirSync(path.dirname(dest), { recursive: true });
      return writeUtf8File(dest, a.content);
    },
  );
  add(
    "fs_edit_file",
    "精确替换唯一一处文字，支持 expectedHash 并发保护",
    {
      ...file,
      oldText: z.string().min(1).max(MAX_FILE_BYTES),
      newText: z.string().max(MAX_FILE_BYTES),
      expectedHash: sha256Schema.optional(),
    },
    (a) => {
      const dest = box.validatePath(a.projectId, a.path, "fsWrite");
      const { text, sha256 } = readUtf8File(dest);
      if (a.expectedHash && sha256 !== normalizeSha256(a.expectedHash))
        throw new Denied(`文件已变更，哈希不匹配：${a.path}`);
      const i = text.indexOf(a.oldText);
      if (i < 0 || text.lastIndexOf(a.oldText) !== i)
        throw new Denied(
          i < 0 ? "未匹配，请检查上下文" : "匹配多处，请提供更精确的上下文",
        );
      return writeUtf8File(
        dest,
        text.slice(0, i) + a.newText + text.slice(i + a.oldText.length),
      );
    },
  );
  add(
    "fs_delete_file",
    "备份后删除文件，支持 expectedHash 并发保护",
    {
      ...file,
      expectedHash: sha256Schema.optional(),
    },
    (a) => {
      if (a.expectedHash !== undefined) {
        const dest = box.validatePath(a.projectId, a.path, "fsDelete");
        checkExpectedHash(dest, a.expectedHash, a.path);
      }
      return box.trash(a.projectId, a.path);
    },
  );
  add(
    "fs_move_file",
    "移动普通文件，不覆盖已有目标，支持 expectedHash 并发保护",
    {
      projectId: idSchema,
      fromPath: locationSchema,
      toPath: locationSchema,
      expectedHash: sha256Schema.optional(),
    },
    (a) => {
      const from = box.validatePath(a.projectId, a.fromPath, "fsDelete");
      const to = box.validatePath(a.projectId, a.toPath, "fsWrite");
      if (!existing(from)?.isFile() || existing(to))
        throw new Denied("源不是文件或目标已存在");
      checkExpectedHash(from, a.expectedHash, a.fromPath);
      fs.renameSync(from, to);
      return { moved: true };
    },
  );
}
