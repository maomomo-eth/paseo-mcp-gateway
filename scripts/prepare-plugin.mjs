import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const managed = process.argv.includes("--managed");
const out = managed ? "." : "dist/plugin";
const { version } = JSON.parse(readFileSync("package.json", "utf8"));

// Paseo 入口只引用同一运行端及 shared 下的模块。
function copyModules(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const file = join(src, entry.name);
    const output = join(dest, entry.name);
    if (entry.isDirectory()) copyModules(file, output);
    else if (entry.isFile() && /\.tsx?$/.test(entry.name)) copyFileSync(file, output);
  }
}
for (const dir of ["client", "server", "shared"]) copyModules(join("src", dir), join(out, dir));
writeFileSync(join(out, "shared/version.ts"), "export const version: string = " + JSON.stringify(version) + ";\n", "utf8");
if (!managed) {
  for (const name of ["index.client.tsx", "index.server.ts"]) copyFileSync(name, join(out, name));
  const manifest = JSON.parse(readFileSync("paseo-plugin.json", "utf8"));
  delete manifest.build;
  writeFileSync(join(out, "paseo-plugin.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
}
