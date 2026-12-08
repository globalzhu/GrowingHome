import type { Express, RequestHandler } from "express";
import { resolve } from "node:path";
import type { Op } from "../../packages/contracts/registry";
import {
  type Context,
  type Runtime,
  deny,
  equal,
  ok,
  one,
  sha,
  sign,
} from "./base";
import type { Store } from "./db";
import { textFlags } from "./room-chat";

const proof = (c: Context, id: string, expires: number) =>
  expires +
  "." +
  sign(c.env.secret, ["highlight", c.staff!.token, id, expires].join("|"));

export async function highlights(op: Op, c: Context) {
  const {
    sql,
    env,
    now,
    body: b,
    params: { id },
  } = c;
  if (op === "highlights") {
    const { cursor, pet } = c.query;
    if (
      cursor != null &&
      (typeof cursor !== "string" || !/^\d{1,15}\|[0-9a-f-]{36}$/.test(cursor))
    )
      deny(422, "INVALID_CURSOR");
    if (
      pet != null &&
      (typeof pet !== "string" || !/^[a-z0-9-]{1,80}$/.test(pet))
    )
      deny(422, "INVALID_FILTER");
    const [ts, key] = String(cursor ?? "").split("|");
    const rows = await sql(
      `select id,pet,name,title,kind,published_ms::float8 as published_ms
      from available_highlights where state='published' and ($1::text is null or pet=$1)
      and ($2::bigint is null or (published_ms,id)<($2::bigint,$3::text))
      order by published_ms desc,id desc limit 13`,
      [pet ?? null, ts || null, key ?? null],
    );
    return {
      items: rows.slice(0, 12).map((row) => {
        const root = env.mediaBase + "/highlights/" + row.id + "/";
        return {
          ...row,
          poster: root + "poster.png",
          video_url: root + "main.mp4",
          low_url: root + "low.mp4",
          duration_ms: row.kind === "receipt" ? 24000 : 12000,
        };
      }),
      next_cursor:
        rows.length > 12 ? rows[11].published_ms + "|" + rows[11].id : null,
    };
  }
  if (op === "highlightDesk")
    return {
      items:
        await sql(`select id,name,pet,kind,state,score,title,captured_ms::float8 as captured_ms,published_ms::float8 as published_ms
    from available_highlights where state in ('pending','published','failed')
    order by case state when 'pending' then 0 when 'failed' then 1 else 2 end,captured_ms desc,id`),
    };
  if (op === "previewHighlight") {
    await one(
      sql,
      "select id from available_highlights where id=$1 and state='pending'",
      [id],
    );
    return {
      preview_key: proof(c, id, now + 600000),
      video_url: "/admin/v1/highlight-media/" + id + "/main.mp4",
    };
  }
  if (op === "reviewHighlight") {
    const h = await one(
      sql,
      "select state from available_highlights where id=$1",
      [id],
    );
    const from =
      b.decision === "withdrawn"
        ? "published"
        : b.decision === "retry"
          ? "failed"
          : "pending";
    if (h.state !== from) deny(409, "HIGHLIGHT_STATE_CHANGED");
    if (b.decision === "published") {
      const expires = Number(b.preview_key.split(".")[0]);
      if (
        !Number.isSafeInteger(expires) ||
        expires <= now ||
        !equal(b.preview_key, proof(c, id, expires))
      )
        deny(409, "PREVIEW_REQUIRED");
      if (textFlags(b.title).length) deny(422, "REVIEW_OFFICIAL_TEXT");
      await sql(
        "update highlight_clips set state='published',title=$2,published_ms=$3 where id=$1",
        [id, b.title, now],
      );
    } else if (b.decision === "retry") {
      await sql(
        "update highlight_clips set state='queued',attempts=0,retry_ms=0 where id=$1",
        [id],
      );
    } else
      await sql("update highlight_clips set state=$2 where id=$1", [
        id,
        b.decision,
      ]);
    return ok;
  }
}

// Files stay outside the generic signed media namespace. A stale feed URL, even
// with a Range header, must never bypass a withdrawn post or a closed account.
export function mountHighlights(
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
        const { id, file } = req.params;
        if (
          typeof id !== "string" ||
          !/^[a-f0-9-]{36}$/.test(id) ||
          typeof file !== "string" ||
          !["poster.png", "main.mp4", "low.mp4"].includes(file)
        ) {
          res.sendStatus(404);
          return;
        }
        const found = await db.tx(async (sql) => {
          if (preview) {
            const cookie = req.headers.cookie
              ?.split(";")
              .map((s) => s.trim())
              .find((s) => s.startsWith("gh_staff="))
              ?.slice(9);
            if (
              !cookie ||
              !(
                await sql(
                  "select 1 from staff_sessions where token=$1 and expires>$2 and actor in ('operations','admin')",
                  [sha(cookie), env.now()],
                )
              ).length
            )
              return false;
          }
          return (
            (
              await sql(
                "select 1 from available_highlights where id=$1 and state=$2",
                [id, preview ? "pending" : "published"],
              )
            ).length > 0
          );
        });
        if (!found) {
          res.sendStatus(404);
          return;
        }
        res.sendFile(
          file,
          { root: resolve(mediaDir, "highlights", id), dotfiles: "deny" },
          (err) => {
            if (err && !res.headersSent)
              res.sendStatus((err as any).statusCode ?? 404);
          },
        );
      } catch (err) {
        next(err);
      }
    };
  app.get("/media/highlights/:id/:file", serve(false));
  app.get("/admin/v1/highlight-media/:id/:file", serve(true));
}
