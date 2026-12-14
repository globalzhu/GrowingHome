import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { database } from "../services/api/db";
import { hash } from "../services/api/password";
import { nonce } from "../services/api/base";
import { server } from "../services/api/server";

test("Mobile trial invitations, publishing, account isolation, reversible marks and demo receipts", async () => {
  const media = await mkdtemp(join(tmpdir(), "gh-trial-"));
  const db = await database();
  const origin = "https://petgrowing.com";
  const password = nonce();
  let now = Date.now();
  const app = await server(
    db,
    {
      local: false,
      now: () => now,
      secret: nonce(),
      staffKeys: { admin: password },
      mediaBase: origin + "/media",
      mail: async () => {
        throw Error("Unexpected mail");
      },
    },
    media,
    { staffOrigin: origin, mobile: true },
  );
  try {
    await app.listen(0, "127.0.0.1");
    const { request } = await import("node:http");
    const url = await app.getUrl();
    const call = async (
      path: string,
      code: number | number[],
      body?: object,
      extra: Record<string, string> = {},
    ) =>
      new Promise<{ json: any; cookie: string }>((resolve, reject) => {
        const req = request(
          url + path,
          {
            method: body ? "POST" : "GET",
            headers: {
              Host: "petgrowing.com",
              Origin: origin,
              "Content-Type": "application/json",
              ...extra,
            },
          },
          (res) => {
            let payload = "";
            res.setEncoding("utf8");
            res.on("data", (b) => (payload += b));
            res.on("end", () => {
              try {
                assert.ok(
                  [code].flat().includes(res.statusCode!),
                  path +
                    " expected " +
                    code +
                    " returned " +
                    res.statusCode +
                    " " +
                    (res.statusCode! >= 400 ? payload.slice(0, 120) : ""),
                );
                resolve({
                  json: JSON.parse(payload),
                  cookie: res.headers["set-cookie"]?.[0] ?? "",
                });
              } catch (e) {
                reject(e);
              }
            });
          },
        );
        req.on("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    const path = "/app/v1/";
    const admin = await call("/admin/v1/auth/login", 200, {
      role: "admin",
      password,
    });
    const staff = {
      Cookie: admin.cookie.split(";")[0],
      "X-CSRF-Token": admin.json.csrf,
    };
    const adminBase = "/admin/v1/mobile-trial";
    const editor = (await call(adminBase, 200, undefined, staff)).json;
    assert.equal(editor.items.length, 5);
    const pet = editor.items[0];
    const film = await readFile("infra/checks/fixtures/editorial.mp4");
    pet.content.clip = (
      await call(
        "/admin/v1/trial-media",
        200,
        { format: "mp4", data: film.toString("base64") },
        staff,
      )
    ).json.name;
    const edit = {
      content: { ...pet.content, title: "本次隔离编辑" },
      revision: pet.revision,
      published: false,
    };
    await call(adminBase + "/" + pet.id, 403, edit, { Cookie: staff.Cookie });
    await call(adminBase + "/" + pet.id, 200, edit, staff);
    await call(adminBase + "/" + pet.id, 409, edit, staff);
    assert.equal((await call(path + "feed", 200)).json.groups.length, 4);
    await call(
      adminBase + "/" + pet.id,
      200,
      { ...edit, published: true, revision: pet.revision + 1 },
      staff,
    );
    assert.equal(
      (await call(path + "feed", 200)).json.groups[0].title,
      edit.content.title,
    );
    let cover = "";
    for (const [format, file] of [
      ["jpg", "apps/ios/GrowingHome/BloomDusk.jpg"],
      ["mp4", "infra/checks/fixtures/editorial.mp4"],
    ]) {
      const data = (await readFile(file)).toString(
        "base64",
      );
      const {
        json: { name },
      } = await call("/admin/v1/trial-media", 200, { format, data }, staff);
      if (format === "jpg") cover = name;
      const asset = async (target = name) => {
        const response = await new Promise<{ code: number; size: number }>(
          (resolve, reject) => {
            const req = request(
              url + path + "assets/" + target,
              { headers: { host: "petgrowing.com", range: "bytes=0-31" } },
              (r) => {
                let size = 0;
                r.on("data", (b) => (size += b.length));
                r.on("end", () => resolve({ code: r.statusCode!, size }));
              },
            );
            req.on("error", reject);
            req.end();
          },
        );
        return response;
      };
      assert.equal((await asset()).code, format === "mp4" ? 206 : 404);
      const updated = (await call(adminBase, 200, undefined, staff)).json
        .items[0];
      const content =
        format === "jpg"
          ? {
              ...updated.content,
              format: "album",
              sound: { mode: "preset", preset: "morning" },
              pages: [{ image: name, text: "内测照片" }],
            }
          : {
              ...updated.content,
              format: "video",
              sound: { mode: "original" },
              clip: name,
              pages: [{ image: cover, text: "视频首帧海报" }],
            };
      await call(
        adminBase + "/" + pet.id,
        200,
        { revision: updated.revision, content, published: true },
        staff,
      );
      assert.deepEqual(await asset(), { code: 206, size: 32 });
      let compact: string | undefined;
      if (format === "mp4") {
        const feed = (await call("/app/v1/feed", 200)).json.groups;
        compact = feed.find((card: { id: string }) => card.id === pet.id).compactClip;
        assert.match(compact ?? "", /^asset-[a-f0-9]{64}\.mp4$/);
        assert.notEqual(compact, name);
        assert.deepEqual(await asset(compact), { code: 206, size: 32 });
      }
      if (format === "mp4")
        assert.deepEqual(await asset(cover), { code: 206, size: 32 });
      await call(
        adminBase + "/" + pet.id,
        200,
        { revision: updated.revision + 1, content, published: false },
        staff,
      );
      assert.equal((await asset()).code, 404);
      if (compact) assert.equal((await asset(compact)).code, 404);
      if (format === "mp4") assert.equal((await asset(cover)).code, 404);
      await call(
        adminBase + "/" + pet.id,
        200,
        {
          revision: updated.revision + 2,
          content: pet.content,
          published: true,
        },
        staff,
      );
      if (format === "mp4") {
        const state = (await call(adminBase, 200, undefined, staff)).json
          .items[0];
        await call(
          adminBase + "/" + pet.id,
          200,
          {
            published: true,
            revision: state.revision,
            content: {
              ...pet.content,
              format: "album",
              sound: { mode: "preset", preset: "nest" },
            },
          },
          staff,
        );
        const videoId = "19f56b3a-cda6-485c-a5b7-b4e438ca8377";
        const endpoint = "/admin/v1/trial-videos/" + videoId;
        const work = {
          petId: pet.id,
          title: "关联短片",
          intro: "物种观察",
          poster: cover,
          clip: name,
          revision: 0,
          published: false,
        };
        await call(endpoint, 200, work, staff);
        assert.equal((await asset()).code, 404);
        await call(endpoint, 409, work, staff);
        await call(
          endpoint,
          200,
          { ...work, revision: 1, published: true },
          staff,
        );
        const group = (await call(path + "feed", 200)).json.groups.find(
          (g: any) => g.id === videoId,
        );
        assert.equal(group.petId, pet.id);
        assert.equal(group.title, work.title);
        assert.equal(group.portrait, pet.content.pages[0].image);
        assert.equal(group.pages[0].image, work.poster);
        assert.equal((await asset()).code, 206);
        const other = editor.items[1];
        await call(
          endpoint,
          200,
          { ...work, revision: 2, petId: other.id, published: true },
          staff,
        );
        assert.equal(
          (await call(path + "feed", 200)).json.groups.find(
            (g: any) => g.id === videoId,
          ).petId,
          other.id,
        );
        await call(
          adminBase + "/" + other.id,
          200,
          {
            revision: other.revision,
            published: false,
            content: other.content,
          },
          staff,
        );
        assert.equal((await asset()).code, 404);
        await call(
          endpoint,
          200,
          { ...work, revision: 3, published: false },
          staff,
        );
        await call(
          adminBase + "/" + other.id,
          200,
          {
            revision: other.revision + 1,
            published: true,
            content: {
              ...other.content,
              sound: { mode: "preset", preset: "nest" },
            },
          },
          staff,
        );
        assert.equal((await asset()).code, 404);
      }
    }
    await call(
      "/admin/v1/trial-media",
      422,
      { format: "mp4", data: "AAAA" },
      staff,
    );
    // A genuine AAC track must keep its permission boundary when switching
    // between an album soundtrack and a muxed video rendition.
    const preset = "preset-morning.m4a";
    const audioBytes = await readFile("services/api/media/presets/" + preset);
    const track = (
      await call(
        "/admin/v1/trial-media",
        200,
        { format: "m4a", data: audioBytes.toString("base64") },
        staff,
      )
    ).json.name;
    const bytesAt = async (name: string) => {
      return new Promise<{ status: number; bytes: Buffer }>(
        (resolve, reject) => {
          request(
            url + path + "assets/" + name,
            { headers: { host: "petgrowing.com" } },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (b) => chunks.push(b));
              res.on("end", () =>
                resolve({
                  status: res.statusCode!,
                  bytes: Buffer.concat(chunks),
                }),
              );
            },
          )
            .on("error", reject)
            .end();
        },
      );
    };
    assert.equal((await bytesAt(track)).status, 404);
    await call("/admin/v1/trial-sound/" + track, 401);
    assert.equal(
      (await call("/admin/v1/trial-sound/" + track, 200, undefined, staff)).json
        .type,
      "audio/mp4",
    );
    assert.deepEqual((await bytesAt(preset)).bytes, audioBytes);
    const currentPet = (await call(adminBase, 200, undefined, staff)).json
      .items[0];
    const baseContent = {
      ...currentPet.content,
      format: "album",
      sound: { mode: "custom", track },
    };
    await call(
      adminBase + "/" + pet.id,
      200,
      { revision: currentPet.revision, published: true, content: baseContent },
      staff,
    );
    assert.equal((await bytesAt(track)).status, 200);
    const album = (await call(path + "feed", 200)).json.groups.find(
      (g: any) => g.id === pet.id,
    );
    assert.equal(album.audio, track);
    await call(
      adminBase + "/" + pet.id,
      422,
      {
        revision: currentPet.revision + 1,
        published: true,
        content: { ...baseContent, sound: { mode: "original" } },
      },
      staff,
    );
    const id = "79eb85f4-98e6-4fa6-9fc4-666475a03005";
    const endpoint = "/admin/v1/trial-videos/" + id;
    const silent = (
      await call(
        "/admin/v1/trial-media",
        200,
        {
          format: "mp4",
          data: (
            await readFile("apps/ios/GrowingHome/OpeningAquarium.mp4")
          ).toString("base64"),
        },
        staff,
      )
    ).json.name;
    const work = {
      petId: pet.id,
      title: "配音测试",
      intro: "隔离素材",
      clip: silent,
      poster: "dawn",
      published: true,
      revision: 0,
    };
    await call(endpoint, 422, work, staff);
    await call(
      endpoint,
      200,
      { ...work, sound: { mode: "custom", track } },
      staff,
    );
    const cards = async () => (await call(path + "feed", 200)).json.groups;
    const mixed = (await cards()).find((v: any) => v.id === id);
    assert.notEqual(mixed.clip, silent);
    assert.equal((await bytesAt(mixed.clip)).status, 200);
    assert.equal((await bytesAt(silent)).status, 404);
    await call(
      endpoint,
      200,
      { ...work, revision: 1, sound: { mode: "preset", preset: "nest" } },
      staff,
    );
    assert.notEqual(
      (await cards()).find((v: any) => v.id === id).clip,
      mixed.clip,
    );
    await call(endpoint + "/remove", 200, { revision: 2 }, staff);
    assert.ok(!(await cards()).some((v: any) => v.id === id));
    await call(endpoint + "/remove", 409, { revision: 2 }, staff);
    const issueBatch = await call(
      "/admin/v1/trial-invites",
      200,
      { count: 3, hours: 1 },
      staff,
    );
    assert.equal(new Set(issueBatch.json.codes).size, 3);
    const [disabled, expired] = issueBatch.json.codes;
    const record = (
      await call(adminBase, 200, undefined, staff)
    ).json.invites.find((v: any) => v.suffix === disabled.slice(-6));
    await call(
      "/admin/v1/trial-invites/" + record.id + "/disable",
      200,
      {},
      staff,
    );
    await call(path + "register", 422, {
      username: "disabled@example.test",
      password: "demo-pass123",
      invite: disabled,
    });
    const invitation = async (count: number) =>
      (await call("/admin/v1/trial-invites", 200, { count, hours: 1 }, staff))
        .json.codes[0];
    const account = {
      username: "Trial@Example.test",
      password: "test-cloud42",
      invite: await invitation(1),
    };
    await call(path + "register", 403, account, {
      Origin: "https://wrong.test",
    });
    await call(path + "register", 422, { ...account, invite: "wrong" });
    await call(path + "register", 422, { ...account, username: "invalid" });
    await call(path + "register", 422, { ...account, password: "12345678" });
    const attempts = await Promise.all(
      [account, { ...account, username: "second@example.test" }].map((a) =>
        call(path + "register", [200, 422], a),
      ),
    );
    assert.equal(attempts.filter((a) => a.json.code === "INVITE").length, 1);
    const registered = attempts.find((a) => a.json.token)!.json;
    const bearer = { Authorization: "Bearer " + registered.token };
    assert.equal(registered.home.groups.length, 5);
    await call("/admin/v1/mobile-trial", 401, undefined, bearer);
    await call(path + "home", 401, undefined, { Cookie: staff.Cookie });
    const interact = async (
      kind: string,
      id = pet.id,
      code = 200,
      request?: string,
    ) =>
      (
        await call(
          path + "interact",
          code,
          { kind, group: id, request },
          bearer,
        )
      ).json;
    for (const [kind, key] of [
      ["follow", "following"],
      ["save", "saved"],
      ["heart", "loved"],
    ]) {
      assert.equal((await interact(kind)).groups[0][key], true);
      assert.equal((await interact(kind)).groups[0][key], true);
      if (kind === "save")
        assert.equal((await call(path + "feed", 200)).json.groups[0].saves, 1);
      assert.equal((await interact("un" + kind)).groups[0][key], false);
      if (kind === "save")
        assert.equal((await call(path + "feed", 200)).json.groups[0].saves, 0);
    }
    const [draft] = (await call(adminBase, 200, undefined, staff)).json.videos;
    const saveVideo = (published: boolean, revision: number) => {
      const { id, ...fields } = draft;
      return call(
        "/admin/v1/trial-videos/" + id,
        200,
        { ...fields, petId: pet.id, published, revision },
        staff,
      );
    };
    await saveVideo(true, draft.revision);
    for (const [kind, flag] of [
      ["heart", "loved"],
      ["save", "saved"],
    ]) {
      const added = await interact(kind, draft.id);
      assert.equal(
        added.groups.find((g: any) => g.id === draft.id)[flag],
        true,
      );
      assert.equal(added.groups.find((g: any) => g.id === pet.id)[flag], false);
      await interact("un" + kind, draft.id);
    }
    const followed = await interact("follow", draft.id);
    assert.equal(
      followed.groups.find((g: any) => g.id === pet.id).following,
      true,
    );
    await interact("unfollow", draft.id);
    assert.equal((await interact("adopt", draft.id, 409)).code, "ADOPTION_CLOSED");
    await saveVideo(false, draft.revision + 1);
    await interact("save", draft.id, 404);
    assert.equal((await call(path + "feed", 200)).json.messages.length, 0);
    now += 601000;
    const newAccount = async (username: string) =>
      (
        await call(path + "register", 200, {
          username,
          password: "local-pwd123",
          invite: await invitation(1),
        })
      ).json;
    const owner = await newAccount("owner@example.test"),
      stranger = await newAccount("neutral@example.test");
    const priv = (s: any) => ({ Authorization: "Bearer " + s.token });
    const peer = owner.home.me.id;
    const decision = (await call(adminBase, 200, undefined, staff)).json
      .items[0];
    await call(
      adminBase + "/" + pet.id,
      200,
      {
        ...edit,
        content: pet.content,
        published: true,
        revision: decision.revision,
        adopter: peer,
        adoptable: true,
      },
      staff,
    );
    const group = (await call(path + "home", 200, undefined, bearer)).json
      .groups[0];
    assert.equal(group.adoption, "已认养");
    assert.equal(group.owner.id, peer);
    assert.doesNotMatch(JSON.stringify(group.owner), /@|password|username/);
    assert.equal((await call(path + "feed", 200)).json.groups[0].owner, null);
    assert.equal(group.adoptable, true);
    assert.equal(group.adoptedAt, null);
    const adopt = { kind: "adopt", group: pet.id };
    await call(path + "interact", 401, adopt);
    await call(path + "interact", 422, { ...adopt, adopter: peer }, bearer);
    await saveVideo(true, draft.revision + 2);
    const started = now;
    const patch = (
      await call(
        path + "interact",
        200,
        { ...adopt, group: draft.id },
        { ...bearer, "X-GH-Catalog": "window-v1" },
      )
    ).json;
    assert.equal(patch.catalogMode, "patch");
    assert.deepEqual(
      patch.groups.map((g: any) => g.id),
      [pet.id, draft.id],
    );
    for (const g of patch.groups) {
      assert.equal(g.owner.id, peer);
      assert.equal(g.adoptedAt, started);
      assert.equal(g.following, false);
    }
    now += 100;
    const retry = await interact("adopt");
    assert.equal(retry.groups[0].adoptedAt, started);
    assert.equal(
      retry.messages.filter((m: any) => m.body.startsWith("已认养")).length,
      1,
    );
    assert.equal(
      (await call(path + "feed", 200)).json.groups[0].adoptedAt,
      null,
    );
    assert.equal(
      (await call(path + "home", 200, undefined, priv(stranger))).json.groups[0]
        .adoptedAt,
      null,
    );
    const second = (await call(path + "interact", 200, adopt, priv(stranger)))
      .json;
    assert.equal(second.groups[0].adoptedAt, now);
    assert.equal(
      (await call(path + "keeper?pet=" + pet.id, 200, undefined, bearer)).json
        .owner,
      false,
    );
    assert.equal(
      (await call(path + "keeper?pet=" + pet.id, 200, undefined, priv(owner)))
        .json.owner,
      true,
    );
    await call(
      path + "keeper/observe",
      403,
      {
        pet: pet.id,
        kind: "mass",
        value: "42",
        request: crypto.randomUUID(),
      },
      bearer,
    );
    await interact("follow");
    await db.tx((sql) =>
      sql("update gh_trial_pets set adoptable=false where id=$1", [pet.id]),
    );
    const released = await interact("unadopt");
    assert.equal(released.groups[0].adoptedAt, null);
    assert.equal(released.groups[0].following, true);
    assert.equal(released.groups[0].owner.id, peer);
    assert.equal((await interact("unadopt")).groups[0].adoptedAt, null);
    assert.equal(
      (await interact("adopt", pet.id, 409)).code,
      "ADOPTION_CLOSED",
    );
    assert.equal(
      (await call(path + "home", 200, undefined, priv(stranger))).json.groups[0]
        .adoptedAt,
      now,
    );
    await saveVideo(false, draft.revision + 3);
    await interact("adopt", draft.id, 404);
    const note = {
      peer,
      text: "今天的照片收到了",
      request: crypto.randomUUID(),
    };
    await call(path + "send", 401, note);
    await call(path + "send", 200, note, bearer);
    assert.equal(
      (await call(path + "send", 200, note, bearer)).json.items.length,
      1,
    );
    assert.equal(
      (await call(path + "home", 200, undefined, priv(stranger))).json.threads
        .length,
      0,
    );
    assert.equal(
      (await call(path + "chat", 200, { peer }, priv(stranger))).json.items
        .length,
      0,
    );
    const reply = {
      peer: registered.home.me.id,
      text: "谢谢关心",
      request: crypto.randomUUID(),
    };
    await call(path + "send", 200, reply, priv(owner));
    assert.equal(
      (await call(path + "chat", 200, { peer }, bearer)).json.items[1].body,
      reply.text,
    );
    const state = (
      await call(adminBase, 200, undefined, staff)
    ).json.invites.find((v: any) => v.suffix === account.invite.slice(-6));
    assert.equal(state.state, "已用");
    assert.ok(state.used);
    const req = crypto.randomUUID();
    now += 1000;
    const demo = await interact("feed", pet.id, 200, req);
    assert.match(demo.messages[0].body, /演示回执/);
    assert.equal(
      (await interact("feed", pet.id, 200, req)).messages.length,
      demo.messages.length,
    );
    await interact("feed", pet.id, 429, crypto.randomUUID());
    await interact("light", pet.id, 409, crypto.randomUUID());
    await interact("feed", "painted-2", 409, crypto.randomUUID());
    await interact("hello", pet.id, 422);
    await call(path + "read", 200, { id: demo.messages[0].id }, bearer);
    assert.equal(
      (await call(path + "home", 200, undefined, bearer)).json.messages[0].seen,
      true,
    );
    await call(path + "logout", 200, {}, bearer);
    await call(path + "home", 401, undefined, bearer);
    now += 601000;
    const invite = await invitation(2);
    await call(path + "register", 200, {
      username: "13800001111",
      password: account.password,
      invite,
    });
    const phone = { username: "+8613800001111", password: account.password };
    await call(path + "login", 200, phone);
    await call(path + "login", 401, { ...phone, password: "wrong-pass1" });
    await db.tx(async (sql) => {
      await sql(
        "insert into users(id,nickname,password_hash,guest,created_ms) values('legacy','trial',$1,false,$2)",
        [await hash(account.password), now],
      );
      await sql("insert into gh_app_accounts values('cloud_1','legacy')");
    });
    await call(path + "login", 200, {
      username: "Cloud_1",
      password: account.password,
    });
    now += 3600000;
    await call(path + "register", 422, {
      ...account,
      invite: expired,
      username: "late@example.test",
    });
    const again = await call(path + "login", 200, phone);
    now += 7 * 86400000;
    await call(path + "home", 401, undefined, {
      Authorization: "Bearer " + again.json.token,
    });
  } finally {
    await app.close();
    await db.close();
    await rm(media, { recursive: true, force: true });
  }
});

test("legacy invitations retire once and redeemed single-use codes stay spent on restart", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  try {
    await db.exec(
      "create table users(id text primary key);create table gh_app_accounts(username text primary key,user_id text unique references users(id));",
    );
    await db.exec(
      await readFile("services/api/migrations/093_mobile_trial.sql", "utf8"),
    );
    await db.exec(
      "insert into gh_trial_invites values('partially-spent',9900000000000,4),('uncertain',9900000000000,1),('spent',9900000000000,0);",
    );
    const upgrade = await readFile(
      "services/api/migrations/094_trial_people.sql",
      "utf8",
    );
    await db.exec(upgrade);
    assert.equal(
      (
        await db.query(
          "select * from gh_trial_invites where disabled_ms is not null and remaining=0",
        )
      ).rows.length,
      3,
    );
    await db.exec(
      "insert into gh_trial_invites(digest,code_id,expires_ms,remaining,used_ms) values('new','single',9900000000000,0,123);",
    );
    await db.exec(upgrade);
    assert.deepEqual(
      (
        await db.query(
          "select remaining,used_ms::int,disabled_ms from gh_trial_invites where code_id='single'",
        )
      ).rows,
      [{ remaining: 0, used_ms: 123, disabled_ms: null }],
    );
  } finally {
    await db.close();
  }
});
