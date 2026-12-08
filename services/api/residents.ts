import sharp from "sharp";
import type { Op } from "../../packages/contracts/registry";
import { type Context, day, deny, ok, one, uuid } from "./base";
import type { Row, SQL } from "./db";
import { demoPolicy } from "./welfare";

// Public reads never load the private origin, staff identity or image bytes.
const facts = `p.id,p.name,p.species,p.habitat,p.health,
  coalesce(r.breed,'') breed,coalesce(r.sex,'unknown') sex,
  coalesce(r.tags,'[]'::jsonb) tags,coalesce(r.intro,'') intro,
  to_char(b.birthday,'YYYY-MM-DD') birthday,
  to_char(r.birthday_est,'YYYY-MM-DD') birthday_est,
  to_char(to_timestamp(m.at_ms/1000.0) at time zone 'UTC','YYYY-MM-DD') arrival,
  a.id photo_id`;
const joins = `from pets p left join resident_profiles r on r.pet=p.id
  left join resident_birthdays b on b.pet=p.id
  left join resident_milestones m on m.pet=p.id and m.kind='arrival'
  left join resident_avatars a on a.pet=p.id`;
function profile(p: Row, now: number) {
  const birthday = p.birthday ?? p.birthday_est;
  let months: number | null = null;
  if (birthday && birthday <= day(now)) {
    const d = new Date(birthday),
      t = new Date(now);
    const last = new Date(
      Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0),
    ).getUTCDate();
    months =
      (t.getUTCFullYear() - d.getUTCFullYear()) * 12 +
      t.getUTCMonth() -
      d.getUTCMonth() -
      Number(t.getUTCDate() < Math.min(last, d.getUTCDate()));
  }
  return {
    breed: p.breed,
    sex: p.sex,
    tags: p.tags,
    intro: p.intro,
    age_months: months,
    age_estimated: months !== null && p.birthday === null,
    arrival: p.arrival,
    photo_id: p.health === "departed" ? null : p.photo_id,
  };
}
export async function publicProfile(sql: SQL, petID: string, now: number) {
  return profile(
    await one(sql, `select ${facts} ${joins} where p.id=$1`, [petID]),
    now,
  );
}

// Initial assignment is reversible only while the resident has never been
// commissioned. Do not transfer equipment, signed meal plans or care duties.
const disconnected = `not h.manual
  and not exists(select 1 from gateways where habitat_id=h.id)
  and not exists(select 1 from devices where habitat_id=h.id)
  and not exists(select 1 from streams where habitat_id=h.id)`;
const roomQuery = `select h.id,h.name,h.kind,h.zone_id,h.manual,
  exists(select 1 from pets where habitat=h.id) occupied,
  (${disconnected} and not exists(select 1 from pets where habitat=h.id)) available
  from habitats h`;
const entries = `select ${facts},coalesce(r.revision,1) revision,coalesce(r.origin,'') origin,
  coalesce((p.health='resting' and p.policy->>'onboarding_hold'='true'
    and not p.maintenance and p.fault='none' and not p.stay_approved
    and exists(select 1 from habitats h where h.id=p.habitat and ${disconnected})
    and not exists(select 1 from slots where pet=p.id)
    and not exists(select 1 from meal_bindings where pet=p.id)
    and not exists(select 1 from feed_grants where pet=p.id and allowed)
    and not exists(select 1 from adoptions where pet=p.id)
    and not exists(select 1 from applications where pet=p.id)
    and not exists(select 1 from placement_profiles where pet=p.id)
    and not exists(select 1 from inspection_reports where pet=p.id)
    and not exists(select 1 from care_schedule where pet=p.id)
    and not exists(select 1 from hoppers where pet=p.id and version>0)
    and not exists(select 1 from hopper_refills where pet=p.id)),false) can_relocate
  ${joins}`;
