import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import type { Store } from "./db";
import { sha, type Runtime } from "./base";
const subscribe = z.strictObject({
  op: z.literal("subscribe"),
  habitat: z.string().max(128).optional(),
  access_token: z.string().max(256).optional(),
});
export async function realtime(server: Server, db: Store, env: Runtime) {
  const wss = new WebSocketServer({
    server,
    path: "/api/v1/realtime",
    maxPayload: 2048,
  });
  const clients = new Map<
    WebSocket,
    { habitat?: string; user?: string; hash?: string; until?: number }
  >();
  let cursor = Number(
      (
        await db.tx((sql) =>
          sql("select coalesce(max(seq),0) as seq from event_outbox"),
        )
      )[0].seq,
    ),
    busy = false;
  wss.on("connection", (ws) => {
    const timeout = setTimeout(() => ws.close(1008, "Subscribe first"), 5000);
    let subscribed = false;
    ws.on("message", async (raw) => {
      if (subscribed) {
        ws.close(1008);
        return;
      }
      subscribed = true;
      try {
        const input = subscribe.parse(JSON.parse(raw.toString()));
        const who = await db.tx(async (sql) => {
          if (
            input.habitat &&
            !(
              await sql("select id from pets where habitat=$1", [input.habitat])
            ).length
          )
            throw Error("Unknown habitat");
          if (input.access_token) {
            const hash = sha(input.access_token),
              s = (
                await sql(
                  "select user_id,access_until from sessions s where access_hash=$1 and access_until>$2 and not exists(select 1 from customer_bans b where b.user_id=s.user_id)",
                  [hash, env.now()],
                )
              )[0];
            if (!s) throw Error("Expired session");
            return {
              habitat: input.habitat,
              user: s.user_id,
              until: Number(s.access_until),
              hash,
            };
          }
          if (!input.habitat) throw Error("Missing channel");
          return { habitat: input.habitat };
        });
        clearTimeout(timeout);
        clients.set(ws, who);
        ws.send(JSON.stringify({ type: "subscribed" }));
      } catch {
        ws.close(1008, "Subscription rejected");
      }
    });
    ws.on("close", () => {
      clearTimeout(timeout);
      clients.delete(ws);
    });
    ws.on("error", () => clients.delete(ws));
  });
  const timer = setInterval(async () => {
    if (busy || !clients.size) return;
    busy = true;
    try {
      const { events, valid } = await db.tx(async (sql) => ({
        events: await sql(
          "select seq,channel,kind,detail from event_outbox where seq>$1 order by seq limit 250",
          [cursor],
        ),
        valid: await sql(
          "select access_hash from sessions s where access_until>$1 and access_hash=any($2::text[]) and not exists(select 1 from customer_bans b where b.user_id=s.user_id)",
          [
            env.now(),
            [...clients.values()].flatMap((s) => (s.hash ? [s.hash] : [])),
          ],
        ),
      }));
      const hashes = new Set(valid.map((x) => x.access_hash));
      for (const [ws, s] of clients) {
        if (s.hash && !hashes.has(s.hash)) {
          ws.close(1008, "Session expired");
          continue;
        }
        for (const e of events) {
          if (
            e.channel === "user:" + s.user ||
            e.channel === "habitat:" + s.habitat
          ) {
            if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 64000) {
              ws.close(1013);
              break;
            }
            ws.send(
              JSON.stringify({
                type: e.kind,
                channel: e.channel,
                data: e.detail,
                sequence: String(e.seq),
              }),
            );
          }
        }
      }
      if (events.length) cursor = Number(events.at(-1)!.seq);
    } catch (e) {
      console.error(
        "Realtime read failed",
        e instanceof Error ? e.message : "unknown",
      );
    } finally {
      busy = false;
    }
  }, 250);
  timer.unref();
  return () => {
    clearInterval(timer);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  };
}
