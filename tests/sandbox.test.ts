import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import path from "node:path";
import { Sandbox, Denied } from "../src/server/sandbox";
import { configSchema } from "../src/shared/types";

test("沙箱边界", async (t) => {
  const base = fs.mkdtempSync(path.resolve(".sandbox-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "repo");
  fs.mkdirSync(root);
  const outside = path.join(base, "repo-other");
  fs.mkdirSync(outside);
  const config = configSchema.parse({
    server: { authToken: "a".repeat(40) },
    projects: [
      {
        id: "p",
        name: "test",
        rootPath: root,
        permissions: { fsRead: true, fsDelete: true },
        denyGlobs: ["private/**"],
      },
    ],
  });
  const box = new Sandbox(() => config, path.join(base, "data"));
  const check = (p: string) => box.validatePath("p", p, "fsRead");
  await t.test("项目、权限与路径穿越", () => {
    assert.throws(() => box.validatePath("bad", ".", "fsRead"), Denied);
    assert.throws(() => box.validatePath("p", ".", "fsWrite"), Denied);
    for (const file of ["../repo-other/x", outside, "a/../../x", "x\\..\\a"])
      assert.throws(() => check(file), Denied);
    assert.equal(check("new/dir/a"), path.join(root, "new/dir/a"));
  });
  await t.test("目录软链接、悬空软链接和硬链接", () => {
    fs.symlinkSync(outside, path.join(root, "escape"), "dir");
    fs.symlinkSync(path.join(outside, "missing"), path.join(root, "broken"));
    fs.writeFileSync(path.join(outside, "a"), "a", "utf8");
    fs.linkSync(path.join(outside, "a"), path.join(root, "hard"));
    for (const file of ["escape/a", "escape/new/x", "broken", "hard"])
      assert.throws(() => check(file), Denied);
  });
  await t.test("内置与自定义黑名单", () => {
    for (const file of [
      ".env",
      "src/.env.local",
      "a.pem",
      "a/b.key",
      ".git/config",
      "node_modules/x",
      "private/secret",
    ])
      assert.throws(() => check(file), /黑名单/);
  });
  await t.test("备份后删除", () => {
    fs.writeFileSync(check("x"), "content", "utf8");
    const result = box.trash("p", "x");
    assert.equal(
      fs.readFileSync(path.join(box.dataDir, result.backup), "utf8"),
      "content",
    );
    assert.equal(fs.existsSync(check("x")), false);
  });
});
