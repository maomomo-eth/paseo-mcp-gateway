import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import os from "node:os";
import { randomUUID } from "node:crypto";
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
import { allocateCopy } from "./recovery";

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

export function managedRoot(cfg: Config) {
  return cfg.worktreeRoot || path.join(os.homedir(), ".paseo-mcp-worktrees");
}

function partition(p: Project) {
  return "project-" + workspaceId(p.id, p.rootPath, p.rootPath).slice(3, 25);
}

// 逐级检查（含悬空链接）；既有目录不自动改权限，也不接管其他仓库。
function checkDirectory(dir: string, privateDir: boolean, create: boolean) {
  if (!existing(dir) && create) fs.mkdirSync(dir, { mode: 0o700 });
  const stat = existing(dir);
  if (!stat) return;
  if (!stat.isDirectory() || fs.realpathSync.native(dir) !== dir)
    throw new Denied("工作树托管路径含链接或非目录");
  const git = existing(path.join(dir, ".git"));
  if ((git && (privateDir || !git.isDirectory() || existing(path.join(dir, ".git", "HEAD")))) ||
      (process.getuid && (privateDir
        ? stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700
        : (stat.mode & 0o022) !== 0 && !(stat.mode & 0o1000))))
    throw new Denied("工作树托管目录不安全，请使用独立、无链接的私有目录（0700）");
}

export function validateManagedRoot(cfg: Config, dataDir: string, create = false) {
  const root = managedRoot(cfg);
  const base = path.parse(root).root;
  if (!base || !path.isAbsolute(root) || root !== path.resolve(root) ||
      /[\0\r\n]/.test(root) || root === base || root === os.homedir() ||
      [dataDir, ...cfg.projects.map(p => p.rootPath)].some(dir =>
        inside(root, dir) || inside(dir, root)))
    throw new Denied("工作树托管根须为独立绝对路径，不能与项目或私有数据目录重叠");
  let dir = base;
  for (const name of path.relative(base, root).split(path.sep)) {
    dir = path.join(dir, name);
    checkDirectory(dir, dir === root, create);
  }
  return root;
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
      !this.externalRoot(p, linked.rootPath)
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

  worktreeDestination(id: string) {
    const p = this.project(id, "gitWrite");
    requireWorktreeAccess(p);
    if (this.scope.getStore()?.gitDir) throw new Denied("仅主仓库可分配工作树");
    this.gitRepository(id, "gitWrite");
    const registry = existing(path.join(p.rootPath, ".git", "worktrees"));
    if (registry && !registry.isDirectory()) throw new Denied("工作树登记无效");
    const parent = path.join(validateManagedRoot(this.config(), this.dataDir, true), partition(p));
    checkDirectory(parent, true, true);
    const dir = path.join(parent, "paseo-wt-" + randomUUID());
    if (existing(dir)) throw new Denied("工作树目标已存在");
    return dir;
  }

  validatePath(projectId: string, input: string, permission: Permission) {
    const p = this.project(projectId, permission);
    return this.validateUnder(p, p.rootPath, input);
  }

  private externalRoot(p: Project, dir: string) {
    const overlaps = (r: string) => inside(r, dir) || inside(dir, r);
    const root = managedRoot(this.config());
    if (overlaps(root)) {
      if (path.dirname(dir) !== path.join(root, partition(p))) return false;
      validateManagedRoot(this.config(), this.dataDir);
      checkDirectory(path.dirname(dir), true, false);
    }
    return (
      !overlaps(this.dataDir) &&
      !this.config().projects.some((p) => overlaps(p.rootPath))
    );
  }

  worktreeFilter(projectId: string) {
    this.project(projectId, "gitRead");
    const project = this.configuredProject(projectId);
    const root = project.rootPath;
    const linked = new Set(linkedWorkspaces(root).map((w) => w.rootPath));
    return (dir: string) =>
      dir === root || (linked.has(dir) && this.externalRoot(project, dir))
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
              .filter((dir) => this.externalRoot(this.configuredProject(id), dir))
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
    const copy = allocateCopy(this.dataDir, "trash");
    const relative = path.relative(
      this.project(projectId, "fsDelete").rootPath,
      file,
    );
    const backup = path.join(copy.root, projectId, relative);
    let dir = copy.root;
    for (const segment of path.relative(copy.root, path.dirname(backup)).split(path.sep)) {
      dir = path.join(dir, segment);
      fs.mkdirSync(dir, { mode: 0o700 });
      copy.expected.add(dir);
    }
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    copy.expected.add(backup);
    copy.seal();
    fs.unlinkSync(file);
    return { deleted: true, backup: path.relative(this.dataDir, backup) };
  }
}
