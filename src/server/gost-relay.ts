import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import type { RelayStatus } from "../shared/types";

export class GostRelay {
  status: RelayStatus = "off";
  private child?: ChildProcess;
  private port?: number;
  private fingerprint?: string;

  constructor(private readonly dir: string) {}

  async stop() {
    const child = this.child;
    this.child = undefined;
    this.status = "off";
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  async sync(port: number, payload: string) {
    const fingerprint = createHash("sha256").update(payload).digest("hex");
    if (this.child && port === this.port && fingerprint === this.fingerprint)
      return;
    await this.stop();
    if (!port) return;
    const bin = join(this.dir, "gateway-relay");
    try {
      // 不能由前端指定可执行文件或任意转发目标。
      const dir = lstatSync(this.dir),
        file = lstatSync(bin);
      if (
        !dir.isDirectory() ||
        !file.isFile() ||
        dir.uid !== process.getuid?.() ||
        file.uid !== dir.uid ||
        (dir.mode & 0o777) !== 0o700 ||
        (file.mode & 0o7777) !== 0o700
      )
        throw new Error();
      const args = ["-port", String(port), "-stdin"];
      const child = spawn(bin, args, {
        cwd: this.dir,
        env: { LANG: "C.UTF-8" },
        stdio: ["pipe", "pipe", "ignore"],
        shell: false,
      });
      this.child = child;
      this.port = port;
      this.fingerprint = fingerprint;
      this.status = "connecting";
      const lines = createInterface({ input: child.stdout! });
      lines.on("line", (value) => {
        if (
          child === this.child &&
          (value === "connected" || value === "retrying")
        )
          this.status = value;
      });
      const failed = (code?: number | null) => {
        if (child !== this.child) return;
        this.child = undefined;
        this.status = code === 2 ? "invalid" : "failed";
      };
      child.once("error", () => failed());
      child.once("close", failed);
      child.stdin!.on("error", () => child.kill("SIGTERM"));
      child.stdin!.write(payload + "\n", "utf8");
    } catch {
      this.status = "failed";
    }
  }
}
