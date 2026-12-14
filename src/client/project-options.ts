import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { checkMemorySchema, defaultDeny, permissionsSchema, type Project } from "../shared/types";

type HostProject = Awaited<
  ReturnType<PluginPaseoApi["projects"]["list"]>
>["projects"][number];
export type ProjectOption = Pick<Project, "name" | "rootPath">;

// 只用于面板去重，不改写送往服务端校验的原始路径。
function rootKey(path: string) {
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(path))
    return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return path.replace(/\/+$/, "");
}

export function projectOptions(
  projects: readonly HostProject[],
  configured: readonly ProjectOption[],
) {
  const seen = new Set(configured.map((p) => rootKey(p.rootPath)));
  const options: ProjectOption[] = [];
  for (const p of projects) {
    const rootPath = p.projectRootPath;
    const key = rootKey(rootPath);
    if (!key || seen.has(key)) continue;
    const name = p.projectCustomName?.trim() || p.projectDisplayName.trim();
    if (!name) continue;
    seen.add(key);
    options.push({ name, rootPath });
  }
  return options.sort(
    (a, b) =>
      a.name.localeCompare(b.name) || a.rootPath.localeCompare(b.rootPath),
  );
}

export function projectDraft(
  existing: readonly Project[],
  option?: ProjectOption,
): Project {
  let stamp = Date.now();
  while (existing.some((p) => p.id === "p-" + stamp.toString(36))) stamp++;
  return {
    id: "p-" + stamp.toString(36),
    name: option?.name ?? "",
    rootPath: option?.rootPath ?? "",
    permissions: permissionsSchema.parse({}),
    checkMemoryMiB: checkMemorySchema.parse(undefined),
    allowedProviders: [],
    allowedModes: [],
    defaultModes: [],
    denyGlobs: [...defaultDeny],
  };
}
