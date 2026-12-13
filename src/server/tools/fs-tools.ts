import fs from "node:fs";
import path from "node:path";
import { RE2JS } from "re2js";
import { z } from "zod";
import { idSchema } from "../../shared/types";
import { Sandbox, Denied, matches, existing, effectiveProject } from "../sandbox";
import type { Register } from "../mcp-server";

const max = 2 * 1024 * 1024;
const location = z.string().min(1).max(4096);
const file = { projectId: idSchema, path: location };
function read(target: string) {
  const stat = existing(target);
  if (!stat?.isFile() || stat.size > max)
    throw new Denied("需要不超过 2 MiB 的普通文件");
  const data = fs.readFileSync(target);
  if (data.includes(0)) throw new Denied("不支持二进制内容");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    data,
  );
}
function write(target: string, content: string) {
  const bytes = Buffer.byteLength(content);
  if (bytes > max) throw new Denied("内容超过 2 MiB");
  const stat = existing(target);
  if (stat && !stat.isFile()) throw new Denied("仅支持普通文件");
  const fd = fs.openSync(
    target,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_NOFOLLOW |
      (stat ? fs.constants.O_TRUNC : fs.constants.O_EXCL),
    0o600,
  );
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return { bytes };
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
      path: location.default("."),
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
    "按行读取 UTF-8 文件，行号从 1 开始",
    {
      ...file,
      startLine: z.int().positive().default(1),
      endLine: z.int().positive().optional(),
    },
    (a) => {
      if (a.endLine && a.endLine < a.startLine)
        throw new Denied("行号范围无效");
      const text = read(box.validatePath(a.projectId, a.path, "fsRead"));
      const content = text
        .split(/\n/)
        .slice(a.startLine - 1, a.endLine)
        .join("\n");
      return {
        content: content.slice(0, 64000),
        truncated: content.length > 64000,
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
    },
    (a) => {
      const match = a.glob ? matches([a.glob]) : () => true;
      let re: RE2JS | undefined;
      try {
        if (a.isRegex) re = RE2JS.compile(a.query);
      } catch {
        throw new Denied("无效的 RE2 表达式");
      }
      const results: { path: string; line: number; text: string }[] = [];
      let remaining = 16 * 1024 * 1024;
      const done = scan(a.projectId, ".", 64, (rel, abs, dir) => {
        if (dir || !match(rel)) return true;
        let content: string;
        remaining -= Math.min(max, fs.statSync(abs).size);
        if (remaining < 0) return false;
        try {
          content = read(abs);
        } catch {
          return true;
        }
        let line = 0;
        for (const text of content.split(/\r?\n/)) {
          line++;
          if (re ? re.matcher(text).find() : text.includes(a.query)) {
            results.push({ path: rel, line, text: text.slice(0, 512) });
            if (results.length >= a.maxResults) return false;
          }
        }
        return true;
      });
      return { results, truncated: !done };
    },
  );
  add(
    "fs_write_file",
    "新建或覆盖 UTF-8 文件",
    {
      ...file,
      content: z.string().max(max),
      createDirs: z.boolean().default(false),
    },
    (a) => {
      const dest = box.validatePath(a.projectId, a.path, "fsWrite");
      if (a.createDirs) fs.mkdirSync(path.dirname(dest), { recursive: true });
      return write(dest, a.content);
    },
  );
  add(
    "fs_edit_file",
    "精确替换唯一一处文字",
    {
      ...file,
      oldText: z.string().min(1).max(max),
      newText: z.string().max(max),
    },
    (a) => {
      const dest = box.validatePath(a.projectId, a.path, "fsWrite");
      const text = read(dest);
      const i = text.indexOf(a.oldText);
      if (i < 0 || text.lastIndexOf(a.oldText) !== i)
        throw new Denied(
          i < 0 ? "未匹配，请检查上下文" : "匹配多处，请提供更精确的上下文",
        );
      return write(
        dest,
        text.slice(0, i) + a.newText + text.slice(i + a.oldText.length),
      );
    },
  );
  add("fs_delete_file", "备份后删除文件", file, (a) =>
    box.trash(a.projectId, a.path),
  );
  add(
    "fs_move_file",
    "移动普通文件，不覆盖已有目标",
    { projectId: idSchema, fromPath: location, toPath: location },
    (a) => {
      const from = box.validatePath(a.projectId, a.fromPath, "fsDelete");
      const to = box.validatePath(a.projectId, a.toPath, "fsWrite");
      if (!existing(from)?.isFile() || existing(to))
        throw new Denied("源不是文件或目标已存在");
      fs.renameSync(from, to);
      return { moved: true };
    },
  );
}
