import { shop, recordGrowth } from "./growth";
import { Context, day, deny, one, uuid } from "./base";
import type { Op } from "../../packages/contracts/registry";
export async function snapshots(op: Op, c: Context) {
  if (!["capture", "album", "snapshotImage", "removeSnapshot"].includes(op))
    return;
  const {
    sql,
    user: u,
    now,
    body: b,
    params: { id },
  } = c;
  if (op === "album") {
    const cursor = c.query.cursor;
    if (
      cursor != null &&
      (typeof cursor !== "string" || !/^\d{1,16}\|[a-f0-9-]{36}$/.test(cursor))
    )
      deny(422, "INVALID_CURSOR");
    const [ms, sid] = String(cursor ?? "").split("|");
    const rows = await sql(
      "select id,created_ms,pet,camera,frame,sticker,capture_ms::float8 as capture_ms from snapshots where user_id=$1 and ($2::bigint is null or (created_ms,id)<($2::bigint,$3::text)) order by created_ms desc,id desc limit 31",
      [u!.id, cursor == null ? null : ms, sid ?? ""],
    );
    const batch = rows.slice(0, 30),
      last = batch.at(-1);
    return {
      items: batch.map(({ created_ms, ...r }) => r),
      next_cursor:
        rows.length > 30 && last ? last.created_ms + "|" + last.id : null,
    };
  }
  if (op === "removeSnapshot") {
    await one(
      sql,
      "delete from snapshots where user_id=$1 and id=$2 returning id",
      [u!.id, id],
    );
    return { ok: true };
  }
  if (op === "snapshotImage")
    return one(
      sql,
      "select id,image as png_base64 from snapshots where id=$1 and user_id=$2",
      [id, u!.id],
    );
  const key = c.headers["idempotency-key"];
  if (!key || key.length > 180) deny(422, "IDEMPOTENCY_KEY_REQUIRED");
  const [old] = await sql(
    "select id,pet,camera,frame,sticker,request_ms,capture_ms from snapshots where user_id=$1 and idem=$2",
    [u!.id, key],
  );
  if (old) {
    if (
      old.pet !== id ||
      old.camera !== b.camera ||
      old.frame !== b.frame ||
      old.sticker !== b.sticker ||
      (old.request_ms == null ? null : Number(old.request_ms)) !==
        (b.at_ms ?? null)
    )
      deny(409, "IDEMPOTENCY_CONFLICT");
    return { id: old.id, capture_ms: Number(old.capture_ms) };
  }
  if (
    ["star", "flower"].includes(b.sticker) ||
    ["honey", "lavender"].includes(b.frame)
  ) {
    const owned = await shop(sql, u!.id);
    for (const option of owned)
      if (
        ((option.kind === "sticker" && option.value === b.sticker) ||
          (option.kind === "frame" && option.value === b.frame)) &&
        !option.owned
      )
        deny(403, "ITEM_NOT_OWNED");
  }
  const p = await one(sql, "select * from pets where id=$1", [id]);
  if (
    p.maintenance ||
    !(
      await sql(
        "select 1 from streams where habitat_id=$1 and enabled and source=$2",
        [p.habitat, b.camera],
      )
    ).length ||
    p.health !== "active" ||
    ["stream_down", "offline", "leak"].includes(p.fault)
  )
    deny(409, "STREAM_OFFLINE");
  const edge = Math.floor(now / 2000) * 2000,
    at = b.at_ms ?? edge - 125;
  if (at < edge - 30000 || at >= edge) deny(409, "FRAME_EXPIRED");
  if (!c.env.snapshot) deny(503, "MEDIA_UNAVAILABLE");
  let img: string;
  try {
    img = await c.env.snapshot(p.id, b.camera, b.frame, b.sticker, at);
  } catch {
    deny(503, "FRAME_UNAVAILABLE");
  }
  const sid = uuid();
  await sql(
    "insert into snapshots(id,user_id,pet,camera,frame,sticker,capture_ms,created_ms,idem,request_ms,image) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [
      sid,
      u!.id,
      id,
      b.camera,
      b.frame,
      b.sticker,
      at,
      now,
      key,
      b.at_ms ?? null,
      img,
    ],
  );
  await recordGrowth(sql, u!.id, id, "snapshot", now, sid);
  return { id: sid, capture_ms: at };
}
