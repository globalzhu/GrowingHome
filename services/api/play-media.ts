import express from "express";
import { resolve } from "node:path";
import { equal, sign, type Runtime, type Context } from "./base";
import { playPet, playVeto } from "./play";
import type { Store } from "./db";
type Grant = { seat: string; session: string; exp: number };
export function videoGrant(c: Context, seat: string, deadline: number) {
  if (!c.env.rtc) return null;
  const grant: Grant = { seat, session: c.user!.session_id, exp: deadline };
  const payload = Buffer.from(JSON.stringify(grant)).toString("base64url");
  return payload + "." + sign(c.env.secret, "seat-camera:" + payload);
}
function parse(env: Runtime, header: string): Grant | undefined {
  if (!header.startsWith("Bearer ") || header.length > 2048) return;
  const [payload, sig, extra] = header.slice(7).split(".");
  if (
    !payload ||
    !sig ||
    extra ||
    !equal(sig, sign(env.secret, "seat-camera:" + payload))
  )
    return;
  try {
    const g = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (
      typeof g.seat === "string" &&
      typeof g.session === "string" &&
      Number.isSafeInteger(g.exp)
    )
      return g;
  } catch {}
}
async function allowed(db: Store, env: Runtime, g: Grant) {
  const now = env.now();
  if (now >= g.exp) return false;
  return db.tx(async (sql) => {
    const [p] = await sql(
      "select p.* from controls c join pets p on p.id=c.pet join sessions s on s.user_id=c.user_id join users u on u.id=s.user_id where c.id=$1 and c.state='active' and c.deadline_ms=$2 and s.id=$3 and s.access_until>$4 and u.deletion_ms is null",
      [g.seat, g.exp, g.session, now],
    );
    return !!p && !playVeto(await playPet(sql, p, !!env.fleet), now);
  });
}
export function mountPlayMedia(app: express.Express, db: Store, env: Runtime) {
  const cfg = env.rtc,
    peers = new Map<string, Grant>(),
    negotiating = new Set<string>();
  if (!cfg) return () => {};
  const upstream = (path: string, options: RequestInit) =>
    fetch(cfg.origin + path, {
      ...options,
      headers: { authorization: "Bearer " + cfg.key, ...options.headers },
      signal: AbortSignal.timeout(3000),
    });
  async function close(id: string) {
    peers.delete(id);
    try {
      await upstream("/rtc/" + id, { method: "DELETE" });
    } catch {
      /* The source also expires peers locally. */
    }
  }
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || !peers.size) return;
    busy = true;
    try {
      for (const [id, g] of peers)
        if (!(await allowed(db, env, g))) await close(id);
    } catch {
      for (const id of peers.keys()) await close(id);
    } finally {
      busy = false;
    }
  }, 250);
  timer.unref();
  app.get("/play/camera", (_req, res) =>
    res
      .set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy": "camera=(), microphone=()",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src blob: 'self'; frame-ancestors 'none'",
      })
      .sendFile(resolve("services/media/player.html")),
  );
  app.get("/play/player.js", (_req, res) =>
    res.sendFile(resolve("services/media/player.js")),
  );
  app.get("/play/player.css", (_req, res) =>
    res.sendFile(resolve("services/media/player.css")),
  );
  app.post(
    "/play/rtc",
    express.text({ type: "application/sdp", limit: "32kb" }),
    async (req, res) => {
      res.set("Cache-Control", "no-store");
      const g = parse(env, req.headers.authorization ?? "");
      if (!g || !(await allowed(db, env, g))) {
        res.sendStatus(403);
        return;
      }
      if (typeof req.body !== "string") {
        res.sendStatus(415);
        return;
      }
      if (negotiating.has(g.seat)) {
        res.sendStatus(409);
        return;
      }
      negotiating.add(g.seat);
      try {
        const r = await upstream("/rtc", {
          method: "POST",
          headers: {
            "content-type": "application/sdp",
            "x-seat-deadline": String(g.exp),
          },
          body: req.body,
        });
        const path = r.headers.get("location");
        if (r.status !== 201 || !path?.match(/^\/rtc\/[a-f0-9-]{36}$/)) {
          res.sendStatus(r.status === 422 ? 422 : 503);
          return;
        }
        const id = path.slice(5);
        if (!(await allowed(db, env, g))) {
          await close(id);
          res.sendStatus(403);
          return;
        }
        for (const [other, v] of peers)
          if (v.seat === g.seat) await close(other);
        peers.set(id, g);
        res
          .status(201)
          .location("/play/rtc/" + id)
          .type("application/sdp")
          .send(await r.text());
      } catch {
        res.sendStatus(503);
      } finally {
        negotiating.delete(g.seat);
      }
    },
  );
  app.delete("/play/rtc/:id", async (req, res) => {
    const g = parse(env, req.headers.authorization ?? ""),
      old = peers.get(req.params.id);
    if (old && g?.seat === old.seat && g.session === old.session)
      await close(req.params.id);
    res.sendStatus(204);
  });
  return () => {
    clearInterval(timer);
    for (const id of peers.keys()) void close(id);
  };
}
