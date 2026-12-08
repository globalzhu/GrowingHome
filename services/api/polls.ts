import { deny, notice, ok, one, sha, uuid, type Context } from "./base";
import type { Row, SQL } from "./db";
import type { Op } from "../../packages/contracts/registry";
import { textFlags } from "./room-chat";

// A family can change between scheduling, opening, sending a push and voting.
const active = `a.active and not u.guest and u.deletion_ms is null`;
const reminderKind =
  "case when p.ends_ms>$1 then 'poll.opened' else 'poll.closed' end";
export async function dispatchPolls(sql: SQL, now: number, only?: string) {
  const recipients = await sql(
    `select a.user_id,p.id,p.pet,${reminderKind} as kind
       from polls p join adoptions a on a.pet=p.pet join users u on u.id=a.user_id
       where ${active} and p.kind in ('naming','birthday') and p.cancelled_ms is null and p.starts_ms<=$1 and a.started<p.ends_ms
         and ($2::text is null or p.id=$2)
         and (p.ends_ms<=$1 or not exists(select 1 from poll_votes where poll=p.id and user_id=u.id))
         and not exists(select 1 from notices n where n.user_id=u.id and n.kind=${reminderKind} and n.event_key=p.id)
       order by (p.ends_ms>$1) desc,p.ends_ms desc,p.id,a.user_id limit 100`,
    [now, only ?? null],
  );
  for (const r of recipients)
    await notice(sql, r.user_id, r.kind, r.id, now, r.pet);
}
export async function pollDeliveryActive(
  sql: SQL,
  user: string,
  kind: string,
  ref: string,
  now: number,
) {
  const [row] = await sql(
    `select 1 from polls p join adoptions a on a.pet=p.pet join users u on u.id=a.user_id
     where ${active} and p.kind in ('naming','birthday') and u.id=$1 and p.id=$2 and p.cancelled_ms is null and p.starts_ms<=$3
       and a.started<p.ends_ms and (($4='poll.closed' and p.ends_ms<=$3) or
         ($4='poll.opened' and p.ends_ms>$3 and not exists(select 1 from poll_votes where poll=p.id and user_id=u.id)))`,
    [user, ref, now, kind],
  );
  return !!row;
}
async function member(sql: SQL, pet: string, user: string) {
  await one(
    sql,
    `select a.pet from adoptions a join users u on u.id=a.user_id where a.pet=$1 and a.user_id=$2 and ${active}`,
    [pet, user],
  );
}
function present(p: Row, now: number, staff: boolean) {
  const status =
    p.cancelled_ms != null
      ? "cancelled"
      : now < p.starts_ms
        ? "upcoming"
        : now < p.ends_ms
          ? "open"
          : "closed";
  const choices = p.options as {
    choice: number;
    label: string;
    votes: number | null;
  }[];
  const outcome: Row = {};
  if (status === "closed") {
    const top = Math.max(...choices.map((x) => x.votes ?? 0));
    outcome.total = choices.reduce((n, x) => n + (x.votes ?? 0), 0);
    outcome.winners =
      top === 0
        ? []
        : choices.filter((x) => x.votes === top).map((x) => x.choice);
  }
  return {
    id: p.id,
    pet: p.pet,
    kind: p.kind,
    title: p.title,
    starts_ms: p.starts_ms,
    ends_ms: p.ends_ms,
    now_ms: now,
    status,
    ...(staff ? { actor: p.actor } : { mine: p.mine }),
    options: choices.map(({ choice, label, votes }) =>
      status === "closed" ? { choice, label, votes } : { choice, label },
    ),
    ...outcome,
  };
}
async function read(
  sql: SQL,
  now: number,
  user: string | null,
  pet?: string,
  id?: string,
) {
  // Vote identities and provisional counts never leave the database.
  const rows = await sql(
    `select p.id,p.pet,p.kind,p.title,p.actor,p.starts_ms::float8,p.ends_ms::float8,p.cancelled_ms,
       (select choice from poll_votes v where v.poll=p.id and v.user_id=$1) as mine,
       (select json_agg(json_build_object('choice',o.choice,'label',o.label,'votes',
          case when p.cancelled_ms is null and p.ends_ms<=$4 then
          (select count(*)::int from poll_votes v where v.poll=o.poll and v.choice=o.choice) end) order by o.choice)
        from poll_options o where o.poll=p.id) as options
     from polls p where (p.kind<>'wish' or ($3::text is not null and $1::text is not null and p.ends_ms<=$4))
       and ($2::text is null or p.pet=$2) and ($3::text is null or p.id=$3)
     order by case when p.cancelled_ms is not null then 3 when p.ends_ms<=$4 then 2 when p.starts_ms>$4 then 1 else 0 end,
       case when p.starts_ms>$4 then p.starts_ms else p.ends_ms end *(case when p.ends_ms<=$4 then -1 else 1 end),p.id`,
    [user, pet ?? null, id ?? null, now],
  );
  return rows.map((p) => present(p, now, user === null));
}
export async function polls(op: Op, c: Context) {
  const {
    sql,
    user,
    body: b,
    params: { id },
    now,
  } = c;
  if (op === "pollDesk") {
    const list = await read(sql, now, null);
    return {
      items: (
        await sql(
          "select id,name from pets where health<>'departed' order by name,id",
        )
      ).map((p) => ({ ...p, polls: list.filter((r) => r.pet === p.id) })),
    };
  }
  if (op === "createPoll") {
    if (b.kind === "wish") deny(410, "COMPANION_COMMERCE_RETIRED");
    if (
      (await one(sql, "select health from pets where id=$1", [id])).health ===
      "departed"
    )
      deny(409, "PET_UNAVAILABLE");
    const hash = sha(JSON.stringify(b));
    const [existing] = await sql(
      "select id,request_hash from polls where pet=$1 and request_id=$2",
      [id, b.request_id],
    );
    if (existing) {
      if (existing.request_hash !== hash) deny(409, "POLL_REQUEST_REUSED");
      return (await read(sql, now, null, id, existing.id))[0];
    }
    const start = b.starts_ms ?? now;
    if (start < now || b.ends_ms <= start) deny(422, "POLL_WINDOW_INVALID");
    const options: string[] = b.options;
    const canonical = (s: string) =>
      s
        .normalize("NFKC")
        .replace(/[\u200b-\u200f\ufeff]/g, "")
        .replace(/\s+/gu, " ")
        .trim()
        .toLowerCase();
    if ([b.title, ...options].some((s) => !canonical(s) || textFlags(s).length))
      deny(422, "REVIEW_OFFICIAL_TEXT");
    if (new Set(options.map(canonical)).size !== options.length)
      deny(422, "POLL_OPTIONS_DUPLICATE");
    const poll = uuid();
    await sql(
      `insert into polls(id,pet,kind,title,starts_ms,ends_ms,created_ms,actor,request_id,request_hash)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        poll,
        id,
        b.kind,
        b.title,
        start,
        b.ends_ms,
        now,
        c.staff!.actor,
        b.request_id,
        hash,
      ],
    );
    for (const [index, label] of options.entries())
      await sql(
        "insert into poll_options(poll,choice,label) values($1,$2,$3)",
        [poll, index, label],
      );
    if (start === now) await dispatchPolls(sql, now, poll);
    return (await read(sql, now, null, id, poll))[0];
  }
  if (op === "cancelPoll") {
    const p = await one(
      sql,
      "select kind,ends_ms,cancelled_ms from polls where id=$1",
      [id],
    );
    if (p.kind === "wish") deny(410, "COMPANION_COMMERCE_RETIRED");
    if (p.cancelled_ms != null) return ok;
    if (Number(p.ends_ms) <= now) deny(409, "POLL_ENDED");
    await sql("update polls set cancelled_ms=$2 where id=$1", [id, now]);
    return ok;
  }
  if (op === "pollList") {
    await member(sql, id, user!.id);
    return { items: await read(sql, now, user!.id, id) };
  }
  if (op !== "pollDetail" && op !== "castVote") return;
  const p = await one(
    sql,
    "select pet,kind,starts_ms,ends_ms,cancelled_ms from polls where id=$1",
    [id],
  );
  await member(sql, p.pet, user!.id);
  // Historical results are available only to a current member who already
  // holds their exact reference. Never reopen an archived activity.
  if (p.kind === "wish" && (op === "castVote" || now < Number(p.ends_ms)))
    deny(410, "COMPANION_COMMERCE_RETIRED");
  if (op === "castVote") {
    if (p.cancelled_ms != null) deny(409, "POLL_CANCELLED");
    if (now < Number(p.starts_ms)) deny(409, "POLL_NOT_OPEN");
    if (now >= Number(p.ends_ms)) deny(409, "POLL_ENDED");
    if (
      !(
        await sql("select 1 from poll_options where poll=$1 and choice=$2", [
          id,
          b.choice,
        ])
      ).length
    )
      deny(422, "POLL_CHOICE_INVALID");
    // A retried request for the same choice is safe. Re-adoption cannot grant another vote.
    const [cast] = await sql(
      "insert into poll_votes(poll,user_id,choice,cast_ms) values($1,$2,$3,$4) on conflict(poll,user_id) do nothing returning choice",
      [id, user!.id, b.choice, now],
    );
    if (
      !cast &&
      (
        await one(
          sql,
          "select choice from poll_votes where poll=$1 and user_id=$2",
          [id, user!.id],
        )
      ).choice !== b.choice
    )
      deny(409, "POLL_ALREADY_VOTED");
  }
  return (await read(sql, now, user!.id, p.pet, id))[0];
}
