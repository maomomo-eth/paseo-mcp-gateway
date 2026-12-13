import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GostRelay } from "../src/server/gost-relay";
import { Store } from "../src/server/config-store";
import { Gateway } from "../src/server/mcp-server";
import { MockAdapter } from "../src/server/paseo-bridge";
import { randomBytes } from "node:crypto";
import { serializeBackup } from "../src/client/backup";

test("Relay 独立持久化、密码保留、替换与换址保护", async (t) => {
  const dir = fs.mkdtempSync(path.resolve(".integration-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const password = randomBytes(24).toString("hex");
  const socks = randomBytes(24).toString("hex");
  const input = structuredClone(store.config);
  input.server.enabled = false;
  input.server.gostRelay = true;
  Object.assign(input.relay, {
    host: "relay.example.com",
    username: "test",
    transport: "tls",
    mux: 2,
  });
  Object.assign(input.relay.socks, {
    host: "127.0.0.1",
    enabled: true,
    username: "proxy",
  });
  store.save(store.validate(input), { relay: password, socks });
  const reopened = new Store(dir);
  const gateway = new Gateway(reopened, new MockAdapter());
  assert.equal(gateway.state().config.relay.hasPassword, true);
  assert.equal(gateway.state().config.relay.socks.hasPassword, true);
  assert.ok(!JSON.stringify(gateway.state()).includes(password));
  assert.ok(!JSON.stringify(gateway.state()).includes(socks));
  const backup = serializeBackup(gateway.state().config);
  for (const secret of [password, socks, "relaySecrets", "oauthSession"])
    assert.ok(!backup.includes(secret));
  const restored = store.validate(JSON.parse(backup));
  assert.equal(restored.relay.host, input.relay.host);
  assert.equal(restored.relay.hasPassword, false);
  assert.equal(restored.relay.socks.hasPassword, false);
  assert.equal(gateway.state().config.relay.hasPassword, true);
  await gateway.update(reopened.config, { relay: "", socks: "" });
  assert.ok(reopened.relayPayload().includes(password));
  assert.ok(reopened.relayPayload().includes(socks));
  const edit = structuredClone(reopened.config);
  edit.relay.host = "new.example.com";
  await assert.rejects(gateway.update(edit), /密码/);
  assert.equal(reopened.config.relay.host, "relay.example.com");
  const newPassword = randomBytes(24).toString("hex");
  await gateway.update(edit, { relay: newPassword });
  assert.ok(!reopened.relayPayload().includes(password));
  assert.ok(reopened.relayPayload().includes(newPassword));
  const hops = JSON.parse(reopened.relayPayload()).chains[0].hops;
  assert.equal(hops[1].nodes[0].dialer.tls.secure, true);
  assert.equal(hops[1].nodes[0].connector.metadata["mux.version"], 2);
  assert.equal(fs.statSync(path.join(dir, "config.json")).mode & 0o777, 0o600);
});

test(
  "Relay 只接受指定入口，关闭时终止握手",
  { skip: !fs.existsSync("dist/gateway-relay"), timeout: 8000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.resolve(".integration-"));
    const server = net
      .createServer((socket) => socket.resume())
      .listen(0, "127.0.0.1");
    const relay = new GostRelay(dir);
    t.after(async () => {
      await relay.stop();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const bin = path.join(dir, "gateway-relay");
    fs.copyFileSync("dist/gateway-relay", bin);
    fs.chmodSync(bin, 0o700);
    const config = JSON.parse(
      fs.readFileSync("deploy/gost-relay.example.json", "utf8"),
    );
    config.chains[0].hops[0].nodes[0].addr = "127.0.0.1:" + address.port;
    const file = path.join(dir, "gost.json");
    config.services[0].forwarder.nodes[0].addr = "127.0.0.1:6768";
    fs.writeFileSync(file, JSON.stringify(config), {
      encoding: "utf8",
      mode: 0o600,
    });
    await relay.sync(6769, JSON.stringify(config));
    for (let i = 0; i < 100 && relay.status === "connecting"; i++)
      await sleep(20);
    assert.equal(relay.status, "invalid");
    config.services[0].forwarder.nodes[0].addr = "127.0.0.1:6769";
    fs.writeFileSync(file, JSON.stringify(config), "utf8");
    const connected = once(server, "connection");
    await relay.sync(6769, JSON.stringify(config));
    const [socket] = await connected;
    const closed = once(socket, "close");
    await relay.stop();
    await closed;
    assert.equal(relay.status, "off");

    const original = new Store(dir);
    original.config.server.gostRemotePort = 16770;
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        server: { ...original.config.server, gostSource: "local-files-mcp" },
      }),
      "utf8",
    );
    fs.symlinkSync(file, path.join(dir, "local-files-mcp.json"));
    new Store(dir);
    fs.unlinkSync(file);
    const store = new Store(dir);
    const gateway = new Gateway(store, new MockAdapter());
    t.after(() => gateway.stop());
    const probe = net.createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const addr = probe.address();
    assert.ok(addr && typeof addr !== "string");
    probe.close();
    await once(probe, "close");
    const settings = store.config.server;
    settings.proxyPort = addr.port;
    assert.equal(settings.gostRemotePort, 16770);
    settings.gostRelay = true;
    const sharedConnection = once(server, "connection");
    await gateway.start();
    const [sharedSocket] = await sharedConnection;
    const end = once(sharedSocket, "close");
    assert.equal(gateway.state().running, false);
    assert.throws(() => gateway.pair());
    for (const pathname of ["/mcp", "/admin/config"]) {
      const res: Response = await fetch(
        "http://127.0.0.1:" + addr.port + pathname,
      );
      assert.equal(res.status, 503);
    }
    await gateway.stop();
    await end;
    assert.equal(gateway.relay.status, "off");
  },
);
