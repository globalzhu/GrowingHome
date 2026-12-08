// A loopback-only MQTT 3.1.1 transport. Provisioning and key rotation in a real
// facility are separate from this local mutual-authentication exercise.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { connectAsync } from "mqtt";
import type { Row, Store } from "../api/db";
import type { FleetSnapshot, FleetTransport } from "../api/fleet-data";
import { sampleFleet } from "../api/fleet-alerts";
import { uuid } from "../api/base";
import { fleetKey, packFleet, unpackFleet, verifyFleet } from "./fleet";

type Batch = {
  snapshot: FleetSnapshot;
  messages: Map<number, Row>;
  total?: number;
  finish: (rows: Row[]) => void;
};
type Session = { site: string; connection: string };

export async function mqttFleet(
  db: Store,
  port: number,
  dir: string,
  root: string,
) {
  const pem = (name: string) => readFile(join(dir, name));
  const sessions = new Map<string, Session>();
  const pending = new Map<string, Batch>();
  const client = await connectAsync({
    protocol: "mqtts",
    host: "127.0.0.1",
    port,
    clientId: "cloud",
    ca: await pem("ca.crt"),
    cert: await pem("cloud.crt"),
    key: await pem("cloud.key"),
    rejectUnauthorized: true,
    clean: true,
    protocolVersion: 4,
    reconnectPeriod: 0,
    connectTimeout: 5000,
  });
  let stopped = false;
  const failPending = () => {
    for (const b of pending.values()) b.finish([]);
  };
  client.on("close", failPending);
  client.on("error", failPending);
  async function offline(gateway: string, session: Session) {
    await db.tx(async (sql) => {
      if (stopped || sessions.get(gateway) !== session) return;
      const rows = await sql(
        "update gateways set online=false where id=$1 and site_id=$2 returning habitat_id",
        [gateway, session.site],
      );
      if (!rows.length) return;
      await sql("update devices set online=false where gateway_id=$1", [
        gateway,
      ]);
      await sql("update streams set online=false where habitat_id=$1", [
        rows[0].habitat_id,
      ]);
      await sampleFleet(sql, Date.now());
    });
  }
  client.on("message", (topic, bytes, packet) => {
    if (packet.retain || stopped || bytes.length > 48000) return;
    const [prefix, site, gateway, suffix] = topic.split("/"),
      session = sessions.get(gateway);
    if (prefix !== "gh" || !session || session.site !== site) return;
    const key = fleetKey(root, site, gateway);
    let wrap;
    try {
      wrap = unpackFleet(JSON.parse(bytes.toString("utf8")), key);
    } catch {
      return;
    }
    if (!wrap) return;
    if (wrap.will === true) {
      if (
        suffix === "status" &&
        topic === "gh/" + site + "/" + gateway + "/status" &&
        wrap.connection_id === session.connection &&
        wrap.site_id === site &&
        wrap.gateway_id === gateway
      ) {
        for (const b of pending.values())
          if (b.snapshot.config.gateway_id === gateway) b.finish([]);
        void offline(gateway, session).catch(() =>
          console.error("Failed to record gateway loss"),
        );
      }
      return;
    }
    const b = pending.get(wrap.request_id);
    if (
      !b ||
      b.snapshot.config.gateway_id !== gateway ||
      !Number.isInteger(wrap.total) ||
      !Number.isInteger(wrap.index) ||
      wrap.total < 1 ||
      wrap.total > 1024 ||
      wrap.index < 0 ||
      wrap.index >= wrap.total
    )
      return;
    if (b.total != null && b.total !== wrap.total) return;
    const msg = verifyFleet(wrap.message, key, b.snapshot, Date.now());
    if (!msg || msg.topic !== topic) return;
    b.total = wrap.total;
    b.messages.set(wrap.index, msg);
    if (b.messages.size === b.total)
      b.finish(Array.from({ length: b.total }, (_, i) => b.messages.get(i)!));
  });
  try {
    const grants = await client.subscribeAsync("gh/#", { qos: 1 });
    if (grants[0]?.qos !== 1) throw Error("Cloud subscription denied");
  } catch (e) {
    await client.endAsync(true);
    throw e;
  }
  const transport: FleetTransport = async (snapshot, command) => {
    const { config, plan, ...readings } = snapshot;
    if (
      stopped ||
      !client.connected ||
      sessions.get(config.gateway_id)?.site !== config.site_id
    )
      return [];
    const key = fleetKey(root, config.site_id, config.gateway_id),
      request_id = uuid();
    const data = packFleet(
      {
        request_id,
        config: packFleet(config, key),
        plan: packFleet(plan, key),
        ...readings,
        ...(command ? { command: packFleet(command, key) } : {}),
      },
      key,
    );
    return new Promise<Row[]>((resolve) => {
      const finish = (rows: Row[]) => {
        clearTimeout(timer);
        pending.delete(request_id);
        resolve(rows);
      };
      const timer = setTimeout(() => finish([]), 4500);
      pending.set(request_id, { snapshot, messages: new Map(), finish });
      void client
        .publishAsync(command?.topic ?? config.topic, JSON.stringify(data), {
          qos: 1,
          retain: false,
        })
        .catch(() => finish([]));
    });
  };
  return {
    transport,
    register(gateway: string, site: string, connection: string) {
      sessions.set(gateway, { site, connection });
    },
    async close() {
      stopped = true;
      failPending();
      await client.endAsync(true);
    },
  };
}
