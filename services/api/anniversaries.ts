import type { Op } from "../../packages/contracts/registry";
import { DAY, day, deny, notice, one, uuid, type Context } from "./base";
import type { SQL } from "./db";

// Follow the same UTC calendar as diaries and daily progress. Annual events
// require an exact month/day match. An unknown date never becomes an event.
export async function dispatchAnniversaries(sql: SQL, now: number) {
  const today = day(now);
  const due = await sql(
    `select a.user_id,a.pet,a.certificate,e.kind,e.source_day
       from active_anniversary_periods a
       cross join lateral (values ('adoption',a.adopted),('birthday',a.birthday),('arrival',a.arrival)) e(kind,source_day)
       where a.started<=$3 and e.source_day is not null and
         ((e.kind='adoption' and e.source_day=$2) or
          (e.kind<>'adoption' and e.source_day<$1 and right(e.source_day,5)=right($1,5)))
       and not exists(select 1 from anniversary_cards c
         where c.user_id=a.user_id and c.pet=a.pet and c.kind=e.kind and c.day=$1)
       order by a.user_id,a.pet,e.kind limit 100`,
    [today, day(now - 100 * DAY), now],
  );
  for (const row of due) {
    const years =
      row.kind === "adoption"
        ? null
        : Number(today.slice(0, 4)) - Number(row.source_day.slice(0, 4));
    const [card] = await sql(
      `insert into anniversary_cards(id,user_id,pet,certificate,kind,day,source_day,years,created_ms)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing returning id`,
      [
        uuid(),
        row.user_id,
        row.pet,
        row.certificate,
        row.kind,
        today,
        row.source_day,
        years,
        now,
      ],
    );
    if (card)
      await notice(
        sql,
        row.user_id,
        "anniversary." + row.kind,
        card.id,
        now,
        row.pet,
      );
  }
}

export async function anniversaryDeliveryActive(
  sql: SQL,
  user: string,
  kind: string,
  ref: string,
  now: number,
) {
  const [match] = await sql(
    `select 1 from anniversary_cards c join active_anniversary_periods a
      on a.certificate=c.certificate and a.user_id=c.user_id and a.pet=c.pet
      where c.user_id=$1 and c.id=$2 and 'anniversary.'||c.kind=$3 and c.day=$4
       and c.created_ms<=$5 and a.started<=$5 and c.source_day=
       case c.kind when 'adoption' then a.adopted when 'arrival' then a.arrival else a.birthday end`,
    [user, ref, kind, day(now), now],
  );
  return !!match;
}

async function dates(sql: SQL, pet: string, now: number) {
  const row = await one(
    sql,
    `select to_char(b.birthday,'YYYY-MM-DD') birthday,
       to_char(to_timestamp(m.at_ms / 1000.0) at time zone 'UTC','YYYY-MM-DD') arrival
     from pets p left join resident_birthdays b on b.pet=p.id
     left join resident_milestones m on m.pet=p.id and m.kind='arrival'
     where p.id=$1`,
    [pet],
  );
  return { birthday: row.birthday, arrival: row.arrival, today: day(now) };
}

// A member keeps their previously issued cards after an adoption ends. Neither
// the adoption certificate nor any other family member's identity is exposed.
const cards = `select c.id,c.pet,p.name,c.kind,c.day,c.years from anniversary_cards c
 join pets p on p.id=c.pet join users u on u.id=c.user_id
 where c.user_id=$1 and u.deletion_ms is null and not u.guest`;

export async function anniversaries(op: Op, c: Context) {
  const {
    sql,
    now,
    params: { id },
  } = c;
  if (op === "anniversaryCard")
    return one(sql, cards + " and c.id=$2", [c.user!.id, id]);
  if (op === "anniversaries") {
    await one(sql, "select id from pets where id=$1", [id]);
    return {
      items: await sql(
        cards + " and c.pet=$2 order by c.day desc,c.kind,c.id",
        [c.user!.id, id],
      ),
    };
  }
  if (op === "anniversaryDates") return dates(sql, id, now);
  if (op !== "setResidentBirthday") return;
  const current = await dates(sql, id, now),
    birthday = c.body.birthday;
  if (birthday == null) {
    await sql("delete from resident_birthdays where pet=$1", [id]);
  } else {
    if (
      birthday > current.today ||
      (current.arrival && birthday > current.arrival)
    )
      deny(422, "INVALID_RESIDENT_BIRTHDAY");
    await sql(
      `insert into resident_birthdays(pet,birthday,recorded_by,recorded_ms) values($1,$2,$3,$4)
       on conflict(pet) do update set birthday=excluded.birthday,recorded_by=excluded.recorded_by,
        recorded_ms=excluded.recorded_ms where resident_birthdays.birthday<>excluded.birthday`,
      [id, birthday, c.staff!.actor, now],
    );
  }
  return { ...current, birthday };
}
