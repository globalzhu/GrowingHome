import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { nonce, uuid, type Runtime } from "../services/api/base";
import { database } from "../services/api/db";
import { mountMobile } from "../services/api/mobile";
import { inviteDigest } from "../services/api/mobile-trial";
import { social } from "../services/api/square";

test("work discussion respects publication, identities, moderation, marks, retries and paging", async (t) => {
  const db = await database();
  t.after(() => db.close());
  let now = Date.now();
  const env: Runtime = {
    now: () => now,
    local: true,
    staffKeys: {},
    secret: nonce(),
    mediaBase: "",
    mail: async () => {
      throw Error("Unexpected mail");
    },
  };
  const app = express();
  app.use(express.json());
  mountMobile(app, db, env);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const api = async (
    route: string,
    status: number,
    token?: string,
    body?: object,
  ) => {
    const res = await fetch(`http://127.0.0.1:${addr.port}/app/v1/${route}`, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json",
        ...(token && { Authorization: "Bearer " + token }),
      },
      body: JSON.stringify(body),
    });
    const value = (await res.json()) as any;
    assert.equal(res.status, status, route + " " + (value.code ?? "ok"));
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    return value;
  };
  const register = async (username: string) => {
    const invite = nonce().slice(0, 16);
    await db.tx((sql) =>
      sql(
        "insert into gh_trial_invites(digest,expires_ms,remaining,code_id) values ($1,$2,1,$3)",
        [inviteDigest(invite), now + 300000, uuid()],
      ),
    );
    return (
      await api("register", 200, undefined, {
        username,
        password: "X1!" + nonce(),
        invite,
      })
    ).token as string;
  };
  const moderator = async (id?: string) =>
    db.tx((sql) =>
      social(id ? "moderate" : "moderation", {
        sql,
        env,
        staff: { actor: "admin" },
        params: { id: id ?? "" },
        body: { decision: "published" },
        now,
        query: {},
        headers: {},
        ip: "127.0.0.1",
        raw: "",
      }),
    );
  const author = await register("author@example.invalid");
  const reader = await register("reader@example.invalid");
  const [a, b] = await db.tx((sql) =>
    sql("select user_id from gh_app_accounts order by username"),
  );
  await api("account/nickname", 200, author, { nickname: "小栗子" });
  const album = uuid();
  await db.tx((sql) =>
    sql(
      `insert into gh_trial_videos(id,pet_id,title,intro,clip,poster,published,created_ms,details)
    values($1,'razor','另一组图文','介绍','','dawn',true,$2,'{"format":"album"}')`,
      [album, now],
    ),
  );
  const group = "razor";
  const path = "comments?group=" + group;
  const entry = { group, text: " 一起看日出 🐢 ", request: uuid() };
  const create = (text: string) => ({ ...entry, text, request: uuid() });
  await api(path, 401);
  await api("comments", 401, undefined, entry);
  await api("comments?group=painted-2", 404, author);
  await api("comments", 404, author, { ...entry, group: "painted-2" });
  for (const body of [
    { ...entry, nickname: "冒名" },
    create("  "),
    create("\u200d"),
    create("\0"),
    create("甲".repeat(201)),
  ])
    await api("comments", 422, author, body);
  const first = await api("comments", 200, author, entry);
  assert.equal(first.items.length, 1);
  const { id } = first.items[0];
  assert.deepEqual(first.items[0], {
    id,
    body: entry.text.trim(),
    nickname: "小栗子",
    mine: true,
    pending: false,
    time: now,
  });
  assert.deepEqual(await api("comments", 200, author, entry), first);
  await api("comments", 409, author, { ...entry, text: "改写" });
  await api("comments", 429, author, create("刷屏"));
  const thread = await api(path, 200, reader);
  assert.deepEqual(thread.items, [{ ...first.items[0], mine: false }]);
  await api("account/avatar", 200, author, { avatar: "preset:cat" });
  assert.equal((await api(path, 200, reader)).items[0].avatar, "preset:cat");
  await api("account/avatar", 200, author, { avatar: null });
  assert.deepEqual((await api(path, 200, reader)).items, thread.items);
  assert.equal((await api("comments?group=" + album, 200, reader)).total, 0);
  const comment = { group, id };
  await api("comments/delete", 404, reader, comment);
  await api("comments/delete", 404, author, { ...comment, group: album });
  await api("comments/report", 404, author, { ...comment, reason: "人身攻击" });
  const home = await api("home", 200, reader);
  assert.equal(home.groups.find((c: any) => c.id === group).comments, 1);
  assert.equal(home.groups.find((c: any) => c.id === album).comments, 0);
  assert.equal(
    home.groups.find((c: any) => c.id === "painted-2").comments,
    undefined,
  );
  for (const kind of ["heart", "save"])
    await api("interact", 200, reader, { group: album, kind });
  const marks = (await api("home", 200, reader)).groups;
  assert.ok(
    marks.find(
      (c: any) =>
        c.id === album && c.loved && c.saved && c.hearts === 1 && c.saves === 1,
    ),
  );
  assert.ok(marks.find((c: any) => c.id === group && !c.loved && !c.saved));
  for (const kind of ["unheart", "unsave"])
    await api("interact", 200, reader, { group: album, kind });

  now += 10000;
  const sensitive = create("我的电话 13812345678");
  const pending = (await api("comments", 200, author, sensitive)).items[0];
  assert.ok(pending.pending);
  assert.equal((await api(path, 200, reader)).total, 1);
  const reported = await api("comments/report", 200, reader, {
    ...comment,
    reason: "泄露隐私",
  });
  assert.equal(reported.total, 0);
  assert.equal(
    (await api("home", 200, reader)).groups.find((c: any) => c.id === group)
      .comments,
    0,
  );
  const queue = (await moderator()) as { items: any[] };
  assert.ok(
    queue.items.find(
      (c) =>
        c.id === id &&
        c.channel === "comment" &&
        c.pet.includes("懒阳窝") &&
        c.reports[0] === "泄露隐私",
    ),
  );
  assert.ok(
    queue.items.find(
      (c) => c.id === pending.id && c.flags.includes("CONTACT_INFORMATION"),
    ),
  );
  await moderator(id);
  assert.equal((await api(path, 200, reader)).total, 1);
  await api("comments/delete", 200, author, { group, id: pending.id });
  assert.equal((await api(path, 200, author)).total, 1);

  await db.tx((sql) =>
    sql("insert into community_mutes values($1,$2,'评论测试','admin',$3)", [
      a.user_id,
      now + 10000,
      now,
    ]),
  );
  await api("comments", 403, author, create("暂时禁言"));
  await db.tx((sql) =>
    sql("insert into hidden_authors values($1,$2)", [a.user_id, b.user_id]),
  );
  assert.equal((await api(path, 200, reader)).total, 0);
  await db.tx((sql) => sql("delete from hidden_authors"));
  await db.tx((sql) =>
    sql("insert into customer_bans values($1,$2,'admin','禁止访问')", [
      a.user_id,
      now,
    ]),
  );
  assert.equal((await api(path, 200, reader)).total, 0);
  await api(path, 401, author);
  await db.tx((sql) => sql("delete from customer_bans"));
  await api("account/nickname", 200, author, {
    nickname: "author@example.invalid",
  });
  assert.equal((await api(path, 200, reader)).items[0].nickname, "陪伴者");
  now += 10000;
  await api("comments/delete", 200, author, comment);
  await api("comments", 409, author, entry);
  assert.equal((await api(path, 200, reader)).total, 0);

  for (let i = 0; i < 31; i++) {
    now += 10000;
    await api("comments", 200, author, {
      ...create("图文评论 " + i),
      group: album,
    });
  }
  const list = "comments?group=" + album;
  const page = await api(list, 200, reader);
  assert.equal(page.items.length, 30);
  assert.equal(page.total, 31);
  const tail = await api(list + "&before=" + page.nextCursor, 200, reader);
  assert.equal(tail.items[0].body, "图文评论 0");
  assert.equal(tail.nextCursor, undefined);
  await db.tx((sql) =>
    sql("update gh_trial_pets set published=false where id=$1", [group]),
  );
  await api(list, 404, reader);
  await api(path, 404, reader);
  await api("comments", 404, author, { ...create("不可见"), group: album });
  await api("logout", 200, reader, {});
  await api(list, 401, reader);
});
