import { cancelStays } from "./stay-data";
import { nonce, sha } from "./base";
import { textFlags } from "./room-chat";
import { Context, Runtime, day, deny, notice, ok, one, uuid } from "./base";
import { mediaURL } from "./stream";
import { recordGrowth } from "./growth";
import type { Op } from "../../packages/contracts/registry";
import type { SQL, Store, Row } from "./db";

async function notifyFamily(sql: SQL, pet: string, date: string, now: number) {
  const recipients = await sql(
    `insert into diary_deliveries(user_id,pet,day)
       select a.user_id,a.pet,d.day from adoptions a join users u on u.id=a.user_id
       join diaries d on d.pet=a.pet and d.day=$2
       where a.pet=$1 and a.active and u.deletion_ms is null
       on conflict do nothing returning user_id`,
    [pet, date],
  );
  for (const recipient of recipients)
    await notice(sql, recipient.user_id, "diary.ready", pet, now);
}
async function count(sql: SQL, id: string) {
  return (
    await one(
      sql,
      "select count(*)::int n from adoptions a join users u on a.user_id=u.id where pet=$1 and active and not u.guest and u.deletion_ms is null",
      [id],
    )
  ).n;
}
const certColumns = `select a.pet,a.certificate,a.started,coalesce(m.value,'classic') as style
  from adoptions a left join member_cosmetics m on m.user_id=a.user_id and m.kind='certificate'
  where a.user_id=$1 and a.active`;
