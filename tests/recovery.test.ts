import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  allocateCopy,
  recover,
  retentionDays,
  setRetention,
} from "../src/server/recovery";

const day = 86_400_000;
const idle = async () => true;
const empty = { eligible: 0, bytes: 0, removed: 0, freed: 0, skipped: 0, errors: 0 };
const payload = "副本";
const bytes = Buffer.byteLength(payload);

function fixture(t: TestContext) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "recovery-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return path.join(base, "data");
}

function sealed(data: string, kind: "run" | "trash") {
  const copy = allocateCopy(data, kind);
  const dir = path.join(copy.root, "project");
  const file = path.join(dir, "file.txt");
  fs.mkdirSync(dir);
  fs.writeFileSync(file, payload, "utf8");
  copy.expected.add(dir);
  copy.expected.add(file);
  copy.seal();
  const record = path.join(path.dirname(copy.root), "." + path.basename(copy.root) + ".json");
  return { ...copy, file, record };
}

function readMarker(record: string) {
  return JSON.parse(fs.readFileSync(record, "utf8"));
}

// 不依赖系统分配的 PID，也不向其他进程发送信号。
function ownerExited(t: TestContext) {
  t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("进程已退出"), { code: "ESRCH" });
  });
}

function snapshot(data: string) {
  const names = fs.readdirSync(data, { recursive: true, encoding: "utf8" });
  return ["", ...names.sort()].map((name) => {
    const file = path.join(data, name);
    const s = fs.lstatSync(file, { bigint: true });
    return [name, s.ino, s.ctimeNs, s.mtimeNs, s.isFile() && fs.readFileSync(file, "utf8")];
  });
}

test("空目录预览不创建数据目录或策略", async (t) => {
  const data = fixture(t);
  assert.equal(retentionDays(data), 0);
  assert.deepEqual(await recover(data, false, idle), { days: 0, runs: empty, trash: empty });
  assert.equal(fs.existsSync(data), false);
});

test("过期副本预览只统计文件字节，执行后清除标记且重复清理幂等", async (t) => {
  const data = fixture(t);
  ownerExited(t);
  setRetention(data, 1);
  const run = sealed(data, "run");
  const trash = sealed(data, "trash");
  const now = Date.now() + 2 * day;
  const before = snapshot(data);
  const preview = { ...empty, eligible: 1, bytes };
  assert.deepEqual(await recover(data, false, idle, now), { days: 1, runs: preview, trash: preview });
  assert.deepEqual(snapshot(data), before);

  const cleaned = { ...preview, removed: 1, freed: bytes };
  assert.deepEqual(await recover(data, true, idle, now), { days: 1, runs: cleaned, trash: cleaned });
  for (const copy of [run, trash]) {
    assert.equal(fs.existsSync(copy.root), false);
    assert.equal(fs.existsSync(copy.record), false);
  }
  assert.deepEqual(await recover(data, true, idle, now), { days: 1, runs: empty, trash: empty });
});

test("保留期默认关闭，启用不追溯旧备份，停用再启用不恢复旧批次的授权", async (t) => {
  const data = fixture(t);
  const legacy = sealed(data, "trash");
  assert.equal(fs.existsSync(legacy.record), false);
  setRetention(data, 1);
  const cancelled = sealed(data, "trash");
  assert.ok(fs.existsSync(cancelled.record));
  setRetention(data, 0);
  assert.equal(retentionDays(data), 0);
  const disabled = sealed(data, "trash");
  assert.equal(fs.existsSync(disabled.record), false);
  const off = await recover(data, true, idle, Date.now() + 2 * day);
  assert.equal(off.days, 0);
  assert.equal(off.trash.eligible, 0);

  setRetention(data, 1);
  const current = sealed(data, "trash");
  const { trash } = await recover(data, true, idle, Date.now() + 2 * day);
  assert.equal(trash.removed, 1);
  assert.equal(fs.existsSync(current.root), false);
  for (const copy of [legacy, cancelled, disabled]) {
    assert.equal(fs.readFileSync(copy.file, "utf8"), payload);
  }
});

