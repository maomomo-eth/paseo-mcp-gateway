import type {
  PluginHandlerContext,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import path from "node:path";
import os from "node:os";
import { management, recent } from "../shared/types";
import { Store } from "./config-store";
import { Gateway } from "./mcp-server";
import { PaseoAdapter, MockAdapter } from "./paseo-bridge";
import { Denied } from "./sandbox";

export default function contribute(server: PluginServerContext) {
  let api: PluginHandlerContext["paseo"] | undefined;
  const gateway = new Gateway(
    new Store(
      process.env.PASEO_GATEWAY_DIR ??
        path.join(os.homedir(), ".paseo-mcp-gateway"),
    ),
    new PaseoAdapter(() => {
      if (!api) throw new Denied("请先在 Paseo 中打开网关设置");
      return api;
    }),
  );
  const ready = gateway.start();
  server.handle(management, async (input, context) => {
    api = context.paseo;
    await ready;
    if (input.action === "get") return gateway.state();
    return gateway.update(input.action === "save" ? input.config : undefined);
  });
  server.handle(recent, (_, context) => {
    api = context.paseo;
    return gateway.audit.recent();
  });
  return async () => {
    await ready;
    await gateway.stop();
  };
}

export async function standalone() {
  const gateway = new Gateway(
    new Store(process.env.PASEO_GATEWAY_DIR ?? path.resolve(".gateway")),
    new MockAdapter(),
  );
  await gateway.start();
  const { error, running, config } = gateway.state();
  if (!running) throw new Error(error ?? "服务未开启");
  console.log(
    "Mock 网关监听端口",
    config.server.port,
    "数据目录",
    gateway.store.dir,
  );
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => void gateway.stop());
}