function publicText(value: string) {
  const s = value.normalize("NFKC").toLowerCase(),
    compact = s.replace(/[\s\p{P}\p{S}]+/gu, "");
  if (
    /[\p{Cc}\p{Cf}\p{Cs}\p{Co}<>@\\/]|https?:|www\.|[a-z0-9-]+\.[a-z]{2,}\b|(?:\d[^\p{L}\d]*){6}|[零〇一二三四五六七八九幺]{6}|[-+]?\d{1,3}\.\d{3,}/u.test(
      s,
    ) ||
    /微信|微讯|二维码|加微|联系方式|联系我|电话|手机|号码|邮箱|邮件|私信|账号|密码|证件|身份证|身份证号|救助人|饲养员姓名|原主人|原住址|收养人|真实姓名|病历|处方|隐私|门牌|小区|地址|住址|位置|定位|经纬度|坐标|导航|所在[地处]|位于|园区入口|[省市县区镇乡村][\p{Script=Han}]{1,8}[区路街镇村巷道号]|[路街道巷弄楼栋室单元][零〇一二三四五六七八九十\d]+号?|[\d零〇一二三四五六七八九十]+[号栋室楼单元]|wechat|whatsapp|telegram|instagram|facebook|mailto|tiktok|discord|qq号|vx号/iu.test(
      compact,
    ) ||
    /\b(?:qq|vx|phone|email|call|contact|address|street|avenue|boulevard|road|postcode|latitude|longitude|coordinates?|gps|located|password|passport|medical record|real name|private|owner|zipcode|postal code)\b|\d+\s+[\p{L} .'-]+\s(?:st|ave|blvd|rd|dr|ln|ct)\b/iu.test(
      s,
    )
  )
    deny(422, "UNSAFE_PUBLIC_TEXT");
}

// Sharp decodes only verified JPEG/PNG containers. Neither original file nor
// EXIF, location data, embedded thumbnails or trailing payloads are retained.
async function avatar(encoded: string) {
  const raw = Buffer.from(encoded, "base64");
  if (raw.toString("base64") !== encoded || raw.length > 2100000)
    deny(422, "INVALID_PHOTO");
  try {
    const png = raw
      .subarray(0, 8)
      .equals(Buffer.from("89504e470d0a1a0a", "hex"));
    if (png) {
      for (let i = 8; i + 12 <= raw.length; i += 12 + raw.readUInt32BE(i)) {
        const chunk = raw.toString("ascii", i + 4, i + 8);
        if (chunk === "acTL") throw Error();
        if (chunk === "IEND") break;
      }
    } else if (raw[0] !== 255 || raw[1] !== 216 || raw[2] !== 255)
      throw Error();
    const src = sharp(raw, {
      limitInputPixels: 4096 * 4096,
      failOn: "warning",
    });
    const m = await src.metadata();
    if (
      !["jpeg", "png"].includes(m.format) ||
      (m.pages ?? 1) !== 1 ||
      !m.width ||
      !m.height ||
      Math.min(m.width, m.height) < 128 ||
      Math.max(m.width, m.height) > 4096
    )
      throw Error();
    const side = Math.min(512, m.width, m.height);
    return await src
      .rotate()
      .resize(side, side, { fit: "cover" })
      .flatten({ background: "white" })
      .jpeg({ quality: 86 })
      .toBuffer();
  } catch {
    deny(422, "INVALID_PHOTO");
  }
}

