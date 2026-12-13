import { configSchema, type Config } from "../shared/types";

// 使用管理面板的公开配置格式，禁止将服务端私有字段带入备份。
export function serializeBackup(saved: Config) {
  const config = configSchema.parse(saved);
  config.relay.hasPassword = false;
  config.relay.socks.hasPassword = false;
  return JSON.stringify(config, null, 2) + "\n";
}
