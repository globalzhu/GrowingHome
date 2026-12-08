import type { Op } from "../../packages/contracts/registry";
import {
  type Context,
  DAY,
  day,
  deny,
  notice,
  ok,
  one,
  sha,
  uuid,
} from "./base";
import type { Row, SQL } from "./db";
import { revokeFood } from "./feeding-capacity";
import { textFlags } from "./room-chat";
import { bumpGateway } from "./fleet-data";

export async function slotAllowed(
  sql: SQL,
  slot: Row,
  phase: "reserve" | "dispatch",
): Promise<boolean> {
  const [access] = await sql(
    "select can_reserve,can_dispatch from feeding_slot_access where id=$1",
    [slot.id],
  );
  return (
    (phase === "reserve" ? access?.can_reserve : access?.can_dispatch) === true
  );
}

export async function hasFeedingPlan(sql: SQL, pet: string, date: string) {
  return !!(
    await sql(
      "select 1 from meal_bindings where pet=$1 and effective_day<=$2 limit 1",
      [pet, date],
    )
  ).length;
}

// Generate today and seven UTC days ahead. A binding is an immutable snapshot;
// a retry never rewrites existing staff choices, prices or slot commitments.
export async function seedPlannedSlots(
  sql: SQL,
  now: number,
  id: string | null = null,
) {
  const start = Date.parse(day(now) + "T00:00:00Z");
  const plans = await sql(
    `select b.id,b.pet,b.effective_day,t.meals,t.snacks
 from meal_bindings b join meal_templates t on t.id=b.template_id join pets p on p.id=b.pet
 where ($1::text is null or b.pet=$1) and lower(p.species)<>'fish' and not exists(select 1 from aquatic_tanks t where t.habitat_id=p.habitat and t.kind='fish') and b.effective_day<=$2 and p.health<>'departed'
 and coalesce(p.policy->>'onboarding_hold','false')<>'true'
 and not exists(select 1 from meal_bindings later where later.pet=b.pet and later.effective_day>b.effective_day and later.effective_day<=$3)
 order by b.pet,b.effective_day desc`,
    [id, day(start + 7 * DAY), day(start)],
  );
  if (!plans.length) return;
  const present = new Map(
    (
      await sql(
        "select id,plan_id,product_id from slots where not retired and plan_id is not null and day between $1 and $2 and ($3::text is null or pet=$3)",
        [day(start), day(start + 7 * DAY), id],
      )
    ).map((r) => [r.id, r]),
  );
  const products = new Map(
    (await sql("select id,name from feed_products")).map((r) => [r.id, r]),
  );
  for (const pet of new Set(plans.map((r) => r.pet))) {
    const calendar = plans.filter((r) => r.pet === pet);
    for (let t = start; t <= start + 7 * DAY; t += DAY) {
      const date = day(t),
        plan = calendar.find((r) => r.effective_day <= date);
      if (!plan) continue;
      for (const row of plan.meals) {
        const meal = row.time !== undefined,
          kind = meal ? "meal" : "snack";
        const slot =
          pet +
          "-" +
          date +
          "-" +
          kind +
          "-" +
          (meal ? row.time.replace(":", "") : row.product_id);
        const current = present.get(slot);
        if (current) {
          if (
            current.plan_id !== plan.id ||
            current.product_id !== row.product_id
          )
            deny(409, "FEED_PLAN_CONFLICT");
          continue;
        }
        const due = meal ? Date.parse(date + "T" + row.time + ":00Z") : t;
        const product =
          products.get(row.product_id) ?? deny(409, "INVALID_TEMPLATE");
        const [newSlot] = await sql(
          `insert into slots(id,pet,kind,due_ms,day,capacity,amount_minor,product_id,grams,plan_id,product_name)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict(id) do update set retired=false,plan_id=excluded.plan_id,amount_minor=excluded.amount_minor,
          product_name=excluded.product_name,capacity=excluded.capacity,grams=excluded.grams
       where slots.retired and slots.product_id=excluded.product_id and slots.pet=excluded.pet
          and slots.kind=excluded.kind and slots.due_ms=excluded.due_ms
       returning id`,
          [
            slot,
            pet,
            kind,
            due,
            date,
            meal ? row.capacity : 5,
            null,
            product.id,
            row.grams,
            plan.id,
            product.name,
          ],
        );
        if (!newSlot) deny(409, "FEED_PLAN_CONFLICT");
        if (meal && row.preparation !== "automatic") {
          await sql(
            "insert into meal_preparations(slot,preparation,updated_ms,actor) values($1,$2,$3,'template')",
            [slot, row.preparation, now],
          );
        }
      }
    }
  }
}

