import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { CloudflaredStatus } from "../shared/types";
import type { CloudflaredPayload } from "./cloudflared-profile";
import { Socks5EdgeBridge, type EdgeTarget } from "./socks5-bridge";

export const DEFAULT_SYSTEM_PATHS: readonly string[] =
  process.platform === "darwin"
    ? [
        "/opt/homebrew/bin/cloudflared",
        "/usr/local/bin/cloudflared",
        "/usr/bin/cloudflared",
      ]
    : ["/usr/local/bin/cloudflared", "/usr/bin/cloudflared"];

export type CloudflaredOptions = {
  systemPaths?: readonly string[];
  edgeTargets?: readonly EdgeTarget[];
  pollIntervalMs?: number;
  baseRetryMs?: number;
  maxRetryMs?: number;
  connectGraceMs?: number;
};

const invalidTokenPattern =
  /provided tunnel token is not valid|invalid tunnel token|failed to decode.*token|error parsing.*token|unauthorized/i;
const connectedPattern = /registered tunnel connection/i;
const retryingPattern =
  /retrying connection|failed to dial|unable to establish connection/i;

export function resolveCloudflaredBinary(
  dataDir: string,
  systemPaths: readonly string[] = DEFAULT_SYSTEM_PATHS,
):
  | { ok: true; path: string; source: "data" | "system" }
  | { ok: false; reason: "missing" | "failed" } {
  const uid = process.getuid?.();
  let dirStat;
  try {
    dirStat = lstatSync(dataDir);
  } catch {
    return { ok: false, reason: "failed" };
  }
  if (
    !dirStat.isDirectory() ||
    (uid !== undefined && dirStat.uid !== uid) ||
    (dirStat.mode & 0o777) !== 0o700
  ) {
    return { ok: false, reason: "failed" };
  }

  const localBin = join(dataDir, "cloudflared");
  const localEntry = lstatSync(localBin, { throwIfNoEntry: false });
  if (localEntry) {
    if (
      localEntry.isFile() &&
      localEntry.uid === dirStat.uid &&
      (localEntry.mode & 0o7777) === 0o700
    ) {
      return { ok: true, path: localBin, source: "data" };
    }
    return { ok: false, reason: "failed" };
  }

  let sawUnsafe = false;
  for (const candidate of systemPaths) {
    const entry = lstatSync(candidate, { throwIfNoEntry: false });
    if (!entry) continue;
    try {
      const candParent = statSync(dirname(candidate));
      if (
        !candParent.isDirectory() ||
        (candParent.mode & 0o002) !== 0 ||
        (uid !== undefined && candParent.uid !== 0 && candParent.uid !== uid)
      ) {
        sawUnsafe = true;
        continue;
      }
      const real = realpathSync(candidate);
      const stat = lstatSync(real);
      const parentStat = statSync(dirname(real));
      const safeFile =
        stat.isFile() &&
        (stat.mode & 0o111) !== 0 &&
        (stat.mode & 0o022) === 0 &&
        (stat.mode & 0o6000) === 0 &&
        (uid === undefined || stat.uid === 0 || stat.uid === uid);
      const safeParent =
        parentStat.isDirectory() &&
        (parentStat.mode & 0o002) === 0 &&
        (uid === undefined || parentStat.uid === 0 || parentStat.uid === uid);
      if (safeFile && safeParent) {
        return { ok: true, path: real, source: "system" };
      }
      sawUnsafe = true;
    } catch {
      sawUnsafe = true;
    }
  }

  return { ok: false, reason: sawUnsafe ? "failed" : "missing" };
}

async function reserveLoopbackPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      probe.off("error", reject);
      resolve();
    });
  });
  const addr = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to reserve loopback metrics port");
  }
  return addr.port;
}

export class CloudflaredTunnel {
  status: CloudflaredStatus = "off";
  private generation = 0;
  private child?: ChildProcess;
  private bridge?: Socks5EdgeBridge;
  private pollTimer?: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private fingerprint?: string;

  readonly systemPaths: readonly string[];
  private readonly edgeTargets?: readonly EdgeTarget[];
  private readonly pollIntervalMs: number;
  private readonly baseRetryMs: number;
  private readonly maxRetryMs: number;
  private readonly connectGraceMs: number;

  constructor(
    private readonly dir: string,
    options: CloudflaredOptions = {},
  ) {
    this.systemPaths = options.systemPaths ?? DEFAULT_SYSTEM_PATHS;
    this.edgeTargets = options.edgeTargets;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.baseRetryMs = options.baseRetryMs ?? 1000;
    this.maxRetryMs = options.maxRetryMs ?? 30_000;
    this.connectGraceMs = options.connectGraceMs ?? 15_000;
  }

  private async closeBridge() {
    const bridge = this.bridge;
    this.bridge = undefined;
    if (bridge) await bridge.close();
  }