async function certificate(c: Context, a: Row) {
  return {
    ...a,
    started: Number(a.started),
    photo: mediaURL(c.env, c.now, "poster-" + a.pet + ".png"),
    family_count: await count(c.sql, a.pet),
  };
}
async function quota(sql: SQL, user: string, lock = false) {
  // The account row serializes competing requests for the same last place.
  // A concurrent policy edit waits for a new agreement to finish.
  if (lock)
    await one(sql, "select id from users where id=$1 for update", [user]);
  const { maximum } = await one(
    sql,
    "select maximum from adoption_policy where singleton" +
      (lock ? " for share" : ""),
  );
  const { used } = await one(
    sql,
    `select count(*)::int as used from adoptions a join pets p on p.id=a.pet
    where a.user_id=$1 and a.active and p.health<>'departed'`,
    [user],
  );
  return { maximum, used, remaining: Math.max(0, maximum - used) };
}
async function endAgreement(
  sql: SQL,
  certificate: string,
  now: number,
  actor?: string,
  reason?: string,
) {
  const a = await one(
    sql,
    "update adoptions set active=false where certificate=$1 and active returning user_id,pet",
    [certificate],
  );
  await one(
    sql,
    "update adoption_periods set ended_ms=$1,end_reason=$2 where certificate=$3 and ended_ms is null returning certificate",
    [now, actor ? "staff" : "member", certificate],
  );
  await cancelStays(sql, now, "GUARDIAN_REQUIRED", { certificate });
  await sql("delete from certificate_links where certificate=$1", [
    certificate,
  ]);
  if (actor && reason) {
    await sql(
      "insert into adoption_releases(certificate,actor,reason) values($1,$2,$3)",
      [certificate, actor, reason],
    );
    await notice(sql, a.user_id, "adoption.released", certificate, now, a.pet);
  }
}
async function adoptionDesk(sql: SQL) {
  const policy = await one(
    sql,
    "select maximum from adoption_policy where singleton",
  );
  const pets = await sql("select id,name,health from pets order by name,id");
  const history = await sql(
    `select ap.pet,ap.certificate,ap.user_id,u.nickname,ap.started::float8 as started,
        ap.ended_ms::float8 as ended_ms,ap.end_reason,ap.agreement_version,r.reason,
        (a.active and a.certificate=ap.certificate) as active
      from adoption_periods ap join adoptions a on a.user_id=ap.user_id and a.pet=ap.pet
      join users u on u.id=ap.user_id left join adoption_releases r on r.certificate=ap.certificate
      where u.deletion_ms is null and not u.guest
      order by active desc,ap.started desc,ap.certificate`,
  );
  const items: Row[] = [
    { id: "adoption-policy", type: "policy", maximum: policy.maximum },
  ];
  for (const p of pets) {
    items.push({
      ...p,
      type: "resident",
      family_count: await count(sql, p.id),
      periods: history.filter((x) => x.pet === p.id),
    });
  }
  return { items };
}
export async function family(op: Op, c: Context) {
  const {
    sql,
    now,
    user: u,
    params: { id },
    body: b,
  } = c;
  switch (op) {
    case "adoptionQuota":
      return quota(sql, u!.id);
    case "adoptionDesk":
      return adoptionDesk(sql);
    case "setAdoptionLimit":
      await sql("update adoption_policy set maximum=$1 where singleton", [
        b.maximum,
      ]);
      return ok;
    case "adoptionRelease":
      return one(
        sql,
        `select p.name,p.id as pet,ap.started::float8 as started,ap.ended_ms::float8 as ended_ms,r.reason
        from adoption_releases r join adoption_periods ap on ap.certificate=r.certificate join pets p on p.id=ap.pet
        where ap.certificate=$1 and ap.user_id=$2`,
        [id, u!.id],
      );
    case "releaseAdoption": {
      const a = await one(
        sql,
        `select a.active,a.certificate,p.health,ap.end_reason,r.reason
         from adoption_periods ap join adoptions a on a.user_id=ap.user_id and a.pet=ap.pet
         join users u on u.id=a.user_id join pets p on p.id=a.pet
         left join adoption_releases r on r.certificate=ap.certificate
         where ap.certificate=$1 and u.deletion_ms is null for update of a`,
        [id],
      );
      if (a.end_reason === "staff" && a.reason === b.reason) return ok;
      if (!a.active || a.certificate !== id || a.end_reason !== null)
        deny(409, "AGREEMENT_ENDED");
      if (a.health === "departed") deny(409, "RESIDENT_DEPARTED");
      if (textFlags(b.reason).length) deny(422, "REVIEW_OFFICIAL_TEXT");
      await endAgreement(sql, id, now, c.staff!.actor, b.reason);
      return ok;
    }
    case "familyCount": {
      await one(sql, "select id from pets where id=$1", [id]);
      return { family_count: await count(sql, id) };
    }
    case "shareCertificate": {
      const a = await one(
        sql,
        "select certificate from adoptions where user_id=$1 and pet=$2 and active",
        [u!.id, id],
      );
      if (c.query.certificate != null && c.query.certificate !== a.certificate)
        deny(409, "AGREEMENT_ENDED");
      const link = await one(
        sql,
        "insert into certificate_links values($1,$2) on conflict(certificate) do update set certificate=excluded.certificate returning token",
        [a.certificate, nonce()],
      );
      return { path: "/certificate/" + link.token };
    }
    case "revokeCertificate":
      await sql(
        "delete from certificate_links where certificate in (select certificate from adoptions where user_id=$1 and pet=$2) and ($3::text is null or certificate=$3)",
        [u!.id, id, c.query.certificate ?? null],
      );
      return ok;
    case "publicCertificate": {
      const r = await one(
        sql,
        `select p.name,p.id as pet,a.started,upper(left(a.certificate,8)) as serial,coalesce(m.value,'classic') as style
       from certificate_links l join adoptions a on a.certificate=l.certificate join users u on u.id=a.user_id
       join pets p on p.id=a.pet left join member_cosmetics m on m.user_id=u.id and m.kind='certificate'
       where l.token=$1 and a.active and u.deletion_ms is null`,
        [id],
      );
      return {
        ...r,
        started: Number(r.started),
        photo: mediaURL(c.env, now, "poster-" + r.pet + ".png"),
      };
    }
    case "adopt": {
      const p = await one(
        sql,
        "select id,health from pets where id=$1 for share",
        [id],
      );
      const budget = await quota(sql, u!.id, true);
      const key = c.headers["idempotency-key"];
      const request = key ? sha(JSON.stringify([u!.id, key])) : null;
      const [existing] = await sql(certColumns + " and a.pet=$2", [u!.id, id]);
      if (request) {
        const [prior] = await sql(
          "select certificate from adoption_requests where request_hash=$1",
          [request],
        );
        if (prior && prior.certificate !== existing?.certificate)
          deny(409, "AGREEMENT_ENDED");
      }
      if (existing) {
        if (request)
          await sql(
            "insert into adoption_requests(request_hash,certificate) values($1,$2) on conflict do nothing",
            [request, existing.certificate],
          );
        return certificate(c, existing);
      }
      if (
        p.health === "departed" ||
        (await sql("select from aquatic_public_rooms where pet=$1", [id]))
          .length
      )
        deny(409, "PET_UNAVAILABLE");
      if (!budget.remaining) deny(409, "ADOPTION_LIMIT", budget);
      const [created] = await sql(
        `insert into adoptions(user_id,pet,active,certificate,started) values($1,$2,true,$3,$4)
        on conflict(user_id,pet) do update set active=true,certificate=excluded.certificate,started=excluded.started
        where not adoptions.active returning certificate`,
        [u!.id, id, uuid(), now],
      );
      if (created) {
        await sql(
          "insert into adoption_periods(certificate,user_id,pet,started,agreement_version) values($1,$2,$3,$4,'v3')",
          [created.certificate, u!.id, id, now],
        );
        await sql(
          "insert into activity values($1,$2,'adopt') on conflict do nothing",
          [u!.id, day(now)],
        );
        if (request)
          await sql(
            "insert into adoption_requests(request_hash,certificate) values($1,$2)",
            [request, created.certificate],
          );
        await notifyFamily(sql, id, day(now), now);
      }
      return certificate(
        c,
        await one(sql, certColumns + " and a.pet=$2", [u!.id, id]),
      );
    }
    case "adoptions": {
      const items = [];
      for (const a of await sql(
        certColumns + " order by a.started desc,a.pet",
        [u!.id],
      ))
        items.push(await certificate(c, a));
      return { items };
    }
    case "unadopt": {
      const a = await one(
        sql,
        "select active,certificate from adoptions where user_id=$1 and pet=$2 for update",
        [u!.id, id],
      );
      if (c.query.certificate != null && c.query.certificate !== a.certificate)
        deny(409, "AGREEMENT_ENDED");
      if (a.active) await endAgreement(sql, a.certificate, now);
      return ok;
    }
    case "diary": {
      const items = await sql(
        `select d.day,d.body,d.body_en,d.generated_by,d.reviewed_by,d.published_ms::float8 as published_ms,
        coalesce((select json_agg(p.id order by p.camera) from diary_photos p where p.pet=d.pet and p.day=d.day),'[]'::json) as photos
        from diaries d where d.pet=$1 and d.day<=$2 order by d.day desc limit 30`,
        [id, day(now)],
      );
      return { items };
    }
    case "diaryPhoto":
      return one(
        sql,
        "select image as png_base64 from diary_photos where id=$1 and day<=$2",
        [id, day(now)],
      );
    case "readDiary": {
      await one(
        sql,
        "select day from diaries where pet=$1 and day=$2 and day<=$3",
        [id, b.day, day(now)],
      );
      const saved = await sql(
        "insert into diary_reads values($1,$2,$3,$4) on conflict do nothing returning pet",
        [u!.id, id, b.day, now],
      );
      if (saved.length && b.day === day(now))
        await recordGrowth(sql, u!.id, id, "diary", now);
      return ok;
    }
    case "editDiary": {
      const text = b.body.trim();
      if (!text || text.length > 150) deny(422, "INVALID_INPUT");
      await one(
        sql,
        "update diaries set body=$3,body_en=null,reviewed_by=$4 where pet=$1 and day=$2 returning day",
        [id, b.day, text, c.staff!.actor],
      );
      return ok;
    }
  }
}

