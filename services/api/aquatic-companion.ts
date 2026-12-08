import type { Op } from "../../packages/contracts/registry";
import { type Context, deny, ok, sha, log, uuid, nonce, one } from "./base";
import type { SQL, Row } from "./db";
import { stageNotice } from "./notifications";

// A choice exposes only a pseudonym, the public resident and its observation
// scope. No operational tag, location, lineage weight, quantity or sales data.
async function subjects(sql: SQL, owner?: string, pet?: string) {
  const [cards, edges, follows] = await Promise.all([
    sql("select id,kind,pet from aquatic_subjects order by id"),
    sql(`select gh_subject('fish',parent_id) parent,gh_subject('fish',child_id) child from aquatic_group_links
   union select gh_subject('fish',parent_id),gh_subject('fish',id) from aquatic_groups where parent_id is not null`),
    sql(
      "select * from aquatic_follows where ($1::text is null or user_id=$1) order by joined_ms desc,subject_id",
      [owner ?? null],
    ),
  ]);
  const visible = new Map(cards.map((x) => [x.id, x]));
  const children = new Map<string, string[]>();
  for (const e of edges)
    children.set(e.parent, [...(children.get(e.parent) ?? []), e.child]);
  const followed = new Set(
    follows
      .filter((f) => !f.suspended && visible.get(f.subject_id)?.pet === f.pet)
      .map((f) => f.user_id + "/" + f.subject_id),
  );
  const card = (r: Row, user: string) => ({
    id: r.id,
    pet: r.pet,
    kind: r.kind,
    active: true,
    following: followed.has(user + "/" + r.id),
  });
  function describe(f: Row) {
    const id = f.subject_id,
      current = visible.get(id);
    const active = current?.pet === f.pet && !f.suspended;
    const choices: Row[] = [];
    if (current && !active) choices.push(card(current, f.user_id));
    const seen = new Set([id]),
      queue = [...(children.get(id) ?? [])];
    for (const key of queue) {
      if (seen.has(key)) continue;
      seen.add(key);
      const target = visible.get(key);
      if (target) choices.push(card(target, f.user_id));
      queue.push(...(children.get(key) ?? []));
    }
    choices.sort((a, b) => a.id.localeCompare(b.id));
    const change =
      !active && current
        ? "moved"
        : choices.length
          ? "split"
          : !active
            ? "ended"
            : null;
    const fingerprint = sha(
      JSON.stringify([active, change, choices.map((x) => [x.id, x.pet])]),
    );
    return {
      row: f,
      fingerprint,
      subject: {
        id,
        kind: f.kind,
        pet: f.pet,
        active,
        following: true,
        change,
        choices,
      },
    };
  }
  if (pet)
    return {
      items: cards
        .filter((r) => r.pet === pet)
        .map((r) => ({ ...card(r, owner!), change: null, choices: [] })),
      changes: [],
    };
  const changes = follows.map(describe);
  return { items: changes.map((x) => x.subject), changes };
}
export async function syncAquaticFollows(sql: SQL, now: number) {
  // Cancel unserved turtle intentions when the exact objects change. Never
  // remove earlier proof for a completed job. Fish plans are version-specific.
  await sql(`delete from meal_witnesses w using slots s,aquatic_public_rooms r
 where w.slot=s.id and s.pet=r.pet and not exists(select from jobs j where j.slot=s.id and j.state='served')
 and not exists(select from aquatic_current a where a.pet=r.pet and a.kind='turtle'
   and a.approved_ms<=w.joined_ms and a.binding_id=s.plan_id)`);
  await sql(
    `delete from watch_tickets w using aquatic_public_rooms r where w.pet=r.pet and not r.active`,
  );
  const { changes } = await subjects(sql);
  for (const { row, subject, fingerprint } of changes) {
    if (row.fingerprint === fingerprint) continue;
    await sql(
      "update aquatic_follows set fingerprint=$3,suspended=not $4 where user_id=$1 and subject_id=$2",
      [row.user_id, subject.id, fingerprint, subject.active],
    );
    if (subject.change)
      await stageNotice(
        sql,
        row.user_id,
        subject.change === "ended" ? "aquatic.ended" : "aquatic.changed",
        uuid(),
        now,
      );
  }
}
function fishPlan(r: Row, now: number) {
  const due = Number(r.due_ms),
    state = r.reviewed
      ? "group_observed"
      : due <= now
        ? "unknown"
        : !r.current
          ? "cancelled"
          : r.eligible
            ? "planned"
            : "paused";
  return {
    id: r.id,
    due_ms: due,
    participants: r.participants,
    joined: r.joined,
    can_join: state === "planned" && !r.joined,
    state,
    group_observation: true,
    receipt_id: r.joined && r.reviewed ? r.id : null,
  };
}
export async function fishPlans(
  c: Context,
  pet: string | null,
  plan: string | null,
) {
  const rows = await c.sql(
    `with schedule as (select * from gh_fish_meals($1)), mine as (
  select * from aquatic_watches where user_id=$2 and joined_ms<=$1
 )
 select coalesce(s.id,w.plan) id,coalesce(s.due_ms,w.due_ms) due_ms,s.eligible,s.id is not null as current,
 w.plan is not null joined,r.plan is not null reviewed,
 (select count(*)::int from aquatic_watches z where z.plan=coalesce(s.id,w.plan) and z.joined_ms<=$1) participants
 from schedule s full join mine w on w.plan=s.id
 left join aquatic_meal_reviews r on r.plan=coalesce(s.id,w.plan) and r.reviewed_ms<=$1
 where ($3::text is null or coalesce(s.pet,w.pet)=$3) and ($4::text is null or coalesce(s.id,w.plan)=$4)
 order by due_ms desc limit 100`,
    [c.now, c.user!.id, pet, plan],
  );
  return rows.map((r) => fishPlan(r, c.now));
}
export async function joinFish(c: Context, id: string) {
  const [r] = await fishPlans(c, null, id);
  if (!r) deny(404, "NOT_FOUND");
  if (r.joined) return r;
  if (!r.can_join) deny(409, "MEAL_OBSERVE_ONLY");
  await c.sql(
    `insert into aquatic_watches(plan,user_id,pet,due_ms,joined_ms,simulation)
 select id,$1,pet,due_ms,$2,simulation from gh_fish_meals($2) where id=$3 and eligible and due_ms>$2 on conflict do nothing`,
    [c.user!.id, c.now, id],
  );
  return (await fishPlans(c, null, id))[0];
}
// This is a reviewed observation, not a delivery, a video or individual proof.
export async function fishReceipts(c: Context, token?: string) {
  const rows = await c.sql(
    `select r.plan,r.pet,r.observed_ms,r.simulation,
 (select count(*)::int from aquatic_watches x where x.plan=r.plan and x.joined_ms<r.due_ms) participants
 from aquatic_meal_reviews r join aquatic_watches w on w.plan=r.plan and w.pet=r.pet
   and w.due_ms=r.due_ms and w.joined_ms<r.due_ms
 join users u on u.id=w.user_id and u.deletion_ms is null
 where r.reviewed_ms<=$1 and (($2::text is null and w.user_id=$3) or exists(
   select from aquatic_receipt_links l where l.plan=w.plan and l.user_id=w.user_id and l.token=$2))
 order by r.observed_ms desc`,
    [c.now, token ?? null, c.user?.id ?? null],
  );
  return rows.map((r) => ({
    id: r.plan,
    pet: r.pet,
    kind: "group_observation",
    media: {},
    sponsors: [],
    messages: [],
    participants: r.participants,
    aquatic: {
      kind: "fish_group",
      active: false,
      observed_ms: Number(r.observed_ms),
      simulation: r.simulation,
    },
  }));
}
export async function shareFish(c: Context, id: string) {
  const token = nonce();
  const result = await c.sql(
    `insert into aquatic_receipt_links(token,user_id,plan)
 select $1,w.user_id,w.plan from aquatic_watches w join aquatic_meal_reviews r on r.plan=w.plan and r.pet=w.pet and r.due_ms=w.due_ms
 where w.plan=$2 and w.user_id=$3 and w.joined_ms<r.due_ms and r.reviewed_ms<=$4 returning token`,
    [token, id, c.user!.id, c.now],
  );
  if (!result.length) deny(404, "NOT_FOUND");
  return { token, path: "/share/" + token };
}
export async function aquaticCompanion(op: Op, c: Context) {
  const {
    sql,
    now,
    params: { id },
    user,
    body: b,
  } = c;
  // These operations predate stable subjects. Guard direct calls from older
  // clients too, leaving historical reads and explicit revocations intact.
  if (["pat", "capture", "visitStart", "visitFinish", "say"].includes(op)) {
    const [room] = await sql(
      `select r.active from aquatic_public_rooms r join pets p on p.id=r.pet
      where ${op === "say" ? "p.habitat" : "p.id"}=$1`,
      [id],
    );
    if (room && !room.active) deny(409, "PET_UNAVAILABLE");
    return;
  }
  if (op === "fishMealDesk" || op === "reviewFishMeal") {
    if (!["admin", "keeper", "vet"].includes(c.staff?.actor))
      deny(403, "FORBIDDEN");
  }
  switch (op) {
    case "fishMealDesk": {
      const items = await sql(
        `select a.id,a.due_ms::float8,a.eligible,r.plan is not null reviewed
   from gh_fish_meals($1) a left join aquatic_meal_reviews r on r.plan=a.id
   where a.tank=$2 and a.due_ms<=$1 order by a.due_ms desc`,
        [now, id],
      );
      return { as_of_ms: now, items };
    }
    case "reviewFishMeal": {
      const actor = c.staff!.actor;
      const [prior] = await sql(
        "select * from aquatic_meal_reviews where request_id=$1 or evidence_ref=$2 or plan=$3",
        [b.request_id, b.evidence_ref, id],
      );
      if (prior) {
        if (
          prior.plan === id &&
          prior.actor === actor &&
          prior.request_id === b.request_id &&
          prior.evidence_ref === b.evidence_ref &&
          Number(prior.observed_ms) === b.observed_ms
        )
          return ok;
        deny(409, "FISH_REVIEW_CONFLICT");
      }
      const meal = await one(
        sql,
        "select * from gh_fish_meals($1) where id=$2",
        [now, id],
      );
      const due = Number(meal.due_ms);
      if (
        !meal.eligible ||
        b.observed_ms < due ||
        b.observed_ms >= due + 1800000 ||
        b.observed_ms > now
      )
        deny(409, "FISH_REVIEW_TIME");
      await sql(
        `insert into aquatic_meal_reviews(plan,pet,authorization_id,due_ms,observed_ms,reviewed_ms,actor,evidence_ref,request_id,simulation)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id,
          meal.pet,
          meal.authorization_id,
          due,
          b.observed_ms,
          now,
          actor,
          b.evidence_ref,
          b.request_id,
          meal.simulation,
        ],
      );
      await log(
        sql,
        actor,
        "fish.meal_review",
        id,
        { observed_ms: b.observed_ms },
        now,
      );
      for (const w of await sql(
        "select user_id from aquatic_watches where plan=$1 and joined_ms<$2",
        [id, due],
      ))
        await stageNotice(
          sql,
          w.user_id,
          "aquatic.observed",
          id,
          now,
          meal.pet,
        );
      return ok;
    }
    case "aquaticSubjects":
    case "aquaticFollows": {
      if (op === "aquaticSubjects")
        await one(sql, "select 1 from pets where id=$1", [id]);
      return {
        items: (
          await subjects(
            sql,
            user!.id,
            op === "aquaticSubjects" ? id : undefined,
          )
        ).items,
      };
    }
    case "setAquaticFollow": {
      if (!b.following) {
        await sql(
          "delete from aquatic_follows where user_id=$1 and subject_id=$2 and pet=$3",
          [user!.id, id, b.pet],
        );
        return ok;
      }
      const r = await one(
        sql,
        "select * from aquatic_subjects where id=$1 and pet=$2",
        [id, b.pet],
      );
      await sql(
        `insert into aquatic_follows(user_id,subject_id,pet,kind,joined_ms,fingerprint)
    values($1,$2,$3,$4,$5,'') on conflict(user_id,subject_id) do update set
    pet=excluded.pet,suspended=false,joined_ms=case when aquatic_follows.pet=excluded.pet and not aquatic_follows.suspended then aquatic_follows.joined_ms else excluded.joined_ms end`,
        [user!.id, id, b.pet, r.kind, now],
      );
      const bind = (await subjects(sql, user!.id)).changes.find(
        (f) => f.subject.id === id,
      )!;
      await sql(
        "update aquatic_follows set fingerprint=$3 where user_id=$1 and subject_id=$2",
        [user!.id, id, bind.fingerprint],
      );
      return ok;
    }
    case "revokeReceiptShare": {
      await sql("delete from share_links where user_id=$1 and receipt=$2", [
        user!.id,
        id,
      ]);
      await sql(
        "delete from aquatic_receipt_links where user_id=$1 and plan=$2",
        [user!.id, id],
      );
      return ok;
    }
  }
}