export async function feedingPlans(op: Op, c: Context) {
  if (
    ![
      "feedingDesk",
      "saveFeedProduct",
      "saveMealTemplate",
      "authorizeFeedProduct",
      "bindMealTemplate",
    ].includes(op)
  )
    return;
  const {
      sql,
      now,
      body: b,
      params: { id },
    } = c,
    actor = c.staff?.actor;
  const roles =
    op === "feedingDesk"
      ? ["operations", "vet"]
      : op === "saveFeedProduct"
        ? ["operations"]
        : ["vet"];
  if (actor !== "admin" && !roles.includes(actor)) deny(403, "FORBIDDEN");
  if (op === "feedingDesk")
    return {
      today: day(now),
      earliest_day: day(now + 3 * DAY),
      products: await sql(
        "select id,name,species,kind,listed,version from feed_products order by id",
      ),
      templates: await sql(
        "select id,name,species,meals,snacks from meal_templates order by id",
      ),
      pets: await sql(
        "select id,name,species,health from pets order by name,id",
      ),
      grants: await sql(
        "select pet,product_id,allowed,version from feed_grants order by pet,product_id",
      ),
      bindings: await sql(
        "select id,pet,template_id,effective_day from meal_bindings order by pet,effective_day",
      ),
    };
  const digest = sha(JSON.stringify([c.staff!.token, op, id, b]));
  const [existing] = await sql(
    "select digest from feeding_requests where request_id=$1",
    [b.request_id],
  );
  if (existing) {
    if (existing.digest !== digest) deny(409, "IDEMPOTENCY_CONFLICT");
    return ok;
  }
  if (op === "saveFeedProduct" || op === "saveMealTemplate") {
    if (b.species.toLowerCase() === "fish") deny(409, "AQUATIC_UNIT_REQUIRED");
    if (!/^[a-z][a-z0-9-]{1,47}$/.test(id)) deny(422, "INVALID_FEED_ID");
    if (
      [b.name, b.species].some(
        (value) => /[\p{Cc}\p{Cf}<>]/u.test(value) || textFlags(value).length,
      )
    )
      deny(422, "INVALID_FEED_NAME");
    if (op === "saveFeedProduct") await saveProduct(c);
    else await saveTemplate(c);
  } else {
    const pet = await one(
      sql,
      "select id,health,species,habitat from pets where id=$1 for update",
      [id],
    );
    if (pet.health === "departed") deny(409, "RESIDENT_DEPARTED");
    if (op === "authorizeFeedProduct") await authorize(c, pet);
    else await bind(c, pet);
    await bumpGateway(sql, pet.habitat);
  }
  await sql("insert into feeding_requests values($1,$2)", [
    b.request_id,
    digest,
  ]);
  return ok;
}

async function saveProduct({ sql, params: { id }, body: b, now }: Context) {
  const [prior] = await sql(
    "select * from feed_products where id=$1 for update",
    [id],
  );
  if ((prior?.version ?? 0) !== b.version) deny(409, "FEED_VERSION_CONFLICT");
  if (prior && (b.kind !== prior.kind || b.species !== prior.species))
    deny(409, "FEED_IDENTITY_IMMUTABLE");
  if (!prior) {
    await sql(
      "insert into feed_products(id,name,species,kind,listed) values($1,$2,$3,$4,$5)",
      [id, b.name, b.species, b.kind, b.listed],
    );
    return;
  }
  await sql(
    "update feed_products set name=$2,listed=$3,version=version+1 where id=$1",
    [id, b.name, b.listed],
  );
  await sql(
    "update slots set product_name=$2 where product_id=$1 and not retired and due_ms>$3",
    [id, b.name, now],
  );
}

async function validateMenu(sql: SQL, template: Row, pet?: Row) {
  if (pet && template.species !== pet.species)
    deny(409, "FEED_SPECIES_MISMATCH");
  const { meals, snacks } = template;
  if (snacks.length) deny(409, "FEED_RETIRED");
  if (
    new Set(meals.map((m: Row) => m.time)).size !== meals.length ||
    new Set(snacks.map((s: Row) => s.product_id)).size !== snacks.length
  )
    deny(422, "INVALID_TEMPLATE");
  const products = await sql(
    `select f.id,f.species,f.kind,f.listed,g.allowed from feed_products f
   left join feed_grants g on g.product_id=f.id and g.pet=$1 where f.id=any($2::text[])`,
    [pet?.id ?? null, [...meals, ...snacks].map((row) => row.product_id)],
  );
  for (const row of [...meals, ...snacks]) {
    const product = products.find((f) => f.id === row.product_id);
    if (
      !product ||
      product.kind !== (row.time === undefined ? "snack" : "meal")
    )
      deny(422, "INVALID_TEMPLATE");
    if (product.species !== template.species)
      deny(409, "FEED_SPECIES_MISMATCH");
    if (!product.listed) deny(409, "FEED_NOT_LISTED");
    if (pet && !product.allowed) deny(409, "FEED_NOT_AUTHORIZED");
  }
}

