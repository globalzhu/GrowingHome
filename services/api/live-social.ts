import { z } from "zod";
import { deny, sha, uuid, type Runtime } from "./base";
import type { SQL } from "./db";
import { textFlags } from "./room-chat";
import { activeProfiles } from "./trial-people";
import { trialPetMark } from "./mobile-trial";
import { currentBroadcast, liveChannels, publishedUnitCamera } from "./unit-live";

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
  z.strictObject({ ...action, kind: z.literal("follow") }),
  z.strictObject({ ...action, kind: z.literal("unfollow") }),
]);

type Profile = {
  id: string;
  nickname: string;
  avatar: string | null;
  hosts: string[];
  subscription: string | null;
  muted: boolean;
};
type Activity = { id: string; author: string; at: number } & (
  { kind: "join" } | { kind: "follow"; subscription: string }
);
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
  activity: Activity[];
  lastSeen: Map<string, number>;
  hearts: number;
  gifts: number;
  scores: Map<string, number>;
};

// The camera buffer owns the broadcast lifetime. No conversation, presence or
// gift records are written to the database, media archive or device queues.
const rooms = new WeakMap<object, Room>();
function roomFor(broadcast: object, now: number) {
  let room = rooms.get(broadcast);
  if (!room) {
    room = {
      visits: new Map(), departed: new Map(), requests: new Map(),
      cooldowns: new Map(), items: [], activity: [], lastSeen: new Map(),
      hearts: 0, gifts: 0, scores: new Map(),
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
  for (const [author, at] of room.lastSeen)
    if (at <= now - 60_000) room.lastSeen.delete(author);
  room.items = room.items.filter(item => item.at > now - 5 * 60_000);
  room.activity = room.activity.filter(item => item.at > now - 12_000);
  return room;
}

function depart(room: Room, sid: string, visit: string, now: number) {
  if (room.visits.get(sid)?.visit === visit) room.visits.delete(sid);
  // A late heartbeat must not put a closed room back in the viewer list.
  const key = sid + ":" + visit;
  if (room.departed.size >= 4096) room.departed.delete(room.departed.keys().next().value!);
  room.departed.set(key, now);
}

type Command = Extract<z.infer<typeof input>, { request: string }>;
function publish(
  room: Room, now: number, author: string, people: Map<string, Profile>,
  cmd: Extract<Command, { kind: Event["kind"] }>,
) {
  const event: Event = { id: uuid(), kind: cmd.kind, author, at: now };
  if (cmd.kind === "text") {
    event.text = cmd.text;
    if (cmd.replyTo) {
      const reply = room.items.find(e => e.id === cmd.replyTo);
      if (!reply || !people.has(reply.author)) deny(409, "REPLY_GONE");
      event.reply = reply.author;
    }
  }
  // Count only accepted, deduplicated actions. Hearts and free gifts are each
  // one point per account for this broadcast, independent of chat retention.
  if (cmd.kind === "gift" || cmd.kind === "heart") {
    if (cmd.kind === "gift") {
      event.gift = cmd.gift;
      room.gifts++;
    } else room.hearts++;
    room.scores.set(author, (room.scores.get(author) ?? 0) + 1);
  }
  room.items.push(event);
  // Keep rapid hearts from pushing the conversation off-screen.
  if (cmd.kind === "heart" && room.items.filter(e => e.kind === "heart").length > 6)
    room.items.splice(room.items.findIndex(e => e.kind === "heart"), 1);
  room.items = room.items.slice(-30);
}

// Query the current sessions and visible authors in one batch, even when
// browsing multiple live rooms. Never expose login names or private avatars.
async function roster(
  sql: SQL, uid: string, now: number, sessions: string[], authors: string[] = [], kit?: string,
) {
  const people = new Map<string, Profile>(), online = new Map<string, Profile>();
  if (!sessions.length && !authors.length) return { people, online };
  const rows = await sql<Profile & { sid: string | null; username: string }>(
    `select p.id,p.nickname,p.avatar,a.username,s.id sid,
       array(select m.kit_id from gh_unit_live_pages m join gh_trial_pets t on t.id=m.pet_id
             where t.published and t.adopter=p.id) hosts,
       (select f.subscription from gh_unit_follows f where f.user_id=p.user_id and f.kit_id=$5) subscription,
       exists(select 1 from community_mutes where user_id=p.user_id and until_ms>$2) muted
     from (${activeProfiles}) p join gh_app_accounts a using(user_id)
     left join sessions s on s.user_id=p.user_id and s.access_until>$2 and s.id=any($3::text[])
     where (s.id is not null or p.id=any($4::text[]))
       and not exists(select 1 from community_blocks where viewer=$1 and hidden=p.user_id)`,
    [uid, now, sessions, authors, kit ?? null],
  );
  for (const row of rows) {
    const normalized = row.nickname.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
    const nickname = textFlags(normalized).length || normalized.toLowerCase().includes(row.username.toLowerCase())
      ? "观众·" + row.id.slice(0, 6) : row.nickname;
    const person = people.get(row.id) ?? {
      id: row.id, nickname, avatar: row.avatar, hosts: row.hosts, subscription: row.subscription, muted: row.muted,
    };
    people.set(row.id, person);
    if (row.sid) online.set(row.sid, person);
  }
  return { people, online };
}

function person(profile: Profile, kit: string) {
  return {
    id: profile.id, nickname: profile.nickname, host: profile.hosts.includes(kit),
    ...(profile.avatar && { avatar: profile.avatar }),
  };
}

function audience(online: Map<string, Profile>, sessions: string[], kit: string, limit: number) {
  const viewers = new Map<string, Profile>();
  for (const sid of sessions) {
    const viewer = online.get(sid);
    if (viewer) viewers.set(viewer.id, viewer);
  }
  return {
    viewers: viewers.size,
    audience: [...viewers.values()].slice(-limit).reverse().map(viewer => person(viewer, kit)),
  };
}

function contributions(room: Room | undefined, people: Map<string, Profile>, kit: string) {
  // Visibility is viewer-specific. Filter before selecting the three leaders
  // so blocked or withdrawn accounts neither leak nor displace visible users.
  const leaders = [...(room?.scores ?? [])]
    .filter(([id]) => people.has(id) && !people.get(id)!.muted)
    .sort((a, b) => b[1] - a[1]) // Stable ties retain first contribution order.
    .slice(0, 3)
    .map(([id, score]) => ({ person: person(people.get(id)!, kit), score }));
  return { hearts: room?.hearts ?? 0, gifts: room?.gifts ?? 0, leaders };
}

// Browsing the directory must neither join a room nor renew anyone's heartbeat.
export async function liveDirectory(sql: SQL, env: Runtime, uid: string) {
  const channels = await liveChannels(sql, env, uid);
  const now = env.now();
  const list = channels.map(({ kit, unit, title, following, pets, broadcast }) => {
    const room = rooms.get(broadcast);
    const sessions = room ? [...room.visits].filter(([, v]) => v.at > now - 12_000).map(([sid]) => sid) : [];
    return { kit, unit, title, following, pets, sessions, room };
  });
  const { online, people } = await roster(sql, uid, now, list.flatMap(x => x.sessions),
    [...new Set(list.flatMap(x => x.room ? [...x.room.scores.keys()] : []))]);
  return { rooms: list.map(({ kit, unit, title, following, pets, sessions, room }) =>
    ({ unit, title, following, pets, ...contributions(room, people, kit), ...audience(online, sessions, kit, 3) })) };
}

async function send(
  sql: SQL, uid: string, room: Room, now: number, me: Profile, people: Map<string, Profile>,
  cmd: Command, camera: { kit: string; title: string },
) {
  const key = me.id + ":" + cmd.request;
  const marking = cmd.kind === "follow" || cmd.kind === "unfollow";
  // A retry via a different page of this unit is the same subscription.
  const signature = sha(JSON.stringify(marking ? [camera.kit, cmd.kind] : cmd));
  const prior = room.requests.get(key);
  if (prior) {
    if (prior.signature !== signature) deny(409, "REQUEST_CONFLICT");
    return;
  }
  if (me.muted && cmd.kind !== "unfollow") deny(403, "MUTED");
  // Limit per account regardless of device, visit or chat window turnover.
  const bucket = me.id + ":" + cmd.kind;
  const changed = !marking || Boolean(me.subscription) !== (cmd.kind === "follow");
  let added: string | null | undefined;
  if (changed) {
    if (room.cooldowns.has(bucket) || room.cooldowns.size >= 4096) deny(429, "SLOW_DOWN");
    if (marking) {
      added = await trialPetMark(sql, uid, cmd.pet, camera.title, cmd.kind, now, camera);
      me.subscription = added ?? null;
      room.activity = room.activity.filter(x => x.kind !== "follow" || x.author !== me.id);
    } else publish(room, now, me.id, people, cmd);
    const delay = { text: 1000, gift: 800, heart: 200, follow: 1000, unfollow: 1000 }[cmd.kind];
    room.cooldowns.set(bucket, now + delay);
  }
  if (room.requests.size >= 4096) room.requests.delete(room.requests.keys().next().value!);
  room.requests.set(key, { signature, at: now });
  return added;
}

export async function liveSocial(
  sql: SQL, env: Runtime, user: { id: string; user_id: string }, body: unknown,
) {
  const cmd = input.parse(body);
  const [camera] = await sql<{ kit: string; title: string }>(
    `select c.kit_id kit,t.title from (${publishedUnitCamera}) c
     join gh_public_unit_titles t using(kit_id) where c.channel=$2`,
    [cmd.pet, cmd.channel],
  );
  const broadcast = currentBroadcast(env, cmd.channel);
  if (!camera || !broadcast) deny(409, "LIVE_CHANGED");
  const now = env.now(), sid = user.id;
  const room = roomFor(broadcast, now);
  if (cmd.kind !== "leave" && room.departed.has(sid + ":" + cmd.visit))
    deny(409, "LIVE_CHANGED");

  const authors = room.items.flatMap(item => item.reply ? [item.author, item.reply] : [item.author]);
  const { people, online } = await roster(sql, user.user_id, now, [sid, ...room.visits.keys()],
    [...new Set([...authors, ...room.activity.map(x => x.author), ...room.scores.keys()])],
    camera.kit);
  const me = online.get(sid) ?? deny(401, "SIGN_IN");
  const previous = room.visits.get(sid);
  if (cmd.kind === "leave") depart(room, sid, cmd.visit, now);
  else {
    if (!previous && room.visits.size >= 1024) deny(429, "SLOW_DOWN");
    const added = cmd.kind !== "watch" && await send(sql, user.user_id, room, now, me, people, cmd, camera);
    if (previous && previous.visit !== cmd.visit) depart(room, sid, previous.visit, now);
    room.visits.set(sid, { visit: cmd.visit, at: now });
    // Separate short-lived activity from chat. Refresh by account on every
    // visit so second devices, reconnects and foregrounding never flood chat.
    if (!me.muted && !room.lastSeen.has(me.id))
      room.activity.push({ id: uuid(), kind: "join", author: me.id, at: now });
    room.lastSeen.delete(me.id);
    if (room.lastSeen.size >= 4096) room.lastSeen.delete(room.lastSeen.keys().next().value!);
    room.lastSeen.set(me.id, now);
    if (added)
      room.activity.push({ id: uuid(), kind: "follow", author: me.id, subscription: added, at: now });
    room.activity = room.activity.slice(-8);
  }

  const show = (p: Profile) => person(p, camera.kit);
  const messages = room.items.flatMap(({ author, reply, ...item }) => {
    const sender = people.get(author);
    const recipient = reply && people.get(reply);
    return sender ? [{ ...item, author: show(sender), reply: recipient ? show(recipient) : undefined }] : [];
  });
  const activity = room.activity.flatMap(item => {
    const sender = people.get(item.author);
    if (!sender || sender.muted || (item.kind === "follow" && sender.subscription !== item.subscription)) return [];
    return [{ id: item.id, kind: item.kind, author: show(sender), at: item.at,
      text: item.kind === "follow" ? camera.title : undefined }];
  });
  return {
    me: show(me), now, title: camera.title, following: Boolean(me.subscription), messages, activity,
    ...contributions(room, people, camera.kit), ...audience(online, [...room.visits.keys()], camera.kit, 12),
  };
}
