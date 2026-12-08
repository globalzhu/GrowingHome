import type { Op } from "../../packages/contracts/registry";
import type { SQL, Row } from "./db";
import { one, ok, deny, uuid, type Context } from "./base";
import { voiceFlags } from "./voice";
import { recordGrowth } from "./growth";

export function textFlags(body: string) {
  const flags = voiceFlags(body);
  if (
    /@|\b\d{5,}|[\u0000-\u001f]|\S+\.[a-z]{2,}\b/i.test(body.normalize("NFKC"))
  )
    flags.push("LINK_OR_IDENTIFIER");
  return flags;
}
export async function publishChat(sql: SQL, msg: Row, now: number) {
  if (msg.state === "published")
    await recordGrowth(sql, msg.owner_id, msg.pet, "chat", now, msg.id);
  // Never broadcast the message itself. Each member's feed has its own block list.
  await sql(
    "insert into event_outbox(channel,kind,detail,ts) select 'habitat:'||habitat,'chat.changed',jsonb_build_object('pet',id),$2 from pets where id=$1",
    [msg.pet, now],
  );
}
export async function roomChat(op: Op, c: Context) {
  const {
    sql,
    user: u,
    params: { id },
    body: b,
    now,
  } = c;
  if (op === "roomMessages" || op === "say") {
    const p = await one(
      sql,
      "select id,health,maintenance from pets where habitat=$1",
      [id],
    );
    if (op === "say" && p.maintenance) deny(409, "HABITAT_MAINTENANCE");
    if (op === "say" && p.health === "departed") deny(409, "PET_UNAVAILABLE");
    if (op === "roomMessages")
      return {
        items: await sql(
          "select c.id,c.body,c.ts,u.nickname,(c.owner_id=$2) as mine from visible_contributions c join users u on u.id=c.owner_id where c.pet=$1 and c.channel='chat' and c.state='published' and not exists(select 1 from community_blocks h where h.viewer=$2 and h.hidden=c.owner_id) order by c.ts desc,c.id desc limit 40",
          [p.id, u!.id],
        ),
      };
    if (
      (
        await sql(
          "select id from contributions where owner_id=$1 and channel='chat' and ts>$2 limit 1",
          [u!.id, now - 5000],
        )
      ).length
    )
      deny(429, "CHAT_SLOW_MODE", { retry_after: 5 });
    const state = textFlags(b.body).length ? "pending" : "published";
    const msg = await one(
      sql,
      "insert into contributions(id,owner_id,pet,channel,parent,body,state,ts) values($1,$2,$3,'chat',null,$4,$5,$6) returning id,state,owner_id,pet",
      [uuid(), u!.id, p.id, b.body, state, now],
    );
    if (state === "published") await publishChat(sql, msg, now);
    return { id: msg.id, state };
  }
  if (op === "blockedAuthors")
    return {
      items: await sql(
        "select u.id,u.nickname from users u join hidden_authors h on h.author=u.id where h.user_id=$1",
        [u!.id],
      ),
    };
  if (op === "unblockAuthor") {
    await sql("delete from hidden_authors where user_id=$1 and author=$2", [
      u!.id,
      id,
    ]);
    return ok;
  }
}