  async stop() {
    this.generation++;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.fingerprint = undefined;
    this.status = "off";

    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        }, 2000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill("SIGTERM");
      });
    }
    await this.closeBridge();
  }

  async sync(payload?: CloudflaredPayload) {
    const fingerprint = payload
      ? createHash("sha256").update(JSON.stringify(payload)).digest("hex")
      : undefined;
    if (
      payload &&
      fingerprint === this.fingerprint &&
      (this.child || this.retryTimer)
    ) {
      return;
    }
    await this.stop();
    if (!payload) return;
    const gen = this.generation;
    this.fingerprint = fingerprint;
    await this.launch(gen, payload, this.baseRetryMs);
  }

  private async launch(
    gen: number,
    payload: CloudflaredPayload,
    retryDelayMs: number,
  ) {
    if (gen !== this.generation) return;

    const resolved = resolveCloudflaredBinary(this.dir, this.systemPaths);
    if (!resolved.ok) {
      if (gen === this.generation) {
        this.status = resolved.reason;
        await this.closeBridge();
      }
      return;
    }

    if (payload.socks && !this.bridge) {
      try {
        const bridge = await Socks5EdgeBridge.start(
          payload.socks,
          this.edgeTargets,
        );
        if (gen !== this.generation) {
          await bridge.close();
          return;
        }
        this.bridge = bridge;
      } catch {
        if (gen === this.generation) this.status = "failed";
        return;
      }
    }

    let metricsPort: number;
    try {
      metricsPort = await reserveLoopbackPort();
    } catch {
      if (gen === this.generation) {
        this.status = "failed";
        await this.closeBridge();
      }
      return;
    }
    if (gen !== this.generation) return;

    const args = [
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      `127.0.0.1:${metricsPort}`,
      "--protocol",
      payload.socks ? "http2" : payload.protocol,
    ];
    if (this.bridge) {
      for (const addr of this.bridge.addrs) {
        args.push("--edge", addr);
      }
    } else if (payload.edgeIpVersion !== "auto") {
      args.push("--edge-ip-version", payload.edgeIpVersion);
    }
    args.push("run");

    const child = spawn(resolved.path, args, {
      cwd: this.dir,
      env: {
        LANG: "C.UTF-8",
        TUNNEL_TOKEN: payload.token,
      },
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });

    this.child = child;
    this.status = retryDelayMs > this.baseRetryMs ? "retrying" : "connecting";

    let wasConnected = false;
    let sawInvalid = false;
    let currentRetryDelay = retryDelayMs;
    const startedAt = Date.now();

    const inspectLine = (raw: string) => {
      if (gen !== this.generation || this.child !== child) return;
      const line = raw.length > 512 ? raw.slice(0, 512) : raw;
      if (invalidTokenPattern.test(line)) {
        sawInvalid = true;
      } else if (connectedPattern.test(line)) {
        wasConnected = true;
        currentRetryDelay = this.baseRetryMs;
        this.status = "connected";
      } else if (retryingPattern.test(line)) {
        this.status = "retrying";
      }
    };

    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.on("error", () => {});
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      lines.on("line", inspectLine);
      lines.on("error", () => {});
    }

    const pollReady = () => {
      if (gen !== this.generation || this.child !== child) return;
      const req = http.get(
        {
          host: "127.0.0.1",
          port: metricsPort,
          path: "/ready",
          timeout: 1500,
        },
        (res) => {
          res.resume();
          if (gen !== this.generation || this.child !== child) return;
          if (res.statusCode === 200) {
            wasConnected = true;
            currentRetryDelay = this.baseRetryMs;
            this.status = "connected";
          } else if (
            wasConnected ||
            Date.now() - startedAt >= this.connectGraceMs
          ) {
            this.status = "retrying";
          }
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => {
        if (gen === this.generation && this.child === child && wasConnected) {
          this.status = "retrying";
        }
      });
    };
    this.pollTimer = setInterval(pollReady, this.pollIntervalMs);

    let handled = false;
    const onDone = (err?: Error, code?: number | null) => {
      if (handled) return;
      handled = true;
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
      }
      if (gen !== this.generation) return;
      if (this.child === child) this.child = undefined;

      if (err) {
        this.status =
          (err as NodeJS.ErrnoException).code === "ENOENT"
            ? "missing"
            : "failed";
        void this.closeBridge();
        return;
      }
      if (sawInvalid || code === 2) {
        this.status = "invalid";
        void this.closeBridge();
        return;
      }
      this.status = "retrying";
      const nextDelay = Math.min(currentRetryDelay * 2, this.maxRetryMs);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        if (gen === this.generation) {
          void this.launch(gen, payload, nextDelay);
        }
      }, currentRetryDelay);
    };

    child.once("error", (err) => onDone(err));
    child.once("close", (code) => onDone(undefined, code));
  }
}
