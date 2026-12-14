import net from "node:net";

export type Socks5ProxyConfig = {
  host: string;
  port: number;
  username?: string;
  password?: string;
};

export type EdgeTarget = { host: string; port: number };

export const DEFAULT_CLOUDFLARED_EDGES: readonly EdgeTarget[] = [
  { host: "region1.v2.argotunnel.com", port: 7844 },
  { host: "region2.v2.argotunnel.com", port: 7844 },
];

type Waiter = {
  needed: number;
  resolve: (buf: Buffer) => void;
  reject: (err: Error) => void;
};

class SocketReader {
  private chunks: Buffer[] = [];
  private totalLen = 0;
  private ended = false;
  private failure?: Error;
  private waiter?: Waiter;
  private readonly onData = (chunk: Buffer) => {
    this.chunks.push(chunk);
    this.totalLen += chunk.length;
    this.flush();
  };
  private readonly onError = (err: Error) => {
    this.fail(err);
  };
  private readonly onClose = () => {
    this.fail(new Error("SOCKS5 socket closed"));
  };

  constructor(private readonly socket: net.Socket) {
    socket.on("data", this.onData);
    socket.once("error", this.onError);
    socket.once("close", this.onClose);
  }

  private consume(n: number): Buffer {
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n && this.chunks.length > 0) {
      const head = this.chunks[0];
      const need = n - offset;
      if (head.length <= need) {
        head.copy(out, offset);
        offset += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, offset, 0, need);
        this.chunks[0] = head.subarray(need);
        offset += need;
      }
    }
    this.totalLen -= n;
    return out;
  }

  private flush() {
    if (!this.waiter || this.totalLen < this.waiter.needed) return;
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter.resolve(this.consume(waiter.needed));
  }

  fail(err: Error) {
    if (this.ended) return;
    this.ended = true;
    this.failure ??= err;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter.reject(this.failure);
    }
  }

  readExact(n: number): Promise<Buffer> {
    if (n === 0) return Promise.resolve(Buffer.alloc(0));
    if (this.totalLen >= n) return Promise.resolve(this.consume(n));
    if (this.ended) {
      return Promise.reject(this.failure ?? new Error("SOCKS5 socket closed"));
    }
    if (this.waiter) {
      return Promise.reject(new Error("Concurrent SOCKS5 read not supported"));
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.waiter = { needed: n, resolve, reject };
    });
  }

  detach(): Buffer {
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onError);
    this.socket.off("close", this.onClose);
    const leftover =
      this.totalLen > 0
        ? Buffer.concat(this.chunks, this.totalLen)
        : Buffer.alloc(0);
    this.chunks = [];
    this.totalLen = 0;
    return leftover;
  }
}

