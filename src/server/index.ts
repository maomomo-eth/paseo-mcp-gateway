import type {
  PluginHandlerContext,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import path from "node:path";
import os from "node:os";
import { management, recent, pairing, relayStatus, cloudflaredStatus, cloudflaredBinary, taskBoard, closeTask, delegateTask, storageManagement } from "../shared/types";
import { Store } from "./config-store";
import { Gateway } from "./mcp-server";
import { PaseoAdapter, MockAdapter } from "./paseo-bridge";
import { Denied, managedRoot } from "./sandbox";
import { recover, setRetention } from "./recovery";
import { checkContainersIdle } from "./checks";
import { storageUsage } from "./storage-usage";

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
  let inspecting = false;
  server.handle(storageManagement, async input => {
    await ready;
    if (inspecting) throw new Denied("正在检查存储，请稍后重试");
    inspecting = true;
    const { box, tasks } = gateway;
    const cfg = box.config();
    try {
      if (input.action === "retention") setRetention(box.dataDir, input.days);
      const result = await recover(box.dataDir, input.action === "cleanup", checkContainersIdle);
      const worktrees = await storageUsage(box, tasks);
      if (box.config() !== cfg) throw new Denied();
      return { ...result, worktrees, worktreeRoot: managedRoot(cfg) };
    } catch {
      throw new Denied("存储状态异常或权限发生变化，请重新检查");
    } finally {
      inspecting = false;
    }
  });
  server.handle(relayStatus, () => gateway.relay.status);
  server.handle(cloudflaredStatus, () => gateway.cloudflared.status);
  server.handle(cloudflaredBinary, async (input, context) => {
    api = context.paseo;
    await ready;
    if (input.action === "install") return gateway.startCloudflaredInstall();
    return gateway.cloudflaredBinaryInfo();
  });
  server.handle(taskBoard, async () => {
    await ready;
    return gateway.tasks.panelBoard();
  });
  server.handle(closeTask, async (input) => {
    await ready;
    return gateway.tasks.closeFromPanel(input, root => gateway.checks.hasActiveCheck(root));
  });
  server.handle(delegateTask, async (input, context) => {
    api = context.paseo;
    await ready;
    const task = gateway.tasks.board(input.projectId).find(t => t.taskId === input.taskId);
    if (!task || task.goal !== input.goal || task.summary !== input.summary)
      throw new Denied("任务内容已变化，请重新核对后委派");
    return gateway.bridge.delegate(input.projectId, input.taskId, input.provider, input.model);
  });
  server.handle(management, async (input, context) => {
    api = context.paseo;
    await ready;
    if (input.action === "get") return gateway.state();
    if (input.action === "revoke") return gateway.revoke();
    return gateway.update(input.config, input.passwords);
  });
  server.handle(pairing, async (_, context) => {
    api = context.paseo;
    await ready;
    return gateway.pair();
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
  if (!running)
    throw new Error(error ?? "请先配置 server.publicOrigin 并启用 OAuth 服务");
  console.log(
    "Mock 网关监听端口",
    config.server.proxyPort,
    "数据目录",
    gateway.store.dir,
  );
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => void gateway.stop());
}
