import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  configSchema,
  relayPasswords,
  type RelayPasswords,
  type Config,
} from "../shared/types";
import {
  importRelay,
  relayPayload,
  updatePasswords,
  validateRelay,
} from "./relay-profile";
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
  private file: string;
  private passwords: RelayPasswords = {};
  config: Config;
  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dir = fs.realpathSync(dir);
    this.file = path.join(this.dir, "config.json");
    const saved = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, "utf8").replace(/^\uFEFF/, ""))
      : { server: {} };
    // 旧版的本地监听和静态密钥不再进入配置或 RPC。
    delete saved.server.host;
    delete saved.server.port;
    delete saved.server.authToken;
    this.passwords = relayPasswords.parse(saved.relaySecrets ?? {});
    delete saved.relaySecrets;
    if (!saved.relay && saved.server.gostSource) {
      const shared = saved.server.gostSource === "local-files-mcp";
      const imported = importRelay(this.dir, shared);
      if (imported) {
        saved.relay = imported.relay;
        this.passwords = imported.passwords;
        if (!shared) saved.server.gostRemotePort = imported.remote;
      }
    }
    delete saved.server.gostSource;
    // 启动时保留已固定的真实根路径；不能因目录被替换为链接而自动改授权。
    this.config = this.validate(saved, false);
    this.save(this.config);
  }
  validate(input: unknown, resolve = true) {
    const cfg = configSchema.parse(input);
    validateRelay(cfg);
    if (cfg.server.proxyPort === 6768) throw new Denied("该端口已停用");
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
  relayPayload() {
    return relayPayload(this.config, this.passwords);
  }
  save(next: Config, input: RelayPasswords = {}) {
    const passwords = updatePasswords(
      next.relay,
      this.config.relay,
      this.passwords,
      input,
    );
    atomic(this.file, { ...next, relaySecrets: passwords });
    this.passwords = passwords;
    this.config = next;
  }
}