test("调整保留天数对当前批次生效，拒绝越界或非整数且不改动策略", async (t) => {
  const data = fixture(t);
  setRetention(data, 3650);
  const copy = sealed(data, "trash");
  const created = readMarker(copy.record).created;
  for (const days of [-1, 1.5, 3651, NaN]) assert.throws(() => setRetention(data, days));
  assert.equal(retentionDays(data), 3650);
  setRetention(data, 2);
  const at = created + 2 * day;
  assert.equal((await recover(data, true, idle, at - 1)).trash.eligible, 0);
  assert.ok(fs.existsSync(copy.file));
  assert.equal((await recover(data, true, idle, at)).trash.removed, 1);
  assert.equal(fs.existsSync(copy.root), false);
});

test("检查副本须满一天、原进程已退出且容器确认空闲才可清理", async (t) => {
  const data = fixture(t);
  const copy = sealed(data, "run");
  const at = readMarker(copy.record).created + day;
  const probe = t.mock.fn(idle);
  const skipped = { ...empty, skipped: 1 };
  assert.deepEqual((await recover(data, true, probe, at)).runs, skipped);
  ownerExited(t);
  assert.deepEqual((await recover(data, true, probe, at - 1)).runs, skipped);
  assert.equal(probe.mock.callCount(), 0);
  assert.deepEqual((await recover(data, true, async () => false, at)).runs, skipped);
  const unavailable = async () => { throw new Error("无法确认容器状态"); };
  assert.equal((await recover(data, true, unavailable, at)).runs.removed, 0);
  assert.equal(fs.readFileSync(copy.file, "utf8"), payload);
  assert.equal((await recover(data, true, probe, at)).runs.removed, 1);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(fs.existsSync(copy.root), false);
});

test("容器检查期间标记消失，不得根据先前的标记删除检查副本", async (t) => {
  const data = fixture(t);
  ownerExited(t);
  const copy = sealed(data, "run");
  const probe = async () => {
    fs.unlinkSync(copy.record);
    return true;
  };
  const { runs } = await recover(data, true, probe, Date.now() + 2 * day);
  assert.equal(fs.existsSync(copy.record), false);
  assert.ok(fs.existsSync(copy.file), "标记已撤销，副本应保留");
  assert.equal(runs.removed, 0);
});

test("容器占用时，所有过期检查副本都应计入跳过数", async (t) => {
  const data = fixture(t);
  ownerExited(t);
  const copies = [sealed(data, "run"), sealed(data, "run")];
  const { runs } = await recover(data, true, async () => false, Date.now() + 2 * day);
  for (const copy of copies) assert.ok(fs.existsSync(copy.file));
  assert.deepEqual(runs, { ...empty, skipped: copies.length });
});

test("备份建立与封存期间启用或重启策略，不给在途副本补授权", async (t) => {
  const data = fixture(t);
  const before = allocateCopy(data, "trash");
  setRetention(data, 1);
  before.seal();
  const pending = allocateCopy(data, "trash");
  setRetention(data, 0);
  setRetention(data, 1);
  pending.seal();
  const { trash } = await recover(data, true, idle, Date.now() + 2 * day);
  assert.equal(trash.eligible, 0);
  for (const copy of [before, pending]) assert.ok(fs.existsSync(copy.root));
});

test("无效标记、异主机、未知目录与未封存副本不影响有效副本的回收", async (t) => {
  const data = fixture(t);
  ownerExited(t);
  const valid = sealed(data, "run");
  const base = path.dirname(valid.root);
  const unknown = path.join(base, "run-legacy");
  fs.mkdirSync(unknown);
  const pending = allocateCopy(data, "run");
  const broken = sealed(data, "run");
  fs.writeFileSync(broken.record, "{", "utf8");
  const invalid = [
    { name: path.basename(valid.root) },
    { kind: "trash" },
    { version: 2 },
    { host: "0".repeat(64) },
    { fingerprint: "0".repeat(64) },
    { pid: -1 },
  ].map((change) => {
    const copy = sealed(data, "run");
    fs.writeFileSync(copy.record, JSON.stringify({ ...readMarker(copy.record), ...change }), "utf8");
    return copy;
  });
  const { runs } = await recover(data, true, idle, Date.now() + 2 * day);
  assert.equal(runs.removed, 1);
  assert.ok(runs.errors > 0);
  assert.equal(fs.existsSync(valid.root), false);
  assert.ok(fs.existsSync(unknown));
  assert.ok(fs.existsSync(pending.root));
  for (const copy of [broken, ...invalid]) {
    assert.equal(fs.readFileSync(copy.file, "utf8"), payload);
    assert.ok(fs.existsSync(copy.record));
  }
});

