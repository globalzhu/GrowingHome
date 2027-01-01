import { existsSync } from "node:fs";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import {
  deny,
  equal,
  sign,
  uuid,
  type Context,
  type Runtime,
} from "./base";
import type { SQL, Store } from "./db";
import { analyzeDiary } from "./diary-frames";
import { diaryDay, illustratedDiary, saveDiary, type DiaryReel } from "./diary-reels";
import {
  LiveEncoder, balancedWindow, masterPlaylist, readyWindow, sourceSize, validTransportStream, windowStart,
  type Media, type Source,
} from "./live-renditions";

// Room audio stays in the live window. Preserve timestamps within each shot.
async function silentDiarySegment(bytes: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ffmpeg =
      process.env.FFMPEG ||
      (existsSync("infra/ecs/bin/ffmpeg") ? "infra/ecs/bin/ffmpeg" : "ffmpeg");
    const proc = childProcess.spawn(
      ffmpeg,
      [
        "-nostdin",
        "-v",
        "error",
        "-protocol_whitelist",
        "pipe",
        "-f",
        "mpegts",
        "-copyts",
        "-i",
        "pipe:0",
        "-map",
        "0:v:0",
        "-c:v",
        "copy",
        "-an",
        "-mpegts_copyts",
        "1",
        "-muxdelay",
        "0",
        "-f",
        "mpegts",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    const timeout = setTimeout(() => proc.kill("SIGKILL"), 4000);
    proc.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 3 * 1024 * 1024) chunks.push(chunk);
      else proc.kill("SIGKILL");
    });
    proc.once("error", reject);
    proc.stdin.on("error", () => {}); // Process exit reports rejected inputs.
    proc.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0 && size && size <= 3 * 1024 * 1024)
        resolve(Buffer.concat(chunks));
      else reject(new Error("Invalid diary video"));
    });
    proc.stdin.end(bytes);
  });
}

// Resolve ownership on each read and ingest. A moved, faulty or removed camera
// immediately ceases to authorize the former unit's publication.
const eligible = `select k.id kit, a.id asset, coalesce(a.data->>'model',p.data->>'name') name
 from gh_unit_kits k cross join lateral jsonb_array_elements(k.data->'parts') part
 join equipment_assets a on a.id=part->>'asset' join equipment_plans p on p.id=a.plan_id
 where part->>'role'='use' and k.data->>'phase'<>'paused'
 and (p.id='GH-005' or p.data->>'name' ilike '%C110%' or a.data->>'model' ilike '%C110%')
 and a.data#>>'{inventory,in_stock}'='true' and a.data#>>'{inventory,condition}'='normal'
 and a.data->>'state' not in ('disabled','retired','returned','maintenance')`;
const active = `select l.* from gh_unit_live l join (${eligible}) e on e.kit=l.kit_id and e.asset=l.asset_id where l.enabled`;
export const publishedUnitCamera = `select l.* from (${active}) l join gh_unit_live_pages m using(kit_id)
 join gh_trial_pets p on p.id=m.pet_id where p.published and p.id=$1 and (p.kit_id is null or p.kit_id=l.kit_id)`;
// Authorize measurements against the current unit, publication and installed probe.
const waterProbe = `select l.kit_id, l.channel, a.id asset_id from (${active}) l
 join gh_unit_kits k on k.id=l.kit_id cross join lateral jsonb_array_elements(k.data->'parts') part
 join equipment_assets a on a.id=part->>'asset'
 where part->>'role'='use' and a.plan_id='GH-015'
 and a.data#>>'{inventory,in_stock}'='true' and a.data#>>'{inventory,condition}'='normal'
 and a.data->>'state' not in ('disabled','retired','returned','maintenance')`;
export async function unitWater(sql: SQL, kit: string, now: number) {
  return sql<{ asset: string; at: number; celsius: number }>(
    `select w.asset_id asset,w.observed_ms::float8 at,w.celsius from gh_unit_water w
     join (${waterProbe}) p using(kit_id,asset_id,channel)
     where w.kit_id=$1 and w.observed_ms between $2 and $3 order by w.asset_id`,
    [kit, now - 30000, now + 2000],
  );
}
const ingressKey = (env: Runtime, channel: string) =>
  sign(env.secret, "unit-ingest:" + channel);
