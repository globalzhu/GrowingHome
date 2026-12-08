import type { Express, RequestHandler } from "express";
import { resolve } from "node:path";
import { stat } from "node:fs/promises";
import type { Op } from "../../packages/contracts/registry";
import {
  type Context,
  type Runtime,
  DAY,
  deny,
  nonce,
  ok,
  one,
  sha,
  uuid,
  notice,
} from "./base";
import type { SQL, Store } from "./db";
import { badge } from "./growth";

const windowMs = 3 * DAY;
const evidenceName = /^wish-[a-f0-9-]{36}-evidence\.mp4$/;

async function wishes(sql: SQL, now: number, tasksOnly: boolean) {
  const records = await sql(
    `select g.id,g.pet,p.name,g.name as product,g.state,g.funded,g.target,
      d.arrived_ms,d.opened_ms,v.state review_state,v.reviewed_ms
    from goods g join pets p on p.id=g.pet
    left join wish_deliveries d on d.good=g.id
    left join wish_video_reviews v on v.good=g.id and v.evidence=d.evidence
    where g.kind='wish' and g.state in ('funded','ordered','arrived','opened')
      and (not $1::boolean or (d.good is not null and
       ((g.state='arrived' and v.state is null) or v.state in ('rejected','withdrawn'))))
    order by d.arrived_ms nulls last,g.id`,
    [tasksOnly],
  );
  return records.map((r) => {
    const arrived = r.arrived_ms == null ? null : Number(r.arrived_ms);
    const due = arrived == null ? null : arrived + windowMs;
    const outstanding =
      (r.state === "arrived" && !r.review_state) ||
      ["rejected", "withdrawn"].includes(r.review_state);
    return {
      ...r,
      id: r.id,
      name: r.name,
      pet: r.pet,
      type: tasksOnly ? "unbox" : "wish",
      task_state: outstanding
        ? "open"
        : r.review_state === "approved"
          ? "done"
          : "idle",
      arrived_ms: arrived,
      created_ms: arrived,
      due_ms: due,
      overdue: outstanding && due != null && now > due,
      opened_ms: r.opened_ms == null ? null : Number(r.opened_ms),
      reviewed_ms: r.reviewed_ms == null ? null : Number(r.reviewed_ms),
    };
  });
}

export const wishTasks = (sql: SQL, now: number) => wishes(sql, now, true);

export async function advanceWish(c: Context) {
  const {
      sql,
      now,
      body: b,
      params: { id },
    } = c,
    actor = c.staff!.actor;
  const opening = b.state === "opened";
  if (actor !== "admin" && actor !== (opening ? "keeper" : "operations"))
    deny(403, "FORBIDDEN");
  const g = await one(
    sql,
    "select state from goods where id=$1 and kind='wish' for update",
    [id],
  );
  if (!opening) {
    if (
      (b.state === "ordered" && g.state !== "funded") ||
      (b.state === "arrived" && g.state !== "ordered")
    )
      deny(409, "WISH_STATE_CHANGED");
    await sql("update goods set state=$1 where id=$2", [b.state, id]);
    if (b.state === "arrived")
      await sql("insert into wish_deliveries(good,arrived_ms) values($1,$2)", [
        id,
        now,
      ]);
    return ok;
  }
  const [d] = await sql(
    `select d.arrived_ms,v.state from wish_deliveries d
    left join wish_video_reviews v on v.evidence=d.evidence where d.good=$1`,
    [id],
  );
  if (
    !d ||
    Number(d.arrived_ms) > now ||
    !["arrived", "opened"].includes(g.state) ||
    (d.state != null && !["rejected", "withdrawn"].includes(d.state))
  )
    deny(409, "WISH_STATE_CHANGED");
  if (!c.env.evidence) deny(503, "MEDIA_UNAVAILABLE");
  const key = "wish-" + uuid();
  let file: string;
  try {
    file = await c.env.evidence(key, b.video_base64);
  } catch {
    deny(422, "INVALID_VIDEO");
  }
  if (file !== key + "-evidence.mp4") deny(422, "INVALID_VIDEO");
  await sql(
    "insert into wish_video_reviews(evidence,good,submitted_ms,state) values($1,$2,$3,'pending')",
    [file, id, now],
  );
  await sql(
    "update wish_deliveries set opened_ms=$1,evidence=$2,actor=$3 where good=$4",
    [now, file, actor, id],
  );
  return ok;
}