test("标记和存储根目录均不得通过符号链接授权删除", async (t) => {
  const data = fixture(t);
  setRetention(data, 1);
  const copy = sealed(data, "trash");
  const target = path.join(data, "record");
  fs.renameSync(copy.record, target);
  fs.symlinkSync(target, copy.record);
  const now = Date.now() + 2 * day;
  assert.equal((await recover(data, true, idle, now)).trash.eligible, 0);
  assert.ok(fs.lstatSync(copy.record).isSymbolicLink());
  fs.unlinkSync(copy.record);
  fs.renameSync(target, copy.record);

  const base = path.dirname(copy.root);
  const moved = path.join(data, "moved");
  fs.renameSync(base, moved);
  fs.symlinkSync(moved, base, "dir");
  assert.throws(() => setRetention(data, 0));
  assert.equal((await recover(data, true, idle, now)).trash.eligible, 0);
  assert.equal(fs.readFileSync(copy.file, "utf8"), payload);
  assert.ok(fs.existsSync(copy.record));
});

test("备份被改写、混入新文件或出现软硬链接时保留整棵目录", async (t) => {
  const data = fixture(t);
  setRetention(data, 1);
  const changed = sealed(data, "trash");
  fs.appendFileSync(changed.file, "!", "utf8");
  const added = sealed(data, "trash");
  const extra = path.join(added.root, "extra");
  fs.writeFileSync(extra, "extra", "utf8");
  const linked = sealed(data, "trash");
  const outside = path.join(data, "outside");
  fs.writeFileSync(outside, "outside", "utf8");
  const link = path.join(linked.root, "link");
  fs.symlinkSync(outside, link);
  const hard = sealed(data, "trash");
  fs.linkSync(hard.file, path.join(data, "hardlink"));

  const { trash } = await recover(data, true, idle, Date.now() + 2 * day);
  assert.equal(trash.eligible, 0);
  assert.equal(trash.freed, 0);
  assert.equal(fs.readFileSync(changed.file, "utf8"), payload + "!");
  assert.equal(fs.readFileSync(extra, "utf8"), "extra");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(outside, "utf8"), "outside");
  for (const copy of [added, linked, hard]) assert.equal(fs.readFileSync(copy.file, "utf8"), payload);
});

test("检查结束自动清理仅删除原副本，保留备份和封存后被改写的文件", (t) => {
  const data = fixture(t);
  const run = sealed(data, "run");
  run.cleanup();
  assert.equal(fs.existsSync(run.root), false);
  assert.equal(fs.existsSync(run.record), false);
  const trash = sealed(data, "trash");
  trash.cleanup();
  assert.equal(fs.readFileSync(trash.file, "utf8"), payload);
  const changed = sealed(data, "run");
  fs.appendFileSync(changed.file, "!", "utf8");
  changed.cleanup();
  assert.equal(fs.readFileSync(changed.file, "utf8"), payload + "!");
});

test("检查结束时标记名称已被替换，即使指纹未变也应停止自动清理", (t) => {
  const data = fixture(t);
  const run = sealed(data, "run");
  const marker = { ...readMarker(run.record), name: "another-copy" };
  fs.writeFileSync(run.record, JSON.stringify(marker), "utf8");
  run.cleanup();
  assert.ok(fs.existsSync(run.file), "不应删除标记指向其他目录的副本");
  assert.deepEqual(readMarker(run.record), marker);
});

test("策略文件损坏时报告错误且不得清理备份或修写策略", async (t) => {
  const data = fixture(t);
  setRetention(data, 1);
  const copy = sealed(data, "trash");
  const policy = path.join(path.dirname(copy.root), ".retention.json");
  fs.writeFileSync(policy, "{", "utf8");
  const before = snapshot(data);
  const { trash } = await recover(data, true, idle, Date.now() + 2 * day);
  assert.ok(trash.errors > 0);
  assert.equal(trash.removed, 0);
  assert.deepEqual(snapshot(data), before);
});

test("未封存的检查副本出现清单外文件或 Git 元数据时拒绝封存及清理", (t) => {
  const data = fixture(t);
  for (const name of ["unexpected", ".git"]) {
    const copy = allocateCopy(data, "run");
    const file = path.join(copy.root, name);
    fs.writeFileSync(file, payload, "utf8");
    if (name === ".git") copy.expected.add(file);
    assert.throws(() => copy.seal());
    copy.cleanup();
    assert.equal(fs.readFileSync(file, "utf8"), payload);
  }
});
