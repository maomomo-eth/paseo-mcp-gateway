import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type Workspace = { rootPath: string; gitDir: string };

// ID 只定位工作树，不代替授权，也不随分支或 HEAD 改变。
export function workspaceId(projectId: string, root: string, dir: string) {
  const hash = createHash("sha256")
    .update(JSON.stringify([projectId, root, dir]), "utf8")
    .digest("base64url");
  return "wt_" + hash;
}

function pointer(file: string, prefix = "") {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 8192) return;
  const value = fs.readFileSync(file, "utf8").replace(/\r?\n$/, "");
  if (!value.startsWith(prefix) || value.length === prefix.length) return;
  const target = value.slice(prefix.length);
  if (target.includes("\0")) return;
  const base = path.dirname(file);
  const resolved = path.resolve(base, target);
  // 不能让带有中间链接的路径在 Git 和沙箱中解析到不同位置。
  const raw = path.isAbsolute(target) ? target : base + path.sep + target;
  if (fs.realpathSync.native(raw) === resolved) return resolved;
}

// 只沿主仓库登记表查找，并核对工作树的反向指针及公共 Git 目录。
export function linkedWorkspace(
  root: string,
  gitDir: string,
): Workspace | undefined {
  const git = path.join(root, ".git");
  const registry = path.join(git, "worktrees");
  try {
    if (
      path.dirname(gitDir) !== registry ||
      !fs.lstatSync(gitDir).isDirectory() ||
      fs.realpathSync(gitDir) !== gitDir ||
      pointer(path.join(gitDir, "commondir")) !== git
    ) return;
    const file = pointer(path.join(gitDir, "gitdir"));
    if (!file || path.basename(file) !== ".git") return;
    const rootPath = path.dirname(file);
    if (
      rootPath !== path.parse(rootPath).root &&
      fs.realpathSync(rootPath) === rootPath &&
      pointer(file, "gitdir: ") === gitDir
    ) return { rootPath, gitDir };
  } catch {
    // 已移除、损坏或不可访问的登记不能作为授权依据。
  }
}

export function linkedWorkspaces(root: string) {
  const git = path.join(root, ".git");
  const registry = path.join(git, "worktrees");
  const result: Workspace[] = [];
  if (
    !fs.lstatSync(git, { throwIfNoEntry: false })?.isDirectory() ||
    !fs.lstatSync(registry, { throwIfNoEntry: false })?.isDirectory()
  ) return result;
  for (const entry of fs.readdirSync(registry, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const workspace = linkedWorkspace(root, path.join(registry, entry.name));
    if (workspace) result.push(workspace);
  }
  return result;
}
