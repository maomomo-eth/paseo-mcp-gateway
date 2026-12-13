import * as fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import {
  defaultDeny,
  type Config,
  type Permission,
  type Project,
  type Rules,
} from "../shared/types";

export class Denied extends Error {}
export function inside(root: string, target: string) {
  const r = path.relative(root, target);
  return r !== ".." && !r.startsWith(".." + path.sep) && !path.isAbsolute(r);
}
export function matches(patterns: string[]) {
  return picomatch(patterns, {
    dot: true,
    nocase: true,
    nonegate: true,
    noext: true,
    nobrace: true,
    strictBrackets: true,
    maxLength: 256,
  });
}
export function existing(file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

export function effectiveProject(p: Project, global: Rules): Project {
  return {
    ...p,
    allowedProviders: p.allowedProviders.length
      ? p.allowedProviders
      : global.allowedProviders,
    allowedModes: p.allowedModes.length ? p.allowedModes : global.allowedModes,
    defaultModes: p.defaultModes.length ? p.defaultModes : global.defaultModes,
    denyGlobs: [...global.denyGlobs, ...p.denyGlobs],
  };
}

export class Sandbox {
  constructor(
    readonly config: () => Config,
    readonly dataDir: string,
  ) {}

  project(id: string, permission: Permission) {
    const { projects, globalRules } = this.config();
    const p = projects.find((item) => item.id === id);
    if (!p) throw new Denied("项目不存在");
    if (!p.permissions[permission]) throw new Denied("未授权：" + permission);
    return effectiveProject(p, globalRules);
  }

  validatePath(projectId: string, input: string, permission: Permission) {
    const p = this.project(projectId, permission);
    if (!input || input.includes("\0") || input.split(/[\\/]/).includes(".."))
      throw new Denied("路径穿越或无效路径");
    if (
      process.platform === "win32" &&
      /[:]|[. ](?:[\\/]|$)/.test(
        input.replace(/^[a-z]:/i, "").replace(/^\.(?:[\\/]|$)/, ""),
      )
    )
      throw new Denied("不安全的 Windows 路径");
    const root = fs.realpathSync(p.rootPath);
    if (root !== p.rootPath || !fs.statSync(root).isDirectory())
      throw new Denied("项目根目录已改变");
    const target = path.resolve(root, input);
    if (!inside(root, target) || inside(this.dataDir, target))
      throw new Denied("路径超出授权范围");

    // 从根开始检查每一级，不能把悬空链接误判为待创建的普通文件。
    const deny = matches([...defaultDeny, "**/.git", ...p.denyGlobs]);
    let ancestor = root;
    for (const segment of path
      .relative(root, target)
      .split(path.sep)
      .filter(Boolean)) {
      const next = path.join(ancestor, segment);
      const rel = path.relative(root, next).split(path.sep).join("/");
      if (deny(rel) || deny(rel + "/")) throw new Denied("路径命中黑名单");
      const st = existing(next);
      if (st?.isSymbolicLink()) throw new Denied("禁止符号链接");
      if (st && !st.isDirectory() && (!st.isFile() || st.nlink !== 1))
        throw new Denied("禁止特殊文件或硬链接");
      ancestor = next;
    }
    while (!existing(ancestor)) {
      if (ancestor === root) throw new Denied("项目已移除");
      ancestor = path.dirname(ancestor);
    }
    const real = path.resolve(
      fs.realpathSync(ancestor),
      path.relative(ancestor, target),
    );
    if (real !== target || !inside(root, real))
      throw new Denied("真实路径超出授权范围");
    return real;
  }

  trash(projectId: string, input: string) {
    const file = this.validatePath(projectId, input, "fsDelete");
    if (!existing(file)?.isFile()) throw new Denied("仅允许删除普通文件");
    const dir = path.join(
      this.dataDir,
      ".trash",
      String(Date.now()),
      projectId,
    );
    const relative = path.relative(
      this.project(projectId, "fsDelete").rootPath,
      file,
    );
    const backup = path.join(dir, relative);
    fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(file);
    return { deleted: true, backup: path.relative(this.dataDir, backup) };
  }
}
