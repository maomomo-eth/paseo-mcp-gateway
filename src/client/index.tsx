import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SettingsPanel } from "./SettingsPanel";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "gateway",
    title: "MCP Gateway",
    icon: "Network",
    Component: SettingsPanel,
  });
}
