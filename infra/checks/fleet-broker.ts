import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Aedes, type Client } from "aedes";
import { connectAsync, type MqttClient } from "mqtt";

const host = "127.0.0.1";
const slug = /^[a-z][a-z0-9-]{1,47}$/;
const python = fileURLToPath(
  new URL("../../.tools/py312/bin/python", import.meta.url),
);
const generator = fileURLToPath(new URL("./fleet-certs.py", import.meta.url));
const issue = (dir: string, gateways: string[]) =>
  promisify(execFile)(python, [generator, dir, ...gateways], {
    timeout: 15000,
  });
function pair(dir: string, cn: string) {
  return {
    cert: readFileSync(join(dir, cn + ".crt")),
    key: readFileSync(join(dir, cn + ".key")),
  };
}

// The caller owns the temporary directory, including its TLS identities.
// Use an empty directory and remove it after all clients have disconnected.
export async function startBroker(
  dir: string,
  bindings: Record<string, string>,
) {
  const routes = new Map(Object.entries(bindings));
  for (const [gateway, site] of routes) {
    if (!slug.test(gateway) || !slug.test(site))
      throw Error("Invalid fleet binding");
  }
  await issue(dir, [...routes.keys()]);
  const certificates = {
    ...pair(dir, "server"),
    ca: readFileSync(join(dir, "ca.crt")),
  };
  const prefixes = new Map(
    [...routes].map(([gateway, site]) => [
      "edge-" + gateway,
      "gh/" + site + "/" + gateway,
    ]),
  );
  const authenticated = new WeakMap<Client, string>();

  function canPublish(cn: string, topic: string, qos: number, retain: boolean) {
    if (qos !== 1) return false;
    const parts = topic.split("/");
    const [root, site, gateway, device, action] = parts;
    if (root !== "gh" || !routes.has(gateway) || routes.get(gateway) !== site)
      return false;
    if (cn !== "cloud" && cn !== "edge-" + gateway) return false;
    if (parts.length === 4)
      return device === (cn === "cloud" ? "config" : "status");
    if (parts.length !== 5 || retain || !slug.test(device)) return false;
    return cn === "cloud"
      ? action === "cmd"
      : ["event", "telemetry", "ack"].includes(action);
  }
  const broker = await Aedes.createBroker({
    connectTimeout: 5000,
    preConnect(_client, packet, done) {
      // An MQTT will is set before normal PUBLISH authorisation. Validate
      // its destination at CONNECT as well as at any later disconnect.
      const will = packet.will;
      const base = prefixes.get(packet.clientId);
      if (
        will &&
        (!base ||
          will.topic !== base + "/status" ||
          will.qos !== 1 ||
          !will.retain)
      ) {
        done(Error("Invalid fleet will"), false);
        return;
      }
      done(null, true);
    },
    authenticate(client, _username, _password, done) {
      const socket = client.conn;
      const cn =
        socket instanceof TLSSocket && socket.authorized
          ? socket.getPeerCertificate().subject?.CN
          : undefined;
      const allowed =
        typeof cn === "string" &&
        client.id === cn &&
        (cn === "cloud" || prefixes.has(cn));
      if (allowed) authenticated.set(client, cn);
      done(null, allowed);
    },
    authorizeSubscribe(client, sub, done) {
      const cn = authenticated.get(client);
      const base = cn && prefixes.get(cn);
      const granted =
        cn === "cloud"
          ? sub.topic === "gh/#"
          : !!base &&
            (sub.topic === base + "/config" || sub.topic === base + "/+/cmd");
      done(null, granted && sub.qos === 1 ? sub : null);
    },
    authorizePublish(client, packet, done) {
      const cn = client && authenticated.get(client);
      done(
        cn && canPublish(cn, packet.topic, packet.qos, packet.retain)
          ? null
          : Error("Fleet publication denied"),
      );
    },
  });
  const sockets = new Set<Socket>();
  const server = createServer(
    {
      ...certificates,
      minVersion: "TLSv1.2",
      requestCert: true,
      rejectUnauthorized: true,
      handshakeTimeout: 5000,
    },
    (socket) => {
      broker.handle(socket);
    },
  );
  // Include half-open TLS connections in teardown, not only MQTT sessions.
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  let closing: Promise<void> | undefined;
  function close() {
    return (closing ??= (async () => {
      const stopped = new Promise<void>((done) => server.close(() => done()));
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => broker.close(done));
      await stopped;
    })());
  }
  try {
    server.listen(0, host);
    await once(server, "listening");
    const endpoint = server.address();
    assert.ok(
      endpoint && typeof endpoint === "object" && endpoint.address === host,
    );
    return { port: endpoint.port, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function testBroker() {
  const dir = await mkdtemp(join(tmpdir(), "gh-broker-"));
  const clients = new Set<MqttClient>();
  let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
  try {
    broker = await startBroker(dir, { "gw-one": "north", "gw-two": "south" });
    const url = "mqtts://" + host + ":" + broker.port;
    const ca = readFileSync(join(dir, "ca.crt"));
    const foreign = join(dir, "foreign");
    await issue(foreign, ["gw-one"]);
    async function login(
      cn: string,
      clientId = cn,
      folder = dir,
      trust = ca,
      willTopic?: string,
    ) {
      const client = await connectAsync(
        url,
        {
          clientId,
          ca: trust,
          ...(willTopic
            ? {
                will: {
                  topic: willTopic,
                  payload: Buffer.from("offline"),
                  qos: 1 as const,
                  retain: true,
                },
              }
            : {}),
          ...(cn ? pair(folder, cn) : {}),
          protocolVersion: 4,
          reconnectPeriod: 0,
          connectTimeout: 3500,
          rejectUnauthorized: true,
        },
        false,
      );
      clients.add(client);
      assert.ok(client.connected);
      return client;
    }
    const tlsRejected = (e: unknown) =>
      e instanceof Error &&
      /certificate|tls|socket|connect to server|issuer|alert|self.signed|ECONNRESET/i.test(
        e.message,
      );
    await assert.rejects(login("", "edge-gw-one"), tlsRejected);
    await assert.rejects(
      login("edge-gw-one", "edge-gw-one", foreign),
      tlsRejected,
    );
    await assert.rejects(
      login("cloud", "cloud", dir, readFileSync(join(foreign, "ca.crt"))),
      tlsRejected,
    );
    await assert.rejects(login("edge-gw-one", "cloud"), { code: 5 });
    await assert.rejects(login("cloud", "edge-gw-one"), { code: 5 });
    const cloud = await login("cloud");
    const edge = await login("edge-gw-one");
    const own = "gh/north/gw-one",
      other = "gh/south/gw-two";
    const received: string[] = [];
    cloud.on("message", (topic) => received.push(topic));
    const q = { qos: 1 as const };
    assert.equal((await cloud.subscribeAsync("gh/#", q))[0].qos, 1);
    for (const filter of [own + "/config", own + "/+/cmd"])
      assert.equal((await edge.subscribeAsync(filter, q))[0].qos, 1);
    const refused = (e: unknown) => {
      const ack = (e as { packet?: { cmd: string; granted: number[] } })
        ?.packet;
      return (
        ack?.cmd === "suback" &&
        ack.granted.length === 1 &&
        ack.granted[0] === 128
      );
    };
    for (const filter of [
      "gh/#",
      own + "/#",
      own + "/+/telemetry",
      other + "/config",
      other + "/+/cmd",
      "$SYS/#",
    ])
      await assert.rejects(edge.subscribeAsync(filter, q), refused);
    await assert.rejects(cloud.subscribeAsync("#", q), refused);
    await assert.rejects(
      edge.subscribeAsync(own + "/+/cmd", { qos: 2 }),
      refused,
    );
    await assert.rejects(
      login("edge-gw-two", "edge-gw-two", dir, ca, own + "/status"),
      /connect|closed|reset/i,
    );
    const standby = await login(
      "edge-gw-two",
      "edge-gw-two",
      dir,
      ca,
      other + "/status",
    );
    const offline = new Promise<void>((done, reject) => {
      const timeout = setTimeout(
        () => reject(Error("Missing offline will")),
        3000,
      );
      const listener = (topic: string, payload: Buffer) => {
        if (topic !== other + "/status") return;
        clearTimeout(timeout);
        cloud.off("message", listener);
        if (payload.toString() !== "offline")
          reject(Error("Invalid will payload"));
        else done();
      };
      cloud.on("message", listener);
    });
    standby.stream.destroy();
    await offline;

    const exchange = async (
      sender: MqttClient,
      receiver: MqttClient,
      topic: string,
      retain = false,
    ) => {
      const delivered = new Promise<void>((done, reject) => {
        const timeout = setTimeout(
          () => reject(Error("No delivery for " + topic)),
          3000,
        );
        const listener = (name: string, payload: Buffer) => {
          if (name !== topic) return;
          clearTimeout(timeout);
          receiver.off("message", listener);
          if (payload.toString() !== topic)
            reject(Error("MQTT payload mismatch"));
          else done();
        };
        receiver.on("message", listener);
      });
      await Promise.all([
        delivered,
        sender.publishAsync(topic, topic, { ...q, retain }),
      ]);
    };
    await exchange(cloud, edge, own + "/config", true);
    await exchange(cloud, edge, own + "/reader/cmd");
    await exchange(edge, cloud, own + "/status", true);
    for (const action of ["telemetry", "event", "ack"])
      await exchange(edge, cloud, own + "/reader/" + action);

    // MQTT 3.1.1 has no negative PUBACK. An unauthorized publish must result
    // in disconnect before PUBACK and no matching delivery to subscribers.
    async function denied(client: MqttClient, topic: string, retain = false) {
      const seen = received.filter((t) => t === topic).length;
      let ack = false;
      client.on("packetreceive", (p) => {
        if (p.cmd === "puback") ack = true;
      });
      const closed = new Promise<void>((done, reject) => {
        const timeout = setTimeout(
          () =>
            reject(Error("Denied publication did not disconnect: " + topic)),
          3000,
        );
        client.once("close", () => {
          clearTimeout(timeout);
          done();
        });
      });
      client.publish(topic, "unauthorized", { ...q, retain });
      await closed;
      assert.equal(ack, false);
      assert.equal(received.filter((t) => t === topic).length, seen);
    }
    await denied(edge, other + "/reader/telemetry");
    await denied(await login("edge-gw-one"), own + "/reader/cmd");
    await denied(await login("edge-gw-one"), "gh/south/gw-one/status");
    await denied(cloud, own + "/reader/ack");
    await denied(await login("cloud"), "gh/north/gw-two/config");
    await denied(await login("cloud"), own + "/reader/cmd", true);
    console.log(
      "Loopback MQTT mTLS passed: mutual trust, CN binding, QoS 1 delivery and per-gateway publish/subscribe ACL.",
    );
  } finally {
    for (const client of clients) client.end(true);
    await broker?.close();
    await rm(dir, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await testBroker();
