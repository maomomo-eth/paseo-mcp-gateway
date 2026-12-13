import { AsyncLocalStorage } from "node:async_hooks";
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
import { linkedWorkspace, linkedWorkspaces, workspaceId } from "./workspaces";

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

function requireWorktreeAccess(p: Project) {
  if (p.permissions.allowWorktreeAccess !== true)
    throw new Denied("未授权：allowWorktreeAccess");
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
  private readonly scope = new AsyncLocalStorage<{
    projectId: string;
    workspaceId: string;
    gitDir?: string;
  } | undefined>();

  constructor(
    readonly config: () => Config,
    readonly dataDir: string,
  ) {}

  inWorkspace<T>(
    projectId: string,
    workspaceId: string | undefined,
    fn: () => T,
  ): T {
    if (workspaceId === undefined) return this.scope.run(undefined, fn);
    return this.scope.run({ projectId, workspaceId }, () => {
      this.scopedProject(this.configuredProject(projectId));
      return fn();
    });
  }

  private configuredProject(id: string) {
    const { projects, globalRules } = this.config();
    const p = projects.find((item) => item.id === id);
    if (!p) throw new Denied("项目不存在");
    return effectiveProject(p, globalRules);
  }

  private scopedProject(p: Project): Project {
    const scope = this.scope.getStore();
    if (!scope) return p;
    if (scope.projectId !== p.id) throw new Denied("工作树与项目不匹配");
    requireWorktreeAccess(p);
    const root = this.validateUnder(p, p.rootPath, ".");
    if (!existing(path.join(root, ".git"))?.isDirectory())
      throw new Denied("项目必须是独立 Git 仓库根目录");
    const matchesId = (dir: string) =>
      workspaceId(p.id, root, dir) === scope.workspaceId;
    if (matchesId(root)) return p;
    // 仅保留登记位置，每次操作仍重新核验指针、项目边界和权限。
    const linked = scope.gitDir
      ? linkedWorkspace(root, scope.gitDir)
      : linkedWorkspaces(root).find((w) => matchesId(w.rootPath));
    if (
      !linked ||
      !matchesId(linked.rootPath) ||
      !this.externalRoot(linked.rootPath)
    )
      throw new Denied("工作树不存在或未授权");
    scope.gitDir = linked.gitDir;
    return { ...p, rootPath: linked.rootPath };
  }

  workspaceRoot(id: string) {
    return this.scopedProject(this.configuredProject(id)).rootPath;
  }

  project(id: string, permission: Permission) {
    const p = this.configuredProject(id);
    if (!p.permissions[permission]) throw new Denied("未授权：" + permission);
    if (
      this.scope.getStore() &&
      !["fsRead", "fsWrite", "fsDelete", "gitRead", "gitWrite", "gitPush", "runChecks"].includes(permission)
    )
      throw new Denied("工作树作用域仅限文件和 Git 工具");
    return this.scopedProject(p);
  }

  gitRepository(id: string, permission: Permission) {
    const cwd = this.validatePath(id, ".", permission);
    const gitDir = this.scope.getStore()?.gitDir ?? path.join(cwd, ".git");
    if (!existing(gitDir)?.isDirectory() || fs.realpathSync(gitDir) !== gitDir)
      throw new Denied("项目必须是独立 Git 仓库根目录");
    return { cwd, gitDir };
  }

  worktreeDestination(id: string, dir: string) {
    const p = this.project(id, "gitWrite");
    requireWorktreeAccess(p);
    if (
      this.scope.getStore()?.gitDir ||
      path.dirname(dir) !== path.dirname(p.rootPath) ||
      !this.externalRoot(dir) ||
      existing(dir)
    )
      throw new Denied("工作树目标未授权");
    const registry = existing(path.join(p.rootPath, ".git", "worktrees"));
    if (registry && !registry.isDirectory()) throw new Denied("工作树登记无效");
  }

  validatePath(projectId: string, input: string, permission: Permission) {
    const p = this.project(projectId, permission);
    return this.validateUnder(p, p.rootPath, input);
  }

  private externalRoot(dir: string) {
    const overlaps = (r: string) => inside(r, dir) || inside(dir, r);
    return (
      !overlaps(this.dataDir) &&
      !this.config().projects.some((p) => overlaps(p.rootPath))
    );
  }

  worktreeFilter(projectId: string) {
    this.project(projectId, "gitRead");
    const root = this.configuredProject(projectId).rootPath;
    const linked = new Set(linkedWorkspaces(root).map((w) => w.rootPath));
    return (dir: string) =>
      dir === root || (linked.has(dir) && this.externalRoot(dir))
        ? workspaceId(projectId, root, dir)
        : undefined;
  }

  // 每次查询重新建立目录范围，不跨异步调用缓存授权结果。
  agentScope(projectId?: string) {
    const { projects } = this.config();
    if (projectId) this.validatePath(projectId, ".", "allowAgentOrchestration");
    const allowed = projects.filter(
      (p) =>
        p.permissions.allowAgentOrchestration &&
        (!projectId || projectId === p.id),
    );
    let linked: { id: string; rootPath: string }[] | undefined;
    return (cwd: string) => {
      if (!path.isAbsolute(cwd) || path.resolve(cwd) !== cwd) return;
      const direct = projects.find((p) => inside(p.rootPath, cwd));
      if (!direct && !linked) {
        linked = allowed.flatMap(({ id }) => {
          try {
            const root = this.validatePath(id, ".", "allowAgentOrchestration");
            return linkedWorkspaces(root)
              .map((w) => w.rootPath)
              .filter((dir) => this.externalRoot(dir))
              .map((rootPath) => ({ id, rootPath }));
          } catch {
            return [];
          }
        });
      }
      const match = direct ?? linked?.find((p) => inside(p.rootPath, cwd));
      if (!match || !allowed.some((p) => p.id === match.id)) return;
      try {
        const project = this.project(match.id, "allowAgentOrchestration");
        const dir = this.validateUnder(project, match.rootPath, cwd);
        if (existing(dir)?.isDirectory()) return project.id;
      } catch {
        return;
      }
    };
  }

  private validateUnder(p: Project, base: string, input: string) {
    if (!input || input.includes("\0") || input.split(/[\\/]/).includes(".."))
      throw new Denied("路径穿越或无效路径");
    if (
      process.platform === "win32" &&
      /[:]|[. ](?:[\\/]|$)/.test(
        input.replace(/^[a-z]:/i, "").replace(/^\.(?:[\\/]|$)/, ""),
      )
    )
      throw new Denied("不安全的 Windows 路径");
    const root = fs.realpathSync(base);
    if (root !== base || !fs.statSync(root).isDirectory())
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
