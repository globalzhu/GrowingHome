// Production PC bundle + API over loopback. Only the in-memory acceptance DB is seeded.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { build } from "vite";
import { server } from "../../services/api/server";
import { nonce } from "../../services/api/base";
import { database, type Store, type Row } from "../../services/api/db";
import { seedScaleCatalog, seedScaleInventory } from "./catalog-scale-data";

const root = await mkdtemp(join(tmpdir(), "gh-large-catalog-")),
  work = process.cwd();
const db = await database(),
  origin = "https://petgrowing.com",
  password = nonce();
const now = Date.now(),
  measures: Record<string, { bytes: number; ms: number }[]> = {};
let app: Awaited<ReturnType<typeof server>> | undefined,
  browser: Browser | undefined;
const round = (ms: number) => Math.round(ms * 10) / 10;
let rowCounts: Record<string, number> | null = null;
const measuredStore: Store = {
  close: () => db.close(),
  tx: (run) =>
    db.tx((direct) =>
      run(async <T extends Row>(query: string, args?: unknown[]) => {
        const rows = await direct<T>(query, args),
          table = query.match(/\bfrom\s+(equipment_[a-z_]+)/i)?.[1];
        if (rowCounts && table)
          rowCounts[table] = (rowCounts[table] ?? 0) + rows.length;
        return rows;
      }),
    ),
};
try {
  await build({
    configFile: false,
    root: resolve("apps/admin"),
    base: "/staff/",
    logLevel: "error",
    build: { outDir: join(root, "apps/admin/dist") },
  });
  process.chdir(root);
  try {
    app = await server(
      measuredStore,
      {
        local: false,
        singleRoom: true,
        now: () => now,
        secret: nonce(),
        staffKeys: { admin: password },
        mediaBase: "",
        mail: async () => {
          throw Error("unexpected fixture mail");
        },
      },
      root,
      { staffOrigin: origin, mobile: true },
    );
  } finally {
    process.chdir(work);
  }
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  browser = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  });
  const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
      locale: "zh-CN",
    }),
    errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const pcPath = "/admin/v1/mobile-trial",
    kitsPath = "/admin/v1/kits";
  const asStaff: Record<string, string> = {};
  async function call(
    path: string,
    options: {
      body?: unknown;
      headers?: Record<string, string>;
      status?: number | number[];
      metric?: string;
    } = {},
  ) {
    const started = performance.now();
    const res = await page.request.fetch(base + path, {
      method: options.body ? "POST" : "GET",
      data: options.body,
      headers: {
        Host: new URL(origin).host,
        Origin: origin,
        ...(path.startsWith("/admin/") ? asStaff : {}),
        ...options.headers,
      },
    });
    const status = res.status(),
      headers = res.headers(),
      raw = await res.text(),
      elapsed = round(performance.now() - started);
    await res.dispose();
    const data = JSON.parse(raw);
    const expected = options.status ?? 200;
    assert.ok(
      (Array.isArray(expected) ? expected : [expected]).includes(status),
      path + " " + status + " " + JSON.stringify(data.error ?? data.code ?? {}),
    );
    if (options.metric)
      (measures[options.metric] ??= []).push({
        bytes: Buffer.byteLength(raw),
        ms: elapsed,
      });
    return { data, headers, status };
  }
  const login = await call("/admin/v1/auth/login", {
    body: { role: "admin", password },
  });
  asStaff.Cookie = login.headers["set-cookie"].split(";")[0];
  asStaff["x-csrf-token"] = login.data.csrf;
  async function asset(format: "jpg" | "mp4", filename: string) {
    const bytes = await readFile(resolve("apps/ios/GrowingHome", filename));
    return (
      await call("/admin/v1/trial-media", {
        body: { format, data: bytes.toString("base64") },
      })
    ).data.name as string;
  }
  const clip = await asset("mp4", "Bloom.mp4"),
    poster = await asset("jpg", "BloomDusk.jpg");
  await db.tx(async (sql) => {
    await seedScaleCatalog(sql, clip, poster, now);
    await seedScaleInventory(sql, now);
  });
  const full = (await call(pcPath, { metric: "PC 兼容全目录" })).data;
  assert.equal(full.items.length, 365);
  assert.equal(full.videos.length, 6000);
  assert.equal(full.invites.length, 3200);
  const legacyKits = (await call(kitsPath, { metric: "PC 兼容全单元" })).data
    .items;
  assert.equal(legacyKits.length, 240);
  const cats = {
    pets: "items",
    videos: "videos",
    invites: "invites",
    units: "items",
  } as const;
  async function section(
    name: keyof typeof cats,
    params: Record<string, string> = {},
    options: Parameters<typeof call>[1] = {},
  ) {
    return (
      await call(
        (name === "units" ? kitsPath : pcPath) +
          "?" +
          new URLSearchParams({ section: name, ...params }),
        options,
      )
    ).data;
  }
  const wanted = await db.tx(async (sql) => ({
    pets: (
      await sql("select id from gh_trial_pets order by sort_order,id")
    ).map((r) => r.id),
    videos: (
      await sql(
        "select id from gh_trial_videos where pet_id='razor' order by created_ms desc,id desc",
      )
    ).map((r) => r.id),
    invites: (
      await sql(
        "select code_id as id from gh_trial_invites order by coalesce(created_ms,-1) desc,code_id desc",
      )
    ).map((r) => r.id),
    units: (
      await sql(
        "select id from gh_unit_kits order by (data->>'updated')::bigint desc,id desc",
      )
    ).map((r) => r.id),
    visible: (
      await sql(
        "select id from gh_trial_pets where published union all select v.id from gh_trial_videos v join gh_trial_pets p on p.id=v.pet_id where p.published and v.published",
      )
    ).map((r) => r.id),
  }));
  for (const name of Object.keys(cats) as (keyof typeof cats)[]) {
    const args: Record<string, string> =
      name === "videos" ? { pet: "razor" } : {};
    let cursor: string | null = null;
    const seen: string[] = [];
    do {
      const result = await section(
        name,
        { ...args, ...(cursor ? { cursor } : {}) },
        seen.length === 0 ? { metric: "PC 首屏 " + name } : {},
      );
      const records = result[cats[name]] as { id: string }[];
      assert.ok(records.length <= 24);
      seen.push(...records.map((v) => v.id));
      cursor = result.next_cursor;
      assert.ok(seen.length <= wanted[name].length);
    } while (cursor);
    assert.deepEqual(
      seen,
      wanted[name],
      name + " full traversal including sort ties",
    );
  }
  const marker = "饲养视频000005";
  const tail = (await section("videos", { pet: "razor", q: marker })).videos;
  assert.equal(tail.length, 1);
  assert.equal(tail[0].id, wanted.videos.at(-1));
  const cursor = (await section("videos", { pet: "razor" })).next_cursor;
  await section("videos", { pet: "painted-1", cursor }, { status: 422 });
  await section("videos", { pet: "razor", q: marker, cursor }, { status: 422 });
  await section("pets", { cursor: "not-a-cursor" }, { status: 422 });
  const offPage = wanted.units.at(-1)!;
  const selected = await section("units", { selected: offPage });
  assert.equal(selected.selected.id, offPage);
  assert.deepEqual(selected.totals, { units: 240, housed: 540 });
  const fullLedger = (
    await call("/admin/v1/equipment", { metric: "传统完整资产台账" })
  ).data;
  assert.equal(fullLedger.assets.length, 3000);
  assert.equal(fullLedger.orders.length, 1800);
  assert.equal(fullLedger.history.length, 10000);
  rowCounts = {};
  for (const base of [pcPath, kitsPath])
    for (const param of ["q", "cursor", "pet", "selected", "limit"])
      await call(base + "?" + param + "=1", { status: 422 });
  assert.deepEqual(rowCounts, {});
  const firstUnits = await section("units", { room: "1" });
  rowCounts = {};
  const secondUnits = await section(
    "units",
    { room: "1", cursor: firstUnits.next_cursor },
    { metric: "含库存的次页单元" },
  );
  assert.deepEqual(rowCounts, { equipment_assets: 48, equipment_orders: 24 });
  console.log("次页 SQL 返回的资产和采购行", JSON.stringify(rowCounts));
  for (const k of secondUnits.items) {
    const expected = legacyKits.find((old: { id: string }) => old.id === k.id);
    assert.deepEqual(k, expected);
    const asset = fullLedger.assets.find(
      (a: { id: string }) => a.id === k.unit.container,
    );
    const pending =
      k.parts.filter(
        (p: { asset: string }) =>
          fullLedger.assets.find((a: { id: string }) => a.id === p.asset)
            ?.inventory?.in_stock === false,
      ).length +
      fullLedger.orders
        .filter((o: { id: string }) =>
          [...k.pending, ...k.issued].includes(o.id),
        )
        .reduce((n: number, o: { in_transit: number }) => n + o.in_transit, 0);
    assert.deepEqual(secondUnits.details[k.id], {
      container: asset.model,
      pending,
    });
  }
  rowCounts = {};
  const room = (
    await call(kitsPath + "?section=room-assets", {
      metric: "独立房间库存首屏",
    })
  ).data;
  assert.ok(!rowCounts.equipment_history && !rowCounts.equipment_plans);
  console.log("房间库存 SQL 返回行", JSON.stringify(rowCounts));
  rowCounts = null;
  const stored = fullLedger.assets.filter(
    (a: { state: string; inventory?: { in_stock?: boolean } }) =>
      a.inventory?.in_stock !== false &&
      !["retired", "returned"].includes(a.state),
  );
  assert.equal(room.inventory.stored, stored.length);
  assert.equal(
    room.inventory.unchecked,
    stored.filter(
      (a: { inventory?: { condition: string } }) =>
        !a.inventory || a.inventory.condition === "unchecked",
    ).length,
  );
  assert.equal(room.inventory.in_transit, fullLedger.summary.in_transit);
  assert.equal(room.inventory.items.length, 24);

  const preview = (await call("/app/v1/feed", { metric: "游客兼容全信息流" }))
    .data.groups as {
    id: string;
    petId?: string;
    title: string;
    format: string;
    saved: boolean;
    owner: unknown;
  }[];
  assert.deepEqual(preview.map((p) => p.id).sort(), [...wanted.visible].sort());
  assert.ok(preview.every((p) => p.owner === null && !p.saved));
  const videos = preview.filter((p) => p.petId).length,
    albums = preview.filter((p) => p.format === "album").length;
  assert.ok(videos > 3000 && 6000 - videos > 2000 && albums >= 300);
  console.log(
    "规模",
    JSON.stringify({
      pets: full.items.length,
      videos: full.videos.length,
      visibleGroups: preview.length,
      visibleVideos: videos,
      nonpublicVideos: 6000 - videos,
      visibleAlbums: albums,
      invites: full.invites.length,
      units: legacyKits.length,
    }),
  );
  for (const name of [clip, poster]) {
    const ranged = await page.request.get(base + "/app/v1/assets/" + name, {
      headers: { Host: new URL(origin).host, Range: "bytes=0-31" },
    });
    assert.equal(ranged.status(), 206);
    assert.equal((await ranged.body()).length, 32);
    await ranged.dispose();
  }

  const codes = (
    await call("/admin/v1/trial-invites", { body: { count: 2, hours: 1 } })
  ).data.codes;
  const members = await Promise.all(
    codes.map((invite: string, i: number) =>
      call("/app/v1/register", {
        body: {
          username: "scale" + i + "@example.invalid",
          password: "Scale-Test-" + nonce(),
          invite,
        },
        metric: "注册含首页",
      }),
    ),
  );
  await call("/app/v1/register", {
    status: 422,
    body: {
      username: "reuse@example.invalid",
      password: "Scale-Test-" + nonce(),
      invite: codes[0],
    },
  });
  const auth = members.map((m) => ({
    Authorization: "Bearer " + m.data.token,
  }));
  const target = preview.findLast((p) => p.petId)!;
  const repeated = await Promise.all(
    [0, 1].map(() =>
      call("/app/v1/interact", {
        body: { group: target.id, kind: "save" },
        headers: auth[0],
        metric: "重复收藏含首页",
      }),
    ),
  );
  assert.ok(
    repeated.every(
      (r) =>
        r.data.groups.find((v: { id: string }) => v.id === target.id).saves ===
        1,
    ),
  );
  const homes = await Promise.all(
    auth.map((headers) =>
      call("/app/v1/home", { headers, metric: "会员完整目录" }),
    ),
  );
  const found = homes.map((r) =>
    r.data.groups.find((v: { title: string }) => v.title === target.title),
  );
  assert.equal(found[0].saved, true);
  assert.equal(found[1].saved, false);
  assert.equal(found[1].saves, 1);
  const searchPath = (q: string, after?: string) =>
    "/app/v1/search?" + new URLSearchParams({ q, ...(after ? { after } : {}) });
  type SearchCard = {
    id: string;
    petId?: string;
    name: string;
    species: string;
    title: string;
    intro: string;
    saved: boolean;
  };
  const catalogue: SearchCard[] = homes[0].data.groups;
  const firstWork = catalogue.find((c) => c.petId)!;
  function expectedSearch(term: string) {
    const named = (c: SearchCard) =>
      c.name.includes(term) || c.species.includes(term);
    return {
      pets: catalogue.filter((c) => !c.petId && named(c)),
      works: term
        ? catalogue.filter(
            (c) => named(c) || c.title.includes(term) || c.intro.includes(term),
          )
        : [],
    };
  }
  // Compare the former full-catalogue search with production search for identical inputs and member.
  for (const [label, term] of [
    ["首部", firstWork.title],
    ["尾部", target.title],
    ["无匹配", "从未存在的黄蜂蓝蝴蝶"],
  ]) {
    const oldPage = await call("/app/v1/home", {
      headers: auth[0],
      metric: "旧会员搜索全量 " + label,
    });
    const expected = expectedSearch(term);
    assert.equal(oldPage.data.groups.length, catalogue.length);
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = (
        await call(searchPath(term), {
          headers: auth[0],
          metric: "会员服务端搜索 " + label,
        })
      ).data;
      assert.deepEqual(
        result.pets.map((p: SearchCard) => p.id),
        expected.pets.map((p) => p.id),
      );
      assert.deepEqual(
        result.works.map((p: SearchCard) => p.id),
        expected.works.map((p) => p.id),
      );
      assert.equal(result.nextCursor, null);
    }
  }
  assert.equal(
    (await call(searchPath(target.title), { headers: auth[0] })).data.works[0]
      .saved,
    true,
  );
  assert.equal(
    (await call(searchPath(target.title), { headers: auth[1] })).data.works[0]
      .saved,
    false,
  );
  await call(searchPath(target.title), { status: 401 });
  await call(searchPath(target.title), {
    headers: { Authorization: "Bearer " + "a".repeat(43) },
    status: 401,
  });
  await call(searchPath("a".repeat(101)), { headers: auth[0], status: 422 });
  const broad = (
    await call(searchPath("锦"), { headers: auth[0], metric: "会员短词首批" })
  ).data;
  assert.equal(broad.pets.length, 24);
  assert.equal(broad.works.length, 24);
  const continued = (
    await call(searchPath("锦", broad.nextCursor), { headers: auth[0] })
  ).data;
  assert.equal(continued.pets.length, 24);
  assert.equal(continued.works.length, 24);
  for (const section of ["pets", "works"]) {
    const ids = [...broad[section], ...continued[section]].map(
      (v: SearchCard) => v.id,
    );
    assert.equal(new Set(ids).size, ids.length);
  }
  await call(searchPath("锦", broad.nextCursor), {
    headers: auth[1],
    status: 422,
  });
  await call(searchPath("龟", broad.nextCursor), {
    headers: auth[0],
    status: 422,
  });
  await call(searchPath("锦", broad.nextCursor.slice(0, -2)), {
    headers: auth[0],
    status: 422,
  });
  // Titles, introductions, names and species use literal substring matching.
  for (const term of [
    "",
    "颈背练习：%_",
    "成长手记32",
    "锦龟0002",
    "隔离数据库中的饲养记录",
  ]) {
    const wanted = expectedSearch(term);
    const collected: { pets: string[]; works: string[] } = {
      pets: [],
      works: [],
    };
    let cursor: string | undefined;
    do {
      const result = (
        await call(searchPath(term, cursor), { headers: auth[0] })
      ).data;
      for (const name of ["pets", "works"] as const) {
        assert.ok(result[name].length <= 24);
        collected[name].push(...result[name].map((v: SearchCard) => v.id));
        assert.ok(collected[name].length <= wanted[name].length);
      }
      cursor = result.nextCursor ?? undefined;
    } while (cursor);
    for (const name of ["pets", "works"] as const)
      assert.deepEqual(
        collected[name].sort(),
        wanted[name].map((p) => p.id).sort(),
      );
  }
  console.log(
    "服务端搜索覆盖：首末作品、短词双类分页、空词浏览、深层别名和简介、两位会员收藏状态及游标隔离。",
  );
  const feature = { "X-GH-Catalog": "window-v1" };
  const windowed = auth.map((a) => ({ ...a, ...feature }));
  const newCode = (
    await call("/admin/v1/trial-invites", { body: { count: 1, hours: 1 } })
  ).data.codes[0];
  const credentials = {
    username: "windowed@example.invalid",
    password: "Scale-Test-" + nonce(),
  };
  for (const route of ["register", "login"]) {
    const { data } = await call("/app/v1/" + route, {
      headers: feature,
      body:
        route === "register"
          ? { ...credentials, invite: newCode }
          : credentials,
      metric: "窗口 " + route,
    });
    assert.equal(data.home.groups.length, 24);
    assert.ok(data.home.nextCursor);
    assert.deepEqual(
      data.home.groups.map((v: { id: string }) => v.id),
      preview.slice(0, 24).map((v) => v.id),
    );
  }
  const memberPages = await Promise.all(
    windowed.map((headers) =>
      call("/app/v1/home", { headers, metric: "会员首屏24" }),
    ),
  );
  assert.equal(memberPages[0].data.groups.length, 24);
  assert.notEqual(memberPages[0].data.me.id, memberPages[1].data.me.id);
  const patches = await Promise.all(
    [0, 1].map(() =>
      call("/app/v1/interact", {
        headers: windowed[0],
        body: { group: target.id, kind: "save" },
        metric: "重复收藏补丁",
      }),
    ),
  );
  for (const { data } of patches) {
    assert.equal(data.catalogMode, "patch");
    assert.deepEqual(
      data.groups.map((v: { id: string }) => v.id),
      [target.petId, target.id],
    );
    assert.equal(data.groups[1].saved, true);
    assert.equal(data.groups[1].saves, 1);
  }
  const followed = await call("/app/v1/interact", {
    headers: windowed[0],
    body: { group: target.id, kind: "follow" },
    metric: "关注作品所属爱宠补丁",
  });
  assert.deepEqual(
    followed.data.groups.map((v: { id: string; following: boolean }) => [
      v.id,
      v.following,
    ]),
    [
      [target.petId, true],
      [target.id, true],
    ],
  );
  const notification = followed.data.messages.find(
    (m: { seen: boolean }) => !m.seen,
  );
  assert.ok(notification);
  await call("/app/v1/read", {
    headers: windowed[1],
    body: { id: notification.id },
  });
  const receiver = await call("/app/v1/home", { headers: windowed[0] });
  assert.equal(
    receiver.data.messages.find((m: { id: string }) => m.id === notification.id)
      .seen,
    false,
  );
  const read = await call("/app/v1/read", {
    headers: windowed[0],
    body: { id: notification.id },
    metric: "消息已读补丁",
  });
  assert.equal(read.data.catalogMode, "patch");
  assert.deepEqual(read.data.groups, []);
  assert.equal(
    read.data.messages.find((m: { id: string }) => m.id === notification.id)
      .seen,
    true,
  );
  await call("/app/v1/home", { status: 401 });
  console.log(
    "会员、可见性与尾页",
    JSON.stringify({
      independentAccounts: 2,
      tailWorkSearch: target.title,
      repeatSaveCount: 1,
    }),
  );

  {
    let after: string | null = null,
      lastAfter = "";
    const seen: string[] = [];
    do {
      if (after) lastAfter = after;
      const path =
        "/app/v1/feed?" +
        new URLSearchParams({ limit: "100", ...(after ? { after } : {}) });
      const result = await call(
        path,
        seen.length === 0 ? { metric: "游客分页100" } : {},
      );
      assert.ok(result.data.groups.length <= 100);
      seen.push(...result.data.groups.map((p: { id: string }) => p.id));
      assert.ok(seen.length <= preview.length);
      after = result.data.nextCursor;
    } while (after);
    assert.deepEqual(
      seen,
      preview.map((v) => v.id),
    );
    const lastPage =
      "/app/v1/home?" + new URLSearchParams({ limit: "100", after: lastAfter });
    const personalized = await Promise.all(
      windowed.map((headers) =>
        call(lastPage, { headers, metric: "并发会员末页" }),
      ),
    );
    for (const [i, { data }] of personalized.entries()) {
      assert.equal(data.nextCursor, null);
      assert.deepEqual(
        data.groups.map((v: { id: string }) => v.id),
        seen.slice(-data.groups.length),
      );
      const card = data.groups.find((v: { id: string }) => v.id === target.id);
      assert.equal(card.following, i === 0);
      assert.equal(card.saved, i === 0);
      assert.equal(card.saves, 1);
    }
    const bounded = await call("/app/v1/feed?limit=24", {
      metric: "游客分页24",
    });
    assert.equal(bounded.data.groups.length, 24);
    await call("/app/v1/feed?limit=24&after=bad", { status: 422 });
    await call("/app/v1/feed?limit=101", { status: 422 });
    await Promise.all(
      Array.from({ length: 8 }, () =>
        call("/app/v1/feed?limit=24", { metric: "游客分页24并发8" }),
      ),
    );
    console.log(
      "移动分页",
      JSON.stringify({ traversed: seen.length, unique: new Set(seen).size }),
    );
    // Retries may race with withdrawal of the cursor's anchor. The next page remains seekable.
    const anchor = bounded.data.groups.at(-1).id;
    const nextPath =
      "/app/v1/feed?limit=24&after=" +
      encodeURIComponent(bounded.data.nextCursor);
    const before = (await call(nextPath)).data.groups.map(
      (v: { id: string }) => v.id,
    );
    const initialPet = full.items.find((p: { id: string }) => p.id === anchor);
    const edit = {
      revision: initialPet.revision,
      content: initialPet.content,
      published: false,
    };
    const raced = await Promise.all(
      [0, 1].map(() =>
        call(pcPath + "/" + anchor, { body: edit, status: [200, 409] }),
      ),
    );
    assert.deepEqual(raced.map((r) => r.status).sort(), [200, 409]);
    assert.deepEqual(
      (await call(nextPath)).data.groups.map((v: { id: string }) => v.id),
      before,
    );
    const afterWithdrawal = (
      await call(searchPath(initialPet.content.name), { headers: auth[0] })
    ).data;
    assert.ok(
      [...afterWithdrawal.pets, ...afterWithdrawal.works].every(
        (c: SearchCard) => c.id !== anchor && c.petId !== anchor,
      ),
    );
    const removed = (await call("/app/v1/feed")).data.groups;
    assert.ok(
      removed.every(
        (v: { id: string; petId?: string }) =>
          v.id !== anchor && v.petId !== anchor,
      ),
    );
  }
  console.log("接口耗时与响应正文", JSON.stringify(measures));
  await page.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.origin !== origin) {
      await route.abort();
      return;
    }
    const headers = await req.allHeaders();
    const response = await route.fetch({
      url: base + url.pathname + url.search,
      headers: {
        ...headers,
        host: url.host,
        ...(req.method === "GET" ? {} : { origin }),
      },
      maxRedirects: 0,
    });
    await route.fulfill({ response });
    await response.dispose();
  });
  await page.context().clearCookies();
  const landing = await page.goto(origin + "/staff/#mobile-trial");
  assert.equal(landing?.status(), 200);
  const loginBox = page.locator('input[type="password"]');
  try {
    await loginBox.waitFor();
  } catch {
    throw Error(
      "Fixture browser entry: " +
        (await page.locator("body").innerText()).slice(0, 500) +
        " / " +
        errors.join(", "),
    );
  }
  await loginBox.fill(password);
  const start = performance.now();
  await page.getByRole("button", { name: "进入工作台", exact: true }).click();
  const desk = page.locator(".trial-desk");
  await desk.locator("details").nth(24).waitFor();
  await desk.locator("tbody tr").nth(23).waitFor();
  assert.equal(await desk.locator("aside button").count(), 24);
  assert.equal(await desk.locator("details form").count(), 0);
  assert.equal(await desk.locator("tbody tr").count(), 24);
  const paint = round(performance.now() - start);
  async function search(label: string, value: string) {
    const input = page.getByLabel("搜索" + label, { exact: true });
    await input.fill(value);
    await input.press("Enter");
  }
  await desk.getByRole("button", { name: "视频下一页" }).click();
  await desk.getByText("第 2 页", { exact: true }).waitFor();
  await desk.getByRole("button", { name: "视频上一页" }).click();
  await search("视频", marker);
  await desk.locator("summary").filter({ hasText: marker }).click();
  await desk.locator("details form").waitFor();
  assert.equal(await desk.locator("details form").count(), 1);
  await desk.getByRole("button", { name: "查找其他爱宠" }).click();
  await search("关联目标", "锦龟0359");
  await desk
    .getByRole("button", { name: "锦龟0359 · 东部锦龟", exact: true })
    .click();
  assert.equal(
    await desk.getByLabel("关联爱宠", { exact: true }).inputValue(),
    "scale-0359",
  );
  await search("展示爱宠", "锦龟0359");
  await desk.locator("aside button").filter({ hasText: "锦龟0359" }).waitFor();
  assert.equal(await desk.locator("aside button").count(), 1);
  await search("邀请码末六位", "000090");
  await desk.getByRole("cell", { name: "000090" }).waitFor();
  assert.equal(await desk.locator("tbody tr").count(), 1);
  await page.goto(origin + "/staff/#equipment/kits");
  const units = page.locator(".kit-desk");
  await units.getByRole("button", { name: "饲养单元下一页" }).click();
  await units.getByText("第 2 页", { exact: true }).waitFor();
  await search("饲养单元", "饲养单元0001");
  await units
    .getByRole("button", { name: "饲养单元0001", exact: true })
    .click();
  await units
    .locator(".kit-banner")
    .getByText(/^scale-tank-1 ·/)
    .waitFor();
  await page.goto(origin + "/staff/#fleet");
  const roomUI = page.locator(".room-home");
  await roomUI.locator(".room-groups article").nth(23).waitFor();
  assert.deepEqual(
    await roomUI.locator(".room-summary strong").allTextContents(),
    [
      "240",
      "540",
      String(stored.length),
      String(fullLedger.summary.in_transit),
    ],
  );
  await search("饲养单元", "饲养单元0001");
  await roomUI.getByText("饲养单元0001", { exact: true }).waitFor();
  assert.equal(await roomUI.locator(".room-groups article").count(), 1);
  assert.deepEqual(
    await roomUI.locator(".room-summary strong").allTextContents(),
    [
      "240",
      "540",
      String(stored.length),
      String(fullLedger.summary.in_transit),
    ],
  );
  await roomUI.getByRole("button", { name: "在库实物下一页" }).click();
  await roomUI.locator(".room-asset").nth(23).waitFor();
  await search("在库实物", "实物00001");
  await roomUI
    .locator(".room-asset")
    .getByText("实物00001", { exact: true })
    .waitFor();
  assert.equal(await roomUI.locator(".room-asset").count(), 1);
  assert.deepEqual(errors, []);
  console.log(
    "Chrome",
    JSON.stringify({
      loginToCatalogReadyMs: paint,
      mountedPetButtons: 24,
      mountedVideoSummaries: 25,
      collapsedVideoForms: 0,
      invitesOnPage: 24,
      tailSearch: true,
      kitPageAndSearch: true,
    }),
  );
} finally {
  await browser?.close();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