export async function residents(op: Op, c: Context) {
  if (
    ![
      "residentDesk",
      "saveResident",
      "residentPhoto",
      "residentAvatar",
    ].includes(op)
  )
    return;
  const {
    sql,
    now,
    body: b,
    params: { id },
  } = c;
  if (op === "residentAvatar") {
    const row = await one(
      sql,
      `select a.image from resident_avatars a join pets p on p.id=a.pet
      where a.id=$1 and p.health<>'departed'`,
      [id],
    );
    return { image_base64: Buffer.from(row.image).toString("base64") };
  }
  if (op === "residentDesk") {
    const items = (await sql(entries + " order by p.id")).map((p) => ({
      ...p,
      ...profile(p, now),
      photo_id: p.photo_id,
    }));
    const habitats = (await sql(roomQuery + " order by h.id")).map(
      ({ id, name, kind, occupied, available }) => ({
        id,
        name,
        kind,
        occupied,
        available,
      }),
    );
    return { items, habitats, today: day(now) };
  }
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(id)) deny(422, "INVALID_RESIDENT_ID");
  const [p] = await sql(entries + " where p.id=$1 for update of p", [id]);
  if ((p?.revision ?? 0) !== b.revision) deny(409, "RESIDENT_CONFLICT");
  if (
    p?.health === "departed" &&
    !(op === "residentPhoto" && b.photo_base64 === null)
  )
    deny(409, "RESIDENT_LOCKED");
  if (op === "residentPhoto") {
    if (b.photo_base64 === null)
      await sql("delete from resident_avatars where pet=$1", [id]);
    else
      await sql(
        `insert into resident_avatars(pet,id,image) values($1,$2,$3)
        on conflict(pet) do update set id=excluded.id,image=excluded.image`,
        [id, uuid(), await avatar(b.photo_base64)],
      );
    await sql(
      `insert into resident_profiles(pet,revision) values($1,$2)
      on conflict(pet) do update set revision=excluded.revision`,
      [id, b.revision + 1],
    );
    return ok;
  }
  for (const s of [b.name, b.species, b.breed, b.intro, ...b.tags])
    publicText(s);
  publicText(b.tags.join(""));
  if (
    new Set(b.tags.map((t: string) => t.normalize("NFKC").toLowerCase()))
      .size !== b.tags.length
  )
    deny(422, "DUPLICATE_RESIDENT_TAG");
  if (p?.arrival && b.arrival !== p.arrival)
    deny(409, "RESIDENT_ARRIVAL_LOCKED");
  const birthday = p?.birthday ?? b.birthday_est;
  if (
    (p?.birthday && b.birthday_est) ||
    (b.arrival && (b.arrival < "1970-01-01" || b.arrival > day(now))) ||
    (birthday &&
      (birthday < "0001-01-01" || birthday > (b.arrival ?? day(now))))
  )
    deny(422, "INVALID_RESIDENT_DATE");
  const assigning = !p || p.habitat !== b.habitat || p.species !== b.species;
  let zone: string | undefined;
  if (assigning) {
    if (p && !p.can_relocate) deny(409, "RESIDENT_HABITAT_LOCKED");
    const [room] = await sql(roomQuery + " where h.id=$1 for update of h", [
      b.habitat,
    ]);
    if (!room || (!room.available && p?.habitat !== b.habitat))
      deny(409, "RESIDENT_HABITAT_LOCKED");
    if (room.kind !== b.species) deny(422, "RESIDENT_SPECIES_MISMATCH");
    publicText(room.zone_id);
    publicText(room.id);
    if (!p) publicText(id);
    zone = room.zone_id;
  }
  if (!p) {
    const policy = {
      ...demoPolicy,
      snacks: 0,
      allow_meal: false,
      allow_snack: false,
      play_daily_seconds: 0,
      voice_per_hour: 0,
      onboarding_hold: true,
    };
    await sql(
      `insert into pets(id,name,species,habitat,zone,health,stream_paused,policy)
      values($1,$2,$3,$4,$5,'resting',true,$6)`,
      [id, b.name, b.species, b.habitat, zone, JSON.stringify(policy)],
    );
  } else if (assigning) {
    await sql(
      `update pets set name=$2,species=$3,habitat=$4,zone=$5,stream_paused=true where id=$1`,
      [id, b.name, b.species, b.habitat, zone],
    );
  } else await sql("update pets set name=$2 where id=$1", [id, b.name]);
  if (!p?.arrival && b.arrival)
    await sql(
      `insert into resident_milestones(id,pet,kind,at_ms,recorded_by,recorded_ms)
      values($1,$2,'arrival',$3,$4,$5)`,
      [uuid(), id, Date.parse(b.arrival + "T00:00:00Z"), c.staff!.actor, now],
    );
  // The milestone trigger and the form submission are a single revision.
  await sql(
    `insert into resident_profiles(pet,revision,breed,sex,birthday_est,origin,tags,intro)
    values($1,$2,$3,$4,$5,$6,$7,$8)
    on conflict(pet) do update set revision=excluded.revision,breed=excluded.breed,
      sex=excluded.sex,birthday_est=excluded.birthday_est,origin=excluded.origin,
      tags=excluded.tags,intro=excluded.intro`,
    [
      id,
      b.revision + 1,
      b.breed,
      b.sex,
      b.birthday_est,
      b.origin,
      JSON.stringify(b.tags),
      b.intro,
    ],
  );
  return ok;
}
