import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { configSchema, type Config } from "../shared/types";
import { Denied, inside, matches } from "./sandbox";

export const token = () => randomBytes(32).toString("base64url");
export function atomic(file: string, data: unknown) {
  const temp = file + "." + token();
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  fs.renameSync(temp, file);
}
export class Store {
  readonly dir: string;
  readonly admin: string;
  private file: string;
  config: Config;
  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dir = fs.realpathSync(dir);
    this.file = path.join(this.dir, "config.json");
    const secret = path.join(this.dir, "admin.token");
    if (!fs.existsSync(secret))
      fs.writeFileSync(secret, token(), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
    this.admin = fs.readFileSync(secret, "utf8").trim();
    if (!/^[\w-]{43}$/.test(this.admin)) throw new Error("管理凭证格式无效");
    const saved = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, "utf8").replace(/^\uFEFF/, ""))
      : { server: { authToken: token() } };
    // 启动时保留已固定的真实根路径；不能因目录被替换为链接而自动改授权。
    this.config = this.validate(saved, false);
    atomic(this.file, this.config);
  }
  validate(input: unknown, resolve = true) {
    const cfg = configSchema.parse(input);
    if (cfg.server.authToken === this.admin)
      throw new Denied("管理凭证必须独立");
    const roots: string[] = [],
      ids = new Set<string>();
    for (const p of cfg.projects) {
      if (!path.isAbsolute(p.rootPath)) throw new Denied("项目需要绝对路径");
      const root = resolve
        ? fs.realpathSync(p.rootPath)
        : path.resolve(p.rootPath);
      if (
        (resolve &&
          (!fs.statSync(root).isDirectory() ||
            root !== path.resolve(p.rootPath))) ||
        path.parse(root).root === root ||
        inside(this.dir, root) ||
        inside(root, this.dir)
      )
        throw new Denied("目录无效或与网关数据目录重叠");
      if (
        ids.has(p.id) ||
        roots.some((r) => inside(root, r) || inside(r, root))
      )
        throw new Denied("项目 ID 重复或目录重叠");
      matches(p.denyGlobs);
      ids.add(p.id);
      roots.push(root);
      p.rootPath = root;
    }
    return cfg;
  }
  save(next: Config) {
    atomic(this.file, next);
    this.config = next;
  }
}
