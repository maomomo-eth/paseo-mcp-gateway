import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { projectDraft, projectOptions } from "../src/client/project-options";
import { Store } from "../src/server/config-store";
import { defaultDeny } from "../src/shared/types";

function hostProject(root: string) {
  return {
    projectId: "host:" + root,
    projectKind: "git" as const,
    projectDisplayName: "示例",
    projectRootPath: root,
    workspaceDirectory: "/worktrees/feature",
  };
}

test("同名项目使用各自的项目根目录，不从工作区推断路径", () => {
  const projects = [hostProject("/b/app"), hostProject("/a/app")];
  assert.deepEqual(projectOptions(projects, []), [
    { name: "示例", rootPath: "/a/app" },
    { name: "示例", rootPath: "/b/app" },
  ]);
  assert.deepEqual(
    projectOptions([{ ...projects[0], projectCustomName: "自定义" }], []),
    [{ name: "自定义", rootPath: "/b/app" }],
  );
  assert.deepEqual(projectOptions([], []), []);
});

test("按根目录排除重复候选、已有授权和草稿，不按名称去重", () => {
  const configured = [
    { name: "原有", rootPath: "/a/app/" },
    { name: "草稿", rootPath: "C:\\Dev\\app" },
  ];
  const projects = ["/a/app", "c:/dev/app/", "/b/app", "/b/app/"].map(
    hostProject,
  );
  assert.deepEqual(projectOptions(projects, configured), [
    { name: "示例", rootPath: "/b/app" },
  ]);
});

test("选择和手动新增都只创建零权限草稿，保存时仍校验真实目录", (t) => {
  const base = fs.mkdtempSync(path.resolve(".project-options-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const store = new Store(path.join(base, "data"));
  const root = path.join(base, "repo");
  const child = path.join(root, "sub");
  const link = path.join(base, "link");
  fs.mkdirSync(child, { recursive: true });
  fs.symlinkSync(root, link, "dir");
  const manual = projectDraft([]);
  assert.equal(manual.rootPath, "");
  assert.equal(manual.name, "");
  const [option] = projectOptions([hostProject(root)], []);
  const draft = projectDraft([], option);
  assert.equal(draft.permissions.allowWorktreeAccess, false);
  assert.equal(draft.permissions.runChecks, false);
  assert.ok(Object.values(draft.permissions).every(value => value === false));
  assert.deepEqual(draft.allowedProviders, []);
  assert.deepEqual(draft.allowedModes, []);
  assert.deepEqual(draft.denyGlobs, defaultDeny);
  draft.permissions.fsRead = true;
  assert.equal(manual.permissions.fsRead, false);
  assert.deepEqual(store.config.projects, []);
  const valid = store.validate({ server: {}, projects: [draft] });
  assert.deepEqual(valid.projects, [draft]);
  const other = projectDraft(valid.projects, option);
  assert.notEqual(other.id, draft.id);
  for (const rootPath of [root, child, link, "relative"]) {
    assert.throws(() =>
      store.validate({ ...valid, projects: [draft, { ...other, rootPath }] }),
    );
  }
});
