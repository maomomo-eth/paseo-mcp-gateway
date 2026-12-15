import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const { version, name } = JSON.parse(readFileSync("package.json", "utf8"));
const tag = "v" + version;
if (!/^v\d+\.\d+\.\d+$/.test(tag) || (process.env.RELEASE_TAG && process.env.RELEASE_TAG !== tag))
  throw new Error("发布标签与正式版本号不匹配");

const dir = mkdtempSync("dist/package-");
const archive = name + "-" + tag + ".zip";
const output = resolve("dist", archive);
try {
  const root = join(dir, name);
  mkdirSync(root);
  // 只打包入口实际依赖的代码；React 与 Paseo 上下文由宿主提供。
  for (const entry of ["index.client.tsx", "index.server.ts"]) {
    await build({
      entryPoints: [join("dist/plugin", entry)],
      outfile: join(root, entry),
      bundle: true,
      platform: entry.includes("client") ? "browser" : "node",
      format: "esm",
      target: "es2022",
      jsx: "automatic",
      legalComments: "eof",
      external: ["@getpaseo/plugin", "react", "react-native", "@tanstack/react-query"],
    });
  }
  copyFileSync("dist/plugin/paseo-plugin.json", join(root, "paseo-plugin.json"));
  copyFileSync("LICENSE", join(root, "LICENSE"));
  execFileSync("zip", ["-q", "-X", "-r", archive, name], { cwd: dir });
  copyFileSync(join(dir, archive), output);
  const hash = createHash("sha256").update(readFileSync(output)).digest("hex");
  writeFileSync(output + ".sha256", hash + "  " + archive + "\n", "utf8");
  console.log(archive, hash);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
