import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { SettingsPanel } from "./SettingsPanel";

const screen = { screenId: "dashboard" };
const title = "MCP Gateway";

function GatewayShortcut({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Network"
      active={currentScreen?.screenId === screen.screenId}
      onPress={() => openScreen(screen)}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const remove = [
    client.addSettingsScreen({ id: "gateway", title, icon: "Network", Component: SettingsPanel }),
    client.addScreen({ id: screen.screenId, title, Component: SettingsPanel }),
    client.addSidebarHeaderItem({ id: "gateway", title, Component: GatewayShortcut }),
    client.addCommandCenterItem({
      id: "open-gateway",
      title: "打开 MCP Gateway",
      icon: "Network",
      keywords: ["Gemini", "网关", "任务中心", "工作树"],
      context: "global",
      onSelect: ({ openScreen }) => openScreen(screen),
    }),
  ];
  return () => remove.reverse().forEach(dispose => dispose());
}