export async function careWishes(op: Op, c: Context) {
  const {
    sql,
    now,
    params: { id },
    body: b,
  } = c;
  if (op === "wishDesk") return { items: await wishes(sql, now, false) };
  if (op === "previewWish" || op === "wishVideo") {
    const preview = op === "previewWish";
    const video = preview
      ? await one(
          sql,
          `select v.evidence from wish_deliveries d join wish_video_reviews v on v.evidence=d.evidence
           where d.good=$1 and v.state='pending'`,
          [id],
        )
      : await one(
          sql,
          `select v.evidence from retail r join wish_deliveries d on d.good=r.good
        join wish_video_reviews v on v.evidence=d.evidence join users u on u.id=r.owner_id
        where r.id=$1 and r.owner_id=$2 and r.state='served' and v.state='approved'
        and not u.guest and u.deletion_ms is null`,
          [id, c.user!.id],
        );
    const key = nonce(),
      expires = now + (preview ? 600000 : 300000);
    await sql("delete from wish_video_grants where expires_ms<=$1", [now]);
    await sql(
      `insert into wish_video_grants(token,evidence,staff_session,member_session,retail_id,expires_ms)
       values($1,$2,$3,$4,$5,$6)`,
      [
        sha(key),
        video.evidence,
        preview ? c.staff!.token : null,
        preview ? null : c.user!.session_id,
        preview ? null : id,
        expires,
      ],
    );
    const url =
      (preview ? "/admin/v1/wish-media" : c.env.mediaBase + "/unboxing") +
      "/" +
      key +
      "/main.mp4";
    return {
      video_url: url,
      expires_ms: expires,
      ...(preview ? { preview_key: key } : {}),
    };
  }
  if (op === "reviewWish") {
    const v = await one(
      sql,
      `select v.evidence,v.state from wish_deliveries d
      join wish_video_reviews v on v.evidence=d.evidence where d.good=$1 for update of v`,
      [id],
    );
    const withdraw = b.decision === "withdrawn";
    if (v.state !== (withdraw ? "approved" : "pending"))
      deny(409, "WISH_STATE_CHANGED");
    if (
      !withdraw &&
      !(
        await sql(
          `select 1 from wish_video_grants where token=$1 and evidence=$2
         and staff_session=$3 and expires_ms>$4 and viewed`,
          [sha(b.preview_key ?? ""), v.evidence, c.staff!.token, now],
        )
      ).length
    )
      deny(409, "PREVIEW_REQUIRED");
    await sql(
      "update wish_video_reviews set state=$1,reviewed_ms=$2,reviewer=$3 where evidence=$4",
      [b.decision, now, c.staff!.actor, v.evidence],
    );
    await sql("delete from wish_video_grants where evidence=$1", [v.evidence]);
    if (b.decision === "approved") {
      await sql("update goods set state='opened' where id=$1", [id]);
      const served = await sql(
        "update retail set state='served' where good=$1 and state='contributed' returning owner_id,id",
        [id],
      );
      for (const r of served) {
        await badge(sql, r.owner_id, "wish_fulfilled", now);
        await notice(sql, r.owner_id, "wish.opened", r.id, now);
      }
    }
    return ok;
  }
}

// Playback URLs are opaque, short lived and scoped to a single upload.
// Re-check every request, including range retries, against the current review.
export function mountWishMedia(
  app: Express,
  db: Store,
  env: Runtime,
  mediaDir: string,
) {
  const serve =
    (preview: boolean): RequestHandler =>
    async (req, res, next) => {
      res.set("Cache-Control", "private,no-store");
      try {
        const key = req.params.key;
        if (typeof key !== "string" || !/^[\w-]{43}$/.test(key)) {
          res.sendStatus(404);
          return;
        }
        const cookie = req.headers.cookie
          ?.split(";")
          .map((v) => v.trim())
          .find((v) => v.startsWith("gh_staff="))
          ?.slice(9);
        const file = await db.tx(async (sql) => {
          const now = env.now();
          const [video] = preview
            ? await sql(
                `select g.evidence from wish_video_grants g
              join staff_sessions s on s.token=g.staff_session
              join wish_video_reviews v on v.evidence=g.evidence
              join wish_deliveries d on d.evidence=v.evidence and d.good=v.good
              where g.token=$1 and g.expires_ms>$2 and s.expires>$2 and s.token=$3
                and s.actor in ('admin','operations') and v.state='pending'`,
                [sha(key), now, sha(cookie ?? "")],
              )
            : await sql(
                `select g.evidence from wish_video_grants g
              join sessions s on s.id=g.member_session join users u on u.id=s.user_id
              join retail r on r.id=g.retail_id and r.owner_id=u.id
              join wish_deliveries d on d.good=r.good and d.evidence=g.evidence
              join wish_video_reviews v on v.evidence=d.evidence and v.good=d.good
              where g.token=$1 and g.expires_ms>$2 and s.access_until>$2
                and not u.guest and u.deletion_ms is null and r.state='served' and v.state='approved'`,
                [sha(key), now],
              );
          if (!video || !evidenceName.test(video.evidence)) return null;
          if (preview && req.method === "GET") {
            const info = await stat(resolve(mediaDir, video.evidence)).catch(
              () => null,
            );
            if (!info?.isFile() || !info.size) return null;
            const range = req.range(info.size);
            if (range === -1 || range === -2) return null;
            await sql(
              "update wish_video_grants set viewed=true where token=$1",
              [sha(key)],
            );
          }
          return video.evidence as string;
        });
        if (!file) {
          res.sendStatus(404);
          return;
        }
        res.sendFile(
          file,
          { root: resolve(mediaDir), dotfiles: "deny", cacheControl: false },
          (err) => {
            if (err && !res.headersSent)
              res.sendStatus((err as any).statusCode ?? 404);
          },
        );
      } catch (err) {
        next(err);
      }
    };
  app.get("/admin/v1/wish-media/:key/main.mp4", serve(true));
  app.get("/media/unboxing/:key/main.mp4", serve(false));
}