async function saveTemplate({ sql, body: b, params: { id } }: Context) {
  await validateMenu(sql, b);
  const [saved] = await sql(
    `insert into meal_templates(id,name,species,meals,snacks)
   values($1,$2,$3,$4,$5) on conflict do nothing returning id`,
    [
      id,
      b.name,
      b.species,
      JSON.stringify(
        b.meals
          .map((m: Row) => ({ ...m, capacity: 1 }))
          .sort((a: Row, b: Row) => a.time.localeCompare(b.time)),
      ),
      JSON.stringify(b.snacks),
    ],
  );
  if (!saved) deny(409, "TEMPLATE_EXISTS");
}

async function authorize({ sql, body: b, now }: Context, pet: Row) {
  const product = await one(
    sql,
    "select species,kind from feed_products where id=$1",
    [b.product_id],
  );
  if (b.allowed && pet.species.toLowerCase() === "fish")
    deny(409, "AQUATIC_UNIT_REQUIRED");
  if (b.allowed && product.kind !== "meal") deny(409, "FEED_RETIRED");
  // Always permit withdrawing an existing grant after a species correction.
  if (b.allowed && product.species !== pet.species)
    deny(409, "FEED_SPECIES_MISMATCH");
  const [prior] = await sql(
    "select version from feed_grants where pet=$1 and product_id=$2 for update",
    [pet.id, b.product_id],
  );
  if ((prior?.version ?? 0) !== b.version) deny(409, "FEED_VERSION_CONFLICT");
  await sql(
    `insert into feed_grants(pet,product_id,allowed) values($1,$2,$3)
 on conflict(pet,product_id) do update set allowed=excluded.allowed,version=feed_grants.version+1`,
    [pet.id, b.product_id, b.allowed],
  );
  if (!b.allowed) await revokeFood(sql, pet.id, b.product_id, now);
}

async function bind({ sql, body: b, now }: Context, pet: Row) {
  if (
    pet.species.toLowerCase() === "fish" ||
    (
      await sql(
        "select from aquatic_tanks where habitat_id=$1 and kind='fish'",
        [pet.habitat],
      )
    ).length
  )
    deny(409, "AQUATIC_UNIT_REQUIRED");
  const start = b.effective_day;
  // The earliest possible activation exceeds the entire signed offline horizon.
  if (start < day(now + 3 * DAY) || start > day(now + 90 * DAY))
    deny(422, "INVALID_EFFECTIVE_DAY");
  const template = await one(sql, "select * from meal_templates where id=$1", [
    b.template_id,
  ]);
  await validateMenu(sql, template, pet);
  if (
    (
      await sql(
        "select 1 from meal_bindings where pet=$1 and effective_day>=$2 limit 1",
        [pet.id, start],
      )
    ).length
  )
    deny(409, "FEED_PLAN_CONFLICT");
  // A cancelled order may still receive a late payment. Protect its original
  // ID, including redirects, gifts, manual overrides and active offline leases.
  const [locked] = await sql(
    `select s.day from slots s where s.pet=$1 and s.day>=$2 and (
   exists(select from orders o where o.slot=s.id or o.requested_slot=s.id)
   or exists(select from jobs j where j.slot=s.id)
   or exists(select from meal_preparations m where m.slot=s.id)
   or exists(select from meal_gift_choices g where g.from_slot=s.id or g.target_slot=s.id)
   or exists(select from welcome_challenges w where w.slot=s.id and w.expires_ms>$3)
   or exists(select from offline_meal_plans a where a.slot=s.id and a.expires_ms>$3))
   order by s.day desc limit 1`,
    [pet.id, start, now],
  );
  if (locked) deny(409, "FEED_SLOT_COMMITTED", { last_day: locked.day });
  // Time-based IDs are public. Do not let a second plan silently substitute a
  // different product for a retained link, even when there are no orders yet.
  const [conflict] = await sql(
    `select s.id from slots s cross join jsonb_array_elements($3::jsonb) m
  where s.pet=$1 and s.day>=$2 and s.kind='meal' and s.product_id is not null
    and s.id=s.pet||'-'||s.day||'-meal-'||replace(m->>'time',':','')
    and s.product_id<>m->>'product_id' limit 1`,
    [pet.id, start, JSON.stringify(template.meals)],
  );
  if (conflict) deny(409, "FEED_PLAN_CONFLICT");
  await sql(
    "insert into meal_bindings(id,pet,template_id,effective_day) values($1,$2,$3,$4)",
    [uuid(), pet.id, b.template_id, start],
  );
  // Vet schedule changes must remain possible. Do not silently place a
  // witness into another meal, even if its external time-based ID is reused.
  const affected = await sql(
    `delete from meal_witnesses w using slots s
     where w.slot=s.id and s.pet=$1 and s.day>=$2 and not s.retired returning w.user_id,w.slot`,
    [pet.id, start],
  );
  for (const w of affected)
    await notice(sql, w.user_id, "meal.changed", w.slot, now, pet.id);
  await sql(
    "update slots set retired=true where pet=$1 and day>=$2 and not retired",
    [pet.id, start],
  );
  await seedPlannedSlots(sql, now, pet.id);
}
