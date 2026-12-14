import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const day = 86_400_000;
const policySchema = z.strictObject({
  days: z.int().min(0).max(3650),
  epoch: z.uuid(),
});
const markerSchema = z.strictObject({
  version: z.literal(1),
  kind: z.enum(["run", "trash"]),
  name: z.string(),
  created: z.int().positive(),
  fingerprint: z.hash("sha256"),
  epoch: z.uuid().optional(),
  pid: z.int().positive().max(0x7fffffff),
  host: z.hash("sha256"),
});
type Marker = z.infer<typeof markerSchema>;
type Kind = Marker["kind"];
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
const owned = (s: fs.Stats) => !process.getuid || s.uid === process.getuid();

function baseDirectory(data: string, kind: Kind, create = false) {
  let dir = data;
  for (const part of ["", ...(kind === "run" ? [".checks", "runs"] : [".trash"])]) {
    if (part) dir = path.join(dir, part);
    if (create && !stat(dir)) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    const s = stat(dir);
    if (!s) return;
    if (!s.isDirectory() || !owned(s) || (process.getuid && (s.mode & 0o022)) ||
        fs.realpathSync.native(dir) !== dir || stat(path.join(dir, ".git")))
      throw new Error("存储目录不安全");
  }
  return dir;
}

function readRecord(file: string): unknown {
  const s = stat(file);
  if (!s?.isFile() || !owned(s) || s.nlink !== 1 || s.size > 2048 ||
      (process.getuid && (s.mode & 0o077))) throw new Error("存储记录无效");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== s.dev || opened.ino !== s.ino || opened.ctimeMs !== s.ctimeMs)
      throw new Error("存储记录已变化");
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

function writeNew(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value), { encoding: "utf8", flag: "wx", mode: 0o600 });
}

// 单独保存在本机，不从配置导入或导出授权。停用后再次开启使用新批次。
function policy(data: string) {
  const base = baseDirectory(data, "trash");
  if (!base) return;
  const file = path.join(base, ".retention.json");
  if (stat(file)) return policySchema.parse(readRecord(file));
}

export function retentionDays(data: string) {
  return policy(data)?.days ?? 0;
}

export function setRetention(data: string, days: number) {
  const current = policy(data);
  const value = policySchema.parse({ days, epoch: days && current?.days ? current.epoch : randomUUID() });
  const file = path.join(baseDirectory(data, "trash", true)!, ".retention.json");
  const temp = file + "." + randomUUID();
  writeNew(temp, value);
  fs.renameSync(temp, file);
}

function hostIdentity() {
  const ns = process.platform === "linux" ? fs.readlinkSync("/proc/self/ns/pid") : "";
  return createHash("sha256").update(JSON.stringify([os.hostname(), ns, process.env.DOCKER_HOST])).digest("hex");
}

