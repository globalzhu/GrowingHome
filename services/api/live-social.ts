import { z } from "zod";
import { deny, sha, uuid, type Runtime } from "./base";
import type { SQL } from "./db";
import { textFlags } from "./room-chat";
import { activeProfiles } from "./trial-people";
import { currentBroadcast, publishedUnitCamera } from "./unit-live";

const identifier = z.uuid().toLowerCase();
const visit = { pet: z.string().min(1).max(40), channel: identifier, visit: identifier };
const action = { ...visit, request: identifier };
const message = z.string().trim().min(1).max(240).refine((value) => {
  const visible = value.replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  return Array.from(value).length <= 120 && !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)
    && !textFlags(visible).length;
});
const input = z.discriminatedUnion("kind", [
  z.strictObject({ ...visit, kind: z.literal("watch") }),
  z.strictObject({ ...visit, kind: z.literal("leave") }),
  z.strictObject({ ...action, kind: z.literal("text"), text: message, replyTo: identifier.optional() }),
  z.strictObject({ ...action, kind: z.literal("gift"), gift: z.enum(["flower", "fish", "bone", "ball", "star", "crown"]) }),
  z.strictObject({ ...action, kind: z.literal("heart") }),
]);

type Person = { id: string; nickname: string; host: boolean };
type Event = {
  id: string;
  kind: "text" | "gift" | "heart";
  author: string;
  reply?: string;
  text?: string;
  gift?: string;
  at: number;
};
type Room = {
  visits: Map<string, { visit: string; at: number }>;
  departed: Map<string, number>;
  requests: Map<string, { signature: string; at: number }>;
  cooldowns: Map<string, number>;
  items: Event[];
  hearts: number;
};

// The camera buffer owns the broadcast lifetime. No conversation, presence or
// gift records are written to the database, media archive or device queues.
const rooms = new WeakMap<object, Room>();
function roomFor(broadcast: object, now: number) {
  let room = rooms.get(broadcast);
  if (!room) {
    room = {
      visits: new Map(), departed: new Map(), requests: new Map(),
      cooldowns: new Map(), items: [], hearts: 0,
    };
    rooms.set(broadcast, room);
  }
  for (const [sid, presence] of room.visits)
    if (presence.at <= now - 12_000) room.visits.delete(sid);
  for (const [key, at] of room.departed)
    if (at <= now - 60_000) room.departed.delete(key);
  for (const [key, until] of room.cooldowns)
    if (until <= now) room.cooldowns.delete(key);
  for (const [key, request] of room.requests) {
    if (request.at > now - 5 * 60_000) break;
    room.requests.delete(key);
  }
  room.items = room.items.filter(item => item.at > now - 5 * 60_000);
  return room;
}

function depart(room: Room, sid: string, visit: string, now: number) {
  if (room.visits.get(sid)?.visit === visit) room.visits.delete(sid);
  // A late heartbeat must not put a closed room back in the viewer list.
  const key = sid + ":" + visit;
  if (room.departed.size >= 4096) room.departed.delete(room.departed.keys().next().value!);
  room.departed.set(key, now);
}

function publish(
  room: Room, now: number, author: string, people: Map<string, Person>,
  cmd: Extract<z.infer<typeof input>, { request: string }>,
) {
  const key = author + ":" + cmd.request;
  const signature = sha(JSON.stringify(cmd));
  const prior = room.requests.get(key);
  if (prior) {
    if (prior.signature !== signature) deny(409, "REQUEST_CONFLICT");
    return;
  }

  // Limit per account regardless of device, visit or chat window turnover.
  const bucket = author + ":" + cmd.kind;
  if (room.cooldowns.has(bucket) || room.cooldowns.size >= 4096) deny(429, "SLOW_DOWN");
  const event: Event = { id: uuid(), kind: cmd.kind, author, at: now };
  if (cmd.kind === "text") {
    event.text = cmd.text;
    if (cmd.replyTo) {
      const reply = room.items.find(e => e.id === cmd.replyTo);
      if (!reply || !people.has(reply.author)) deny(409, "REPLY_GONE");
      event.reply = reply.author;
    }
  }
  if (cmd.kind === "gift") event.gift = cmd.gift;
  if (cmd.kind === "heart") room.hearts++;
  room.items.push(event);
  // Keep rapid hearts from pushing the conversation off-screen.
  if (cmd.kind === "heart" && room.items.filter(e => e.kind === "heart").length > 6)
    room.items.splice(room.items.findIndex(e => e.kind === "heart"), 1);
  room.items = room.items.slice(-30);
  room.cooldowns.set(bucket, now + { text: 1000, gift: 800, heart: 200 }[cmd.kind]);
  if (room.requests.size >= 4096) room.requests.delete(room.requests.keys().next().value!);
  room.requests.set(key, { signature, at: now });
}