type Segment = Source & {
  broadcast: object;
  diaryAudience: string;
  jpeg?: Buffer;
  mediaSequence: number;
  discontinuities: number;
  startsDiscontinuity: boolean;
  seq: number;
  at: number;
};

// Use a separate playlist: a client that already opened index.m3u8 must
// keep its two-second TARGETDURATION across camera restarts and rollbacks.
function fastWindow(items: Segment[]) {
  let start = items.length;
  while (start > 0 && items.length - start < 14) {
    const part = items[start - 1];
    if (part.seconds < 0.8 || part.seconds > 1.2) break;
    start--;
    if (part.startsDiscontinuity) break;
  }
  return items.length - start >= 4 ? items.slice(start) : [];
}

// Each diary shot uses three pairs of short fragments or three regular ones.
function diaryWindow(items: Segment[], count: number) {
  const parts = items.slice(-count);
  if (parts.length !== count || parts.at(-1)!.seq - parts[0].seq !== count - 1 ||
      parts.some(p => (p.seconds < 1.5) !== (count === 6))) return;
  if (count === 3) return parts;
  return [0, 2, 4].map(i => ({
    at: parts[i].at,
    seconds: parts[i].seconds + parts[i + 1].seconds,
    body: Buffer.concat([parts[i].body, parts[i + 1].body]),
  }));
}

function sendSegment(req: Request, res: Response, segment: Media) {
  const { body } = segment;
  // Hash an immutable TS at most once across viewers. Never cache authorization.
  const etag = segment.etag ??= '"' + createHash("sha256").update(body).digest("base64url") + '"';
  res.type("video/mp2t").set({
    "Accept-Ranges": "bytes",
    "X-Accel-Buffering": "no",
    ETag: etag,
  });
  // Resume a single partial download. Unknown ranges and stale validators
  // fall back to the complete representation, never a mismatched suffix.
  const match = /^bytes=(\d*)-(\d*)$/i.exec(req.get("range") ?? "");
  const validator = req.get("if-range");
  if (req.method === "GET" && match && (match[1] || match[2]) &&
      (validator === undefined || validator === etag)) {
    const size = body.length;
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (start > end) {
      res.status(416).set("Content-Range", "bytes */" + size).end();
      return;
    }
    res.status(206).set("Content-Range", `bytes ${start}-${end}/${size}`)
      .send(body.subarray(start, end + 1));
    return;
  }
  res.send(body);
}