function ownerGone(m: Marker) {
  if (m.host !== hostIdentity()) return false;
  try {
    process.kill(m.pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// 仅对网关生成的普通文件树建清单。身份、路径或内容属性改变均失效。
function inventory(root: string, expected?: Set<string>) {
  const hash = createHash("sha256");
  const entries: { file: string; s: fs.Stats }[] = [];
  const device = fs.lstatSync(path.dirname(root)).dev;
  let bytes = 0;
  function visit(file: string) {
    const s = fs.lstatSync(file);
    if (s.dev !== device || !owned(s) || (!s.isDirectory() && (!s.isFile() || s.nlink !== 1)) ||
        entries.length >= 50000 || (expected && !expected.has(file)))
      throw new Error("副本包含未知内容");
    hash.update(JSON.stringify([path.relative(root, file), s.dev, s.ino, s.mode, s.ctimeMs, s.mtimeMs, s.size]));
    entries.push({ file, s });
    if (s.isDirectory()) {
      if (fs.realpathSync.native(file) !== file) throw new Error("副本目录已改变");
      for (const name of fs.readdirSync(file).sort()) {
        if (name.toLowerCase() === ".git" || name.includes("\uFFFD")) throw new Error("非隔离副本");
        visit(path.join(file, name));
      }
    } else bytes += s.size;
  }
  visit(root);
  if (!entries[0].s.isDirectory() || (expected && expected.size !== entries.length))
    throw new Error("副本不完整");
  return { fingerprint: hash.digest("hex"), entries, bytes };
}

function removeVerified(snapshot: ReturnType<typeof inventory>) {
  // 不使用递归 rm；出现新增项时 rmdir 失败，绝不吞掉未知文件。
  for (const { file, s } of snapshot.entries.reverse()) {
    if (fs.realpathSync.native(path.dirname(file)) !== path.dirname(file)) throw new Error("目录已改变");
    const current = fs.lstatSync(file);
    if (s.dev !== current.dev || s.ino !== current.ino || current.mode !== s.mode ||
        (s.isFile() && (current.nlink !== 1 || current.ctimeMs !== s.ctimeMs)))
      throw new Error("副本已改变");
    if (s.isDirectory()) fs.rmdirSync(file);
    else fs.unlinkSync(file);
  }
}

export function allocateCopy(data: string, kind: Kind) {
  const base = baseDirectory(data, kind, true)!;
  const initialPolicy = kind === "trash" ? policy(data) : undefined;
  const name = kind + "-" + randomUUID();
  const root = path.join(base, name);
  const record = path.join(base, "." + name + ".json");
  fs.mkdirSync(root, { mode: 0o700 });
  const expected = new Set([root]);
  let sealed: Marker | undefined;
  return {
    root, expected,
    seal() {
      const retention = kind === "trash" ? policy(data) : undefined;
      if (kind === "trash" && (!retention?.days || retention.epoch !== initialPolicy?.epoch)) return;
      const marker: Marker = {
        version: 1, name, kind, created: Date.now(),
        pid: process.pid, host: hostIdentity(), ...(retention ? { epoch: retention.epoch } : {}),
        fingerprint: inventory(root, expected).fingerprint,
      };
      writeNew(record, marker);
      sealed = marker;
    },
    cleanup() {
      if (kind !== "run") return;
      try {
        if (baseDirectory(data, kind) !== base) return;
        const snapshot = inventory(root, expected);
        if (sealed && (snapshot.fingerprint !== sealed.fingerprint ||
            !isDeepStrictEqual(markerSchema.parse(readRecord(record)), sealed))) return;
        removeVerified(snapshot);
        if (sealed) fs.unlinkSync(record);
      } catch {
        // 未能验证时保留，不能退回到按目录名删除。
      }
    },
  };
}

export async function recover(data: string, clean: boolean, containersIdle: () => Promise<boolean>, now = Date.now()) {
  let idle: boolean | undefined;
  let days = 0;
  async function scan(kind: Kind) {
    const result = { eligible: 0, bytes: 0, removed: 0, freed: 0, skipped: 0, errors: 0 };
    try {
      const base = baseDirectory(data, kind);
      if (!base) return result;
      const retention = kind === "trash" ? policy(data) : undefined;
      if (retention) days = retention.days;
      for (const name of fs.readdirSync(base)) {
        if (name.startsWith(".")) continue;
        result.skipped++;
        if (!name.startsWith(kind + "-") || !z.uuid().safeParse(name.slice(kind.length + 1)).success ||
            (kind === "trash" && !retention?.days)) continue;
        try {
          const record = path.join(base, "." + name + ".json");
          if (!stat(record)) continue;
          const marker = markerSchema.parse(readRecord(record));
          if (marker.name !== name || marker.kind !== kind) continue;
          if (kind === "run") {
            if (now - marker.created < day || !ownerGone(marker)) continue;
            if (idle === undefined) {
              idle = await containersIdle().catch(() => false);
              if (baseDirectory(data, kind) !== base) break;
            }
            if (!idle) continue;
          } else {
            if (retention?.epoch !== marker.epoch || now - marker.created < days * day)
              continue;
          }
          const snapshot = inventory(path.join(base, name));
          if (snapshot.fingerprint !== marker.fingerprint) continue;
          // 等待容器状态和核对清单期间，另一实例可能已完成或撤销清理。
          const current = markerSchema.parse(readRecord(record));
          if (!isDeepStrictEqual(current, marker)) continue;
          if (kind === "run" && !ownerGone(current)) continue;
          if (kind === "trash") {
            const active = policy(data);
            if (active?.days !== days || active.epoch !== marker.epoch) break;
          }
          result.eligible++;
          result.bytes += snapshot.bytes;
          if (clean) {
            removeVerified(snapshot);
            fs.unlinkSync(record);
            result.removed++;
            result.freed += snapshot.bytes;
          }
          result.skipped--;
        } catch {
          result.errors++;
        }
      }
    } catch {
      result.errors++;
    }
    return result;
  }
  const runs = await scan("run");
  const trash = await scan("trash");
  return { days, runs, trash };
}