export async function liveSocial(
  sql: SQL, env: Runtime, user: { id: string; user_id: string }, body: unknown,
) {
  const cmd = input.parse(body);
  const [camera] = await sql<{ kit_id: string }>(
    `select kit_id from (${publishedUnitCamera}) c where c.channel=$2`,
    [cmd.pet, cmd.channel],
  );
  const broadcast = currentBroadcast(env, cmd.channel);
  if (!camera || !broadcast) deny(409, "LIVE_CHANGED");
  const now = env.now(), sid = user.id;
  const room = roomFor(broadcast, now);
  if (cmd.kind !== "leave" && room.departed.has(sid + ":" + cmd.visit))
    deny(409, "LIVE_CHANGED");

  // Resolve current visibility and roles afresh, including authors who left.
  // Account names, auth/session identifiers and private media never go on the wire.
  const rows = await sql<Person & { sid: string | null; username: string; muted: boolean }>(
    `select p.id,p.nickname,a.username,s.id sid,
       exists(select 1 from gh_unit_live_pages m join gh_trial_pets t on t.id=m.pet_id
              where m.kit_id=$1 and t.published and t.adopter=p.id) host,
       exists(select 1 from community_mutes where user_id=p.user_id and until_ms>$2) muted
     from (${activeProfiles}) p join gh_app_accounts a using(user_id)
     left join sessions s on s.user_id=p.user_id and s.access_until>$2 and s.id=any($3::text[])
     where (s.id is not null or p.id=any($4::text[]))
       and not exists(select 1 from community_blocks where viewer=$5 and hidden=p.user_id)`,
    [camera.kit_id, now, [sid, ...room.visits.keys()],
     room.items.flatMap(item => item.reply ? [item.author, item.reply] : [item.author]), user.user_id],
  );
  const people = new Map<string, Person>(), online = new Map<string, Person>();
  for (const row of rows) {
    const normalized = row.nickname.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
    const nickname = textFlags(normalized).length || normalized.toLowerCase().includes(row.username.toLowerCase())
      ? "观众·" + row.id.slice(0, 6) : row.nickname;
    const person = { id: row.id, nickname, host: row.host };
    people.set(row.id, person);
    if (row.sid) online.set(row.sid, person);
  }
  const me = online.get(sid) ?? deny(401, "SIGN_IN");
  const previous = room.visits.get(sid);
  if (cmd.kind === "leave") depart(room, sid, cmd.visit, now);
  else {
    if (!previous && room.visits.size >= 1024) deny(429, "SLOW_DOWN");
    if (cmd.kind !== "watch") {
      if (rows.some(p => p.id === me.id && p.muted)) deny(403, "MUTED");
      publish(room, now, me.id, people, cmd);
    }
    if (previous && previous.visit !== cmd.visit) depart(room, sid, previous.visit, now);
    room.visits.set(sid, { visit: cmd.visit, at: now });
  }
  const viewers = new Map<string, Person>();
  for (const session of room.visits.keys()) {
    const person = online.get(session);
    if (person) viewers.set(person.id, person);
  }
  const messages = room.items.flatMap(({ author, reply, at, ...item }) => {
    const person = people.get(author);
    return person ? [{ ...item, author: person, reply: reply ? people.get(reply) : undefined }] : [];
  });
  return {
    me, messages, hearts: room.hearts, viewers: viewers.size,
    audience: [...viewers.values()].slice(-12).reverse(),
  };
}
