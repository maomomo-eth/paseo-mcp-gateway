import { z } from "zod";
import { idSchema } from "../../shared/types";
import type { Register } from "../mcp-server";
import { Denied, type Sandbox } from "../sandbox";
import { locationSchema, readUtf8File, sha256Schema } from "./fs-tools";

const packTarget = z.strictObject({
  projectId: idSchema,
  workspaceId: idSchema.optional(),
  files: z.array(z.strictObject({
    path: locationSchema,
    knownHash: sha256Schema.optional().describe("已有完整内容时传入，未变则省略正文"),
    offset: z.int().nonnegative().default(0),
    length: z.int().positive().max(64000).default(8000),
  })).max(30).default([]),
  directory: locationSchema.optional(),
  git: z.enum(["status", "review"]).optional(),
});

export function contextTools(
  add: Register,
  box: Sandbox,
  read: (name: string, args: unknown, signal: AbortSignal) => unknown,
) {
  add("context_pack", "一次汇总多个项目或工作树的目录、增量文件及 Git 状态或差异。用 nextOffset 续读。", {
    targets: z.array(packTarget).min(1).max(10),
  }, async ({ targets }, signal) => {
    let bytes = 32 * 1024 * 1024;
    let chars = 200000;
    const results = [];
    for (const { projectId, workspaceId, files, directory, git } of targets) {
      if (signal.aborted) throw new Denied("请求已取消");
      const scope = { projectId, workspaceId };
      const entries = directory === undefined ? undefined :
        await read("fs_list_dir", { ...scope, path: directory }, signal);
      const changes = git ? await read(git === "review" ? "git_review" : "git_status", scope, signal) : undefined;
      const pages = box.inWorkspace(projectId, workspaceId, () => {
        box.project(projectId, "fsRead");
        return files.map(({ path, knownHash, offset, length }) => {
          const dest = box.validatePath(projectId, path, "fsRead");
          const file = readUtf8File(dest, Math.min(bytes, 2 * 1024 * 1024));
          bytes -= file.bytes;
          const info = { path, sha256: file.sha256, size: file.text.length };
          if (knownHash?.toLowerCase() === file.sha256)
            return { ...info, unchanged: true };
          const content = file.text.slice(offset, offset + Math.min(chars, length));
          chars -= content.length;
          const end = offset + content.length;
          return { ...info, content, nextOffset: end < file.text.length ? end : undefined };
        });
      });
      results.push({ ...scope, entries, changes, files: pages });
      if (JSON.stringify(results).length > 500000)
        throw new Denied("上下文过大，请减少文件或使用 Git 状态摘要");
    }
    return results;
  });
}