// The development generator uses recorded facts only. It never claims an AI model ran.
export async function publishDiaries(db: Store, env: Runtime, now: number) {
  if (new Date(now).getUTCHours() < 18) return;
  const date = day(now),
    midnight = Date.parse(date + "T00:00:00Z");
  const pets = await db.tx((sql) =>
    sql(
      `select id,health,fault,maintenance,habitat from pets p where health <> 'departed'
    and not exists(select 1 from diaries d where d.pet=p.id and d.day=$1)`,
      [date],
    ),
  );
  for (const p of pets) {
    const photos: { camera: string; data: string }[] = [];
    if (
      env.snapshot &&
      !p.maintenance &&
      p.health === "active" &&
      p.fault === "none"
    ) {
      const sources = await db.tx((sql) =>
        sql(
          "select source from streams where habitat_id=$1 and enabled order by is_default desc,id",
          [p.habitat],
        ),
      );
      for (const { source: camera } of sources) {
        try {
          const data = await env.snapshot(
            p.id,
            camera,
            "garden",
            "none",
            Math.floor(now / 2000) * 2000 - 125,
          );
          photos.push({ camera, data });
        } catch {
          /* Publish text even during a camera outage. */
        }
      }
    }
    await db.tx(async (sql) => {
      const pet = await one(sql, "select * from pets where id=$1", [p.id]);
      if (pet.health === "departed") return;
      const mealCount = (
        await one(
          sql,
          `select count(*)::int n from jobs where pet=$1 and state='served' and served_ms between $2 and $3`,
          [p.id, midnight, now],
        )
      ).n;
      const cn = `我是 ${pet.name}。今天的照护记录里有 ${mealCount} 次投喂。谢谢来小屋看我的每一位朋友，晚安！`;
      const en = `It's me, ${pet.name}. My care log shows ${mealCount} feeding${mealCount === 1 ? "" : "s"} today. Good night, friends!`;
      const inserted = await sql(
        "insert into diaries(pet,day,body,body_en,generated_by,published_ms) values($1,$2,$3,$4,'simulation',$5) on conflict do nothing returning pet",
        [p.id, date, cn.slice(0, 150), en.slice(0, 150), now],
      );
      if (!inserted.length) return;
      if (!pet.maintenance && pet.health === "active" && pet.fault === "none")
        for (const photo of photos)
          await sql(
            "insert into diary_photos select $1,$2,$3,$4,$5 where exists(select 1 from streams where habitat_id=$6 and enabled and source=$4)",
            [uuid(), p.id, date, photo.camera, photo.data, pet.habitat],
          );
      await notifyFamily(sql, p.id, date, now);
    });
  }
}