function writeAll(socket: net.Socket, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(data, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function validatePort(port: number, label: string) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label} port`);
  }
}

/** Dial a TCP target through an upstream SOCKS5 proxy using ATYP=0x03 domain routing. */
export async function dialSocks5(
  proxy: Socks5ProxyConfig,
  target: EdgeTarget,
  timeoutMs = 10_000,
): Promise<{ socket: net.Socket; leftover: Buffer }> {
  if (!proxy.host) throw new Error("Missing SOCKS5 host");
  validatePort(proxy.port, "SOCKS5");
  if (!target.host) throw new Error("Missing target host");
  validatePort(target.port, "target");

  const hostBuf = Buffer.from(target.host, "ascii");
  if (hostBuf.length === 0 || hostBuf.length > 255) {
    throw new Error("Invalid target host length");
  }

  let userBuf: Buffer | undefined;
  let passBuf: Buffer | undefined;
  if (proxy.username) {
    userBuf = Buffer.from(proxy.username, "utf8");
    passBuf = Buffer.from(proxy.password ?? "", "utf8");
    if (userBuf.length < 1 || userBuf.length > 255 || passBuf.length > 255) {
      throw new Error("SOCKS5 credentials exceed 255 bytes");
    }
  }

  const socket = net.createConnection({ host: proxy.host, port: proxy.port });
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30_000);

  const reader = new SocketReader(socket);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  const timerPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error("SOCKS5 handshake timeout");
      reader.fail(err);
      socket.destroy(err);
      reject(err);
    }, timeoutMs);
  });

  const connectPromise = new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("SOCKS5 connection closed before connect"));
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });

  const negotiate = async () => {
    await connectPromise;

    // RFC 1928 greeting: offer no-auth, plus username/password when configured.
    const greeting = userBuf
      ? Buffer.from([0x05, 0x02, 0x00, 0x02])
      : Buffer.from([0x05, 0x01, 0x00]);
    await writeAll(socket, greeting);

    const methodReply = await reader.readExact(2);
    if (methodReply[0] !== 0x05) {
      throw new Error("Invalid SOCKS5 version");
    }
    const method = methodReply[1];
    if (method === 0x02) {
      if (!userBuf || !passBuf) {
        throw new Error("SOCKS5 proxy requires authentication");
      }
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      await writeAll(socket, authReq);
      const authReply = await reader.readExact(2);
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
        throw new Error("SOCKS5 authentication failed");
      }
    } else if (method !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method: ${method}`);
    }

    // RFC 1928 CONNECT using ATYP=0x03 so DNS resolution happens at the proxy.
    const req = Buffer.allocUnsafe(7 + hostBuf.length);
    req[0] = 0x05;
    req[1] = 0x01;
    req[2] = 0x00;
    req[3] = 0x03;
    req[4] = hostBuf.length;
    hostBuf.copy(req, 5);
    req.writeUInt16BE(target.port, 5 + hostBuf.length);
    await writeAll(socket, req);

    const head = await reader.readExact(4);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT rejected (status ${head[1]})`);
    }
    const atyp = head[3];
    if (atyp === 0x01) {
      await reader.readExact(6);
    } else if (atyp === 0x04) {
      await reader.readExact(18);
    } else if (atyp === 0x03) {
      const [addrLen] = await reader.readExact(1);
      await reader.readExact(addrLen + 2);
    } else {
      throw new Error(`Invalid SOCKS5 reply ATYP: ${atyp}`);
    }

    const leftover = reader.detach();
    settled = true;
    return { socket, leftover };
  };

  try {
    return await Promise.race([negotiate(), timerPromise]);
  } catch (err) {
    reader.detach();
    if (!settled) socket.destroy();
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Local loopback TCP listeners that forward each edge slot over SOCKS5. */
export class Socks5EdgeBridge {
  private readonly sockets = new Set<net.Socket>();
  private closed = false;

  private constructor(
    private readonly servers: net.Server[],
    readonly addrs: string[],
  ) {}

  static async start(
    proxy: Socks5ProxyConfig,
    targets: readonly EdgeTarget[] = DEFAULT_CLOUDFLARED_EDGES,
    handshakeTimeoutMs = 10_000,
  ): Promise<Socks5EdgeBridge> {
    if (!targets.length) throw new Error("Missing edge targets");
    const servers: net.Server[] = [];
    const addrs: string[] = [];
    let bridge!: Socks5EdgeBridge;

    const closeServers = async () => {
      await Promise.all(
        servers.map(
          (srv) =>
            new Promise<void>((resolve) => {
              srv.close(() => resolve());
            }),
        ),
      );
    };

    try {
      for (const target of targets) {
        const server = net.createServer((client) => {
          bridge?.handleClient(client, proxy, target, handshakeTimeoutMs);
        });
        server.maxConnections = 32;
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          server.close();
          throw new Error("Failed to resolve bridge listener address");
        }
        servers.push(server);
        addrs.push(`127.0.0.1:${addr.port}`);
      }
      bridge = new Socks5EdgeBridge(servers, addrs);
      return bridge;
    } catch (err) {
      await closeServers();
      throw err;
    }
  }

  private track(socket: net.Socket) {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
  }

  private handleClient(
    client: net.Socket,
    proxy: Socks5ProxyConfig,
    target: EdgeTarget,
    handshakeTimeoutMs: number,
  ) {
    if (this.closed) {
      client.destroy();
      return;
    }
    client.pause();
    client.setNoDelay(true);
    this.track(client);

    let clientDone = false;
    let upstream: net.Socket | undefined;
    const onClientError = () => {
      clientDone = true;
      upstream?.destroy();
      if (!client.destroyed) client.destroy();
    };
    const onClientClose = () => {
      clientDone = true;
      upstream?.destroy();
    };
    client.on("error", onClientError);
    client.once("close", onClientClose);

    void dialSocks5(proxy, target, handshakeTimeoutMs)
      .then(({ socket, leftover }) => {
        if (this.closed || clientDone || client.destroyed) {
          socket.destroy();
          return;
        }
        upstream = socket;
        this.track(socket);
        socket.on("error", () => {
          if (!client.destroyed) client.destroy();
        });
        socket.once("close", () => {
          if (!client.destroyed) client.destroy();
        });
        if (leftover.length > 0 && !client.destroyed) {
          client.write(leftover);
        }
        client.pipe(socket);
        socket.pipe(client);
        client.resume();
      })
      .catch(() => {
        if (!client.destroyed) client.destroy();
      });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const socket of Array.from(this.sockets)) {
      socket.destroy();
    }
    this.sockets.clear();
    await Promise.all(
      this.servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            if (!server.listening) {
              resolve();
              return;
            }
            server.close(() => resolve());
          }),
      ),
    );
  }
}