const buffers = new WeakMap<Runtime, Map<string, Segment[]>>();
const encoders = new WeakMap<Runtime, LiveEncoder>();
function watch(env: Runtime, channel: string, items: Segment[]) {
  let encoder = encoders.get(env);
  if (!encoder) {
    encoder = new LiveEncoder(() => env.now());
    encoders.set(env, encoder);
  }
  encoder.update(channel, items, true);
  return readyWindow(items);
}
const stale = 18000;
function ring(env: Runtime) {
  let map = buffers.get(env);
  if (!map) {
    map = new Map();
    buffers.set(env, map);
  }
  for (const [key, items] of map)
    if (items.at(-1)!.at + stale <= env.now()) map.delete(key);
  return map;
}
// A channel can stop and later reconnect with the same UUID. Only consecutive
// live windows share this identity, even after all initial segments roll out.
export function currentBroadcast(env: Runtime, channel: string) {
  const items = ring(env).get(channel);
  return items && items.length >= 2 ? items[0].broadcast : undefined;
}
export async function unitLiveAdmin(
  op: "unitPetCreate" | "unitLiveRead" | "unitLiveSave" | "unitKeeperPublish",
  c: Context,
) {
  if (c.staff?.actor !== "admin") deny(403, "FORBIDDEN");
  const kit = c.params.id;
  const [unit] = await c.sql(
    "select data from gh_unit_kits where id=$1 for update",
    [kit],
  );
  if (!unit) deny(404, "NOT_FOUND");
  if (op === "unitPetCreate") {
    const { members, name } = c.body;
    const { count, species, purpose } = unit.data.unit;
    if (purpose !== "occupied" || count !== members.length) deny(422, "UNIT_MEMBERS");
    if ((await c.sql("select 1 from gh_unit_live_pages where kit_id=$1", [kit])).length)
      deny(409, "KIT_STALE");
    const id = uuid();
    const draft = {
      name, members, title: name + "的日常", intro: members.join("、") + "住在这里。",
      format: "live", clip: "", binding: "none", liveNote: "直播暂未开始",
      pages: [{ image: "dawn", text: name }],
    };
    const added = await c.sql(
      "insert into gh_trial_pets (id,kit_id,species,sort_order,published,content) values ($1,$2,$3,1,false,$4) on conflict do nothing returning id",
      [id, kit, species, JSON.stringify(draft)],
    );
    if (!added.length) deny(409, "KIT_STALE");
    return { id };
  }
  if (op === "unitKeeperPublish") {
    const updated = await c.sql(
      "update gh_keeper_reels set visible=$3 where kit_id=$1 and id=$2 returning id",
      [kit, c.body.reel, c.body.visible],
    );
    if (!updated.length) deny(404, "NOT_FOUND");
    return { ok: true };
  }
  const [old] = await c.sql("select * from gh_unit_live where kit_id=$1", [
    kit,
  ]);
  const cameras = await c.sql(
    `select asset id,name from (${eligible}) e where kit=$1 order by asset`,
    [kit],
  );
  const [account] = await c.sql("select id from gh_trial_pets where kit_id=$1", [kit]);
  const choices = await c.sql(
    `select p.id,p.content->>'name' name from gh_trial_pets p left join gh_unit_live_pages m on m.pet_id=p.id where p.species=$1 and (m.kit_id is null or m.kit_id=$2)
    and (p.kit_id=$2 or (p.kit_id is null and $3::text is null)) order by p.sort_order`,
    [unit.data.unit.species, kit, account?.id ?? null],
  );
  if (op === "unitLiveRead")
    return {
      revision: old?.revision ?? 0,
      asset: old?.asset_id ?? null,
      enabled: old?.enabled ?? false,
      pets: (
        await c.sql("select pet_id from gh_unit_live_pages where kit_id=$1", [
          kit,
        ])
      ).map((r) => r.pet_id),
      choices,
      account: account?.id ?? null,
      memberCount: unit.data.unit.purpose === "occupied" ? unit.data.unit.count : 0,
      cameras,
      water: await unitWater(c.sql, kit, c.now),
      reels: (await c.sql<DiaryReel & {
        at: number; visible: boolean; pet: string; name: string; species: string;
      }>(
        `select r.id,r.day,r.at_ms::float8 at,r.visible,r.durations,e.scenes,
           p.id pet,p.content->>'name' name,p.species
         from gh_keeper_reels r left join gh_keeper_edits e on e.reel=r.id
         left join gh_trial_pets p on p.id=r.pets[1]
         where r.kit_id=$1 order by r.at_ms desc limit 30`, [kit],
      )).map(r => {
        const story = r.pet && illustratedDiary(r, { pet: r.pet, name: r.name, species: r.species }, "");
        return {
          id: r.id, at: r.at, visible: r.visible,
          seconds: r.durations.reduce((a, b) => a + b, 0),
          story: story ? {
            title: story.title, width: story.width, height: story.height,
            captions: story.frames.map(frame => frame.caption),
          } : undefined,
        };
      }),
      online:
        !!old?.enabled &&
        cameras.some((a) => a.id === old.asset_id) &&
        (ring(c.env).get(old.channel)?.length ?? 0) >= 2,
    };
  const { revision, asset, enabled, pets } = c.body as {
    revision: number;
    asset: string | null;
    enabled: boolean;
    pets: string[];
  };
  if ((old?.revision ?? 0) !== revision) deny(409, "KIT_STALE");
  if (enabled && !cameras.some((a) => a.id === asset)) deny(422, "LIVE_CAMERA");
  if (asset && asset !== old?.asset_id && !cameras.some((a) => a.id === asset))
    deny(422, "LIVE_CAMERA");
  if (
    new Set(pets).size !== pets.length ||
    pets.some((id) => !choices.some((p) => p.id === id))
  )
    deny(422, "LIVE_PAGES");
  const channel = uuid();
  await c.sql(
    `insert into gh_unit_live values($1,$2,$3,$4,1) on conflict(kit_id) do update set asset_id=excluded.asset_id,channel=excluded.channel,enabled=excluded.enabled,revision=gh_unit_live.revision+1`,
    [kit, asset, channel, enabled],
  );
  await c.sql("delete from gh_unit_live_pages where kit_id=$1", [kit]);
  for (const id of pets) {
    const r = await c.sql(
      "insert into gh_unit_live_pages values($1,$2) on conflict do nothing returning pet_id",
      [id, kit],
    );
    if (!r.length) deny(409, "KIT_STALE");
  }
  return { channel, key: enabled ? ingressKey(c.env, channel) : null };
}
const ticket = (
  env: Runtime,
  channel: string,
  pet: string,
  sid: string,
  exp: number,
) => sign(env.secret, ["unit-view", channel, pet, sid, exp].join(":"));
export async function liveChannels(sql: SQL, env: Runtime, uid: string) {
  type Pet = { id: string; name: string; species: string; portrait: string | null; following: boolean };
  const rows = await sql<{ channel: string; kit_id: string; title: string; following: boolean; pets: Pet[] }>(
    `select l.channel,l.kit_id,t.title,f.user_id is not null as following,
       jsonb_agg(jsonb_build_object('id',p.id,'name',coalesce(p.content->>'name',t.title),
       'species',p.species,'portrait',p.content->'pages'->0->>'image',
       'following',f.user_id is not null) order by p.sort_order,p.id) pets
     from (${active}) l join gh_unit_live_pages m using(kit_id) join gh_trial_pets p on p.id=m.pet_id
     join gh_public_unit_titles t on t.kit_id=l.kit_id
     left join gh_unit_follows f on f.user_id=$1 and f.kit_id=l.kit_id
     where p.published and (p.kit_id is null or p.kit_id=l.kit_id)
     group by l.channel,l.kit_id,t.title,f.user_id order by min(p.sort_order),l.channel`,
    [uid],
  );
  const media = ring(env);
  return rows.flatMap(row => {
    const items = media.get(row.channel);
    return items && items.length >= 2 ? [{
      kit: row.kit_id, unit: sign(env.secret, "live-unit:" + row.kit_id), title: row.title,
      pets: row.pets, following: row.following, broadcast: items[0].broadcast,
    }] : [];
  });
}
export async function liveRoom(
  sql: SQL,
  env: Runtime,
  pet: string,
  sid: string,
) {
  const [r] = await sql(publishedUnitCamera, [pet]);
  if (!r) return { state: "closed" };
  const items = ring(env).get(r.channel);
  if (!items || items.length < 2) return { state: "offline" };
  const exp = env.now() + 15 * 60000;
  const prefix = `live-stream/${pet}/${sid}/${exp}/${ticket(env, r.channel, pet, sid, exp)}/`;
  const ready = watch(env, r.channel, items);
  return {
    state: "live",
    water: await unitWater(sql, r.kit_id, env.now()),
    channel: r.channel,
    expires: exp,
    path: prefix + "index.m3u8",
    ...(fastWindow(items).length ? { fastPath: prefix + "fast.m3u8" } : {}),
    qualities: ready.length ? {
      auto: prefix + "auto.m3u8",
      standard: prefix + "standard.m3u8",
      smooth: prefix + "smooth.m3u8",
      ...(balancedWindow(ready).length ? { balanced: prefix + "balanced.m3u8" } : {}),
      ...sourceSize(ready),
    } : undefined,
  };
}
export async function unitFrame(sql: SQL, env: Runtime, kit: string) {
  const [r] = await sql(
    `select channel,asset_id from (${active}) l where kit_id=$1`,
    [kit],
  );
  const frame =
    r &&
    ring(env)
      .get(r.channel)
      ?.slice()
      .reverse()
      .find((s) => s.jpeg && s.at + stale > env.now());
  return frame?.jpeg
    ? { jpeg: frame.jpeg, at: frame.at, asset: r.asset_id }
    : null;
}
// Small, transient samples for a single authorized observation. Do not mix
// broadcasts, cross a stream gap or infer motion from duplicated thumbnails.
export async function recentUnitFrames(
  sql: SQL, env: Runtime, kit: string, pet: string,
) {
  const [source] = await sql(
    `select channel,asset_id,revision from (${publishedUnitCamera}) l where kit_id=$2`,
    [pet, kit],
  );
  if (!source) return null;
  const items = ring(env).get(source.channel);
  if (!items?.length) return null;
  const newest = items.at(-1)!;
  const now = env.now();
  const images: { at: number; jpeg: Buffer }[] = [];
  for (let i = items.length - 1; i >= 0 && images.length < 3; i--) {
    const s = items[i];
    if (s.broadcast !== newest.broadcast ||
        s.discontinuities !== newest.discontinuities || s.at + stale <= now) break;
    const jpeg = s.jpeg;
    if (!jpeg || s.at > now || images.some((x) => x.jpeg.equals(jpeg))) continue;
    images.push({ at: s.at, jpeg });
  }
  return images.length
    ? { channel: source.channel, asset: source.asset_id, revision: source.revision,
        images: images.reverse() }
    : null;
}
export function mountUnitStream(
  app: Express, db: Store, env: Runtime, analyze = analyzeDiary,
) {
  // No queue of live buffers: a busy worker skips to the next complete window.
  // Remember only the next sample time, never camera frames, after a job ends.
  const nextSample = new Map<string, number>();
  let collecting = false;
  const audience = `array(select p.id from gh_unit_live_pages m
    join gh_trial_pets p on p.id=m.pet_id and p.published
    where m.kit_id=l.kit_id and (p.kit_id is null or p.kit_id=l.kit_id) order by p.id)`;
  app.put("/app/v1/camera-ingest/:channel/water", async (req, res) => {
    const channel = String(req.params.channel);
    if (
      !/^[a-f0-9-]{36}$/.test(channel) ||
      !equal(
        req.get("authorization") ?? "",
        "Bearer " + ingressKey(env, channel),
      )
    ) {
      res.sendStatus(403);
      return;
    }
    const { asset, at, celsius } = req.body ?? {};
    const now = env.now();
    if (
      typeof asset !== "string" ||
      asset.length > 100 ||
      !Number.isSafeInteger(at) ||
      at < now - 30000 ||
      at > now + 2000 ||
      !Number.isFinite(celsius) ||
      celsius < -55 ||
      celsius > 125
    ) {
      res.sendStatus(422);
      return;
    }
    const allowed = await db.tx(async (sql) => {
      const [probe] = await sql(
        `select kit_id from (${waterProbe}) p where channel=$1 and asset_id=$2`,
        [channel, asset],
      );
      if (!probe) return false;
      const saved = await sql(
        `insert into gh_unit_water(kit_id,asset_id,channel,observed_ms,celsius) values($1,$2,$3,$4,$5)
        on conflict(kit_id,asset_id) do update set channel=excluded.channel,observed_ms=excluded.observed_ms,celsius=excluded.celsius
        where gh_unit_water.channel<>excluded.channel or gh_unit_water.observed_ms<excluded.observed_ms returning asset_id`,
        [probe.kit_id, asset, channel, at, celsius],
      );
      if (saved.length) {
        await sql(
          `insert into gh_keeper_memory(pet_id,kit_id,kind,source,slot,observed_ms,detail)
          select pet_id,kit_id,'telemetry',$2,($3::bigint/3600000)::text,$3,jsonb_build_object('water_temperature_c',$4::float8)
          from gh_unit_live_pages where kit_id=$1
          on conflict(pet_id,kit_id,kind,source,slot) do update set observed_ms=excluded.observed_ms,detail=excluded.detail
          where gh_keeper_memory.observed_ms<excluded.observed_ms`,
          [probe.kit_id, asset, at, celsius],
        );
      }
      return true;
    });
    res.sendStatus(allowed ? 204 : 403);
  });
  app.put(
    "/app/v1/camera-ingest/:channel/:seq",
    async (req, res, next) => {
      const { channel, seq } = req.params,
        seconds = Number(req.query.duration);
      if (
        !/^[a-f0-9-]{36}$/.test(channel) ||
        !/^\d{1,16}$/.test(seq) ||
        !Number.isSafeInteger(Number(seq)) ||
        !(seconds > 0 && seconds <= 2.49)
      ) {
        res.sendStatus(400);
        return;
      }
      if (
        !equal(
          req.get("authorization") ?? "",
          "Bearer " + ingressKey(env, channel),
        )
      ) {
        res.sendStatus(403);
        return;
      }
      next();
    },
    express.raw({ type: ["video/mp2t", "image/jpeg"], limit: "3mb" }),
    async (req, res) => {
      const channel = String(req.params.channel),
        seq = Number(req.params.seq),
        body = req.body;
      if (req.is("image/jpeg")) {
        const part = ring(env)
          .get(channel)
          ?.find((s) => s.seq === seq);
        if (
          !part ||
          !Buffer.isBuffer(body) ||
          body.length > 192000 ||
          body[0] !== 255 ||
          body[1] !== 216
        ) {
          res.sendStatus(422);
          return;
        }
        const [publication] = await db.tx((sql) =>
          sql(`select 1 from (${active}) l where channel::text=$1`, [channel]),
        );
        if (!publication) {
          res.sendStatus(403);
          return;
        }
        part.jpeg = body;
        res.sendStatus(204);
        return;
      }
      if (!validTransportStream(body)) {
        res.sendStatus(422);
        return;
      }
      const now = env.now();
      const seconds = Number(req.query.duration);
      const diaryCount = seconds < 1.5 ? 6 : 3;
      const due = !collecting && seq % diaryCount === 0 && now >= (nextSample.get(channel) ?? 0);
      const [r] = await db.tx((sql) =>
        sql(
          `select kit_id,asset_id,${audience} pets,$3::boolean and not exists(
            select 1 from gh_keeper_reels r where r.kit_id=l.kit_id and r.day=$2
              and (not r.visible or r.asset<>l.asset_id)
          ) collect from (${active}) l where channel::text=$1`,
          [channel, diaryDay(now), due],
        ),
      );
      if (!r) {
        res.sendStatus(403);
        return;
      }
      const map = ring(env),
        items = map.get(channel) ?? [],
        last = items.at(-1);
      if (last && seq <= last.seq) {
        res.sendStatus(seq === last.seq ? 204 : 409);
        return;
      }
      const gap = !!last && last.seq !== seq - 1;
      items.push({
        broadcast: last?.broadcast ?? {},
        diaryAudience: JSON.stringify(r.pets),
        seq,
        mediaSequence: last ? last.mediaSequence + 1 : seq,
        discontinuities: (last?.discontinuities ?? 0) + Number(gap),
        startsDiscontinuity: gap,
        seconds,
        body,
        at: env.now(),
      });
      const retained = items.slice(windowStart(items, 28));
      map.set(channel, retained);
      // The uploader sends segments serially. Acknowledge as soon as the live
      // window is readable, without waiting for FFmpeg or the archive write.
      res.sendStatus(204);
      encoders.get(env)?.update(channel, retained, false);
      if (!r.collect || !r.pets.length || collecting) return;
      // Publishing or withdrawing a pet doesn't always rotate the channel.
      // Never include any fragment from outside this publication's audience.
      const latest = items.at(-1)!;
      if (items.slice(-diaryCount).some(part => part.diaryAudience !== latest.diaryAudience)) return;
      const parts = diaryWindow(items, diaryCount);
      if (!parts || diaryDay(parts[0].at) !== diaryDay(items.at(-1)!.at)) return;
      collecting = true;
      try {
        const silent: Buffer[] = [];
        // Run one diary FFmpeg process at a time across all units.
        // Keep the 3 MiB limit per segment. Joining the six-second 2K movie
        // into a single buffer would exceed that limit and duplicate memory.
        for (const part of parts) silent.push(await silentDiarySegment(part.body));
        const sample = await analyze(silent);
        if (sample) await db.tx(async (sql) => {
          const [current] = await sql(
            `select 1 from (${active}) l where channel::text=$1 and kit_id=$2 and asset_id=$3
             and ${audience}=$4::text[]`,
            [channel, r.kit_id, r.asset_id, r.pets],
          );
          if (current) await saveDiary(sql, {
            kit: r.kit_id, asset: r.asset_id, pets: r.pets, parts, silent, sample,
          });
        });
        for (const [id, until] of nextSample) if (until <= now) nextSample.delete(id);
        nextSample.set(channel, now + 10 * 60_000);
      } catch {
        // Remux or transaction failure: retry with the next contiguous window.
        // Never persist the original audio or send a second ingest response.
      } finally {
        collecting = false;
      }
    },
  );
  app.get("/app/v1/live-stream/:pet/:sid/:exp/:mac/:file", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const { pet, sid, exp, mac, file } = req.params;
    if (
      !/^\d{13}$/.test(exp) ||
      Number(exp) <= env.now() ||
      !/^([\da-f]{64})$/.test(mac)
    ) {
      res.sendStatus(403);
      return;
    }
    const [r] = await db.tx((sql) =>
      sql(
        `select l.channel from (${publishedUnitCamera}) l where exists(
     select 1 from sessions s join gh_app_accounts a on a.user_id=s.user_id join users u on u.id=s.user_id
     where s.id=$2 and s.access_until>$3 and u.deletion_ms is null and not exists(select 1 from customer_bans where user_id=u.id))`,
        [pet, sid, env.now()],
      ),
    );
    if (!r || !equal(mac, ticket(env, r.channel, pet, sid, Number(exp)))) {
      res.sendStatus(403);
      return;
    }
    const items = ring(env).get(r.channel);
    if (!items || items.length < 2) {
      res.sendStatus(503);
      return;
    }
    if (["index.m3u8", "fast.m3u8", "auto.m3u8", "balanced.m3u8", "standard.m3u8", "smooth.m3u8"].includes(file)) {
      const ready = watch(env, r.channel, items);
      if (file === "auto.m3u8") {
        res.type("application/vnd.apple.mpegurl").send(masterPlaylist(items, ready));
        return;
      }
      const fast = file === "fast.m3u8";
      const original = fast || file === "index.m3u8";
      const window = fast ? fastWindow(items) : original ? items.slice(windowStart(items, 14))
        : file === "balanced.m3u8" ? balancedWindow(ready) : ready;
      if (!window.length) {
        res.set("Retry-After", "1").sendStatus(503);
        return;
      }
      const prefix = original ? "" : file.split(".")[0] + "-";
      const first = window[0];
      res
        .type("application/vnd.apple.mpegurl")
        .send(
          [
            "#EXTM3U",
            "#EXT-X-VERSION:3",
            "#EXT-X-TARGETDURATION:" + (fast ? 1 : 2),
            "#EXT-X-MEDIA-SEQUENCE:" + first.mediaSequence,
            "#EXT-X-DISCONTINUITY-SEQUENCE:" + (first.discontinuities - Number(first.startsDiscontinuity)),
            ...window.flatMap((x) => [
              ...(x.startsDiscontinuity ? ["#EXT-X-DISCONTINUITY"] : []),
              "#EXTINF:" + x.seconds.toFixed(3) + ",",
              prefix + x.seq + ".ts",
            ]),
            "",
          ].join("\n"),
        );
      return;
    }
    const part = /^(?:(balanced|standard|smooth)-)?(\d{1,16})\.ts$/.exec(file);
    const seg = part && items.find((x) => String(x.seq) === part[2]);
    const media = part?.[1] === "balanced" ? seg?.renditions?.balanced
      : part?.[1] === "standard" ? seg?.renditions?.standard
      : part?.[1] === "smooth" ? seg?.renditions?.smooth : seg;
    if (!media) {
      res.sendStatus(404);
      return;
    }
    sendSegment(req, res, media);
  });
}
