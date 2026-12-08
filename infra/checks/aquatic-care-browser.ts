// Exercise only the temporary admin bundle, PGlite fixtures and a loopback API.
// No writes to preview data, persistent caches or staff credentials.
import { workspaceTarget, workspaceOptions } from "./workspace-nav";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import {
  chromium,
  type Browser,
  type Page,
  type Locator,
} from "playwright-core";
import { operations } from "../../packages/contracts/operations";

import { nonce, uuid, day, DAY } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

const root = await mkdtemp(join(tmpdir(), "gh-care-browser-"));
const work = process.cwd(),
  shots = resolve("docs/evidence");
const staffKeys = {
  admin: nonce(),
  finance: nonce(),
  operations: nonce(),
  keeper: nonce(),
  vet: nonce(),
  support: nonce(),
};
const db = await database();
const env = {
  local: true,
  now: Date.now,
  secret: nonce(),
  staffKeys,
  mediaBase: "",

  mail: async () => {
    throw Error("Unexpected external email");
  },
};
let app: Awaited<ReturnType<typeof server>> | undefined,
  chrome: Browser | undefined;
const errors: string[] = [];
type Op = keyof typeof operations;
try {
  await build({
    configFile: false,
    root: resolve("apps/admin"),
    base: "/staff/",
    logLevel: "error",
    build: { outDir: join(root, "apps/admin/dist") },
  });
  // The API resolves its staff static folder once at startup.
  process.chdir(root);
  try {
    app = await server(db, env, root);
  } finally {
    process.chdir(work);
  }
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  if (shots) await mkdir(shots, { recursive: true });

  const tank = { fish: uuid(), turtle: uuid() };
  const now = Date.now();
  const fixture = {
    id: "test-device",
    plan_id: "GH-040",
    model: "模拟空载喂食器",
    order_id: null,
    serial: null,
    purchased_day: null,
    received_day: null,
    warranty_until: null,
    paid_minor: null,
    refund_minor: 0,
    location: "A 区 · 晒台缸",
    device_id: "pond-feeder",
    gateway_id: "gw-pond",
    tank_id: tank.turtle,
    state: "accepted",
    reference: "校准核对样本",
    calibration_due: day(now + 7 * DAY),
    maintenance_due: day(now + 14 * DAY),
  };
  await db.tx(async (sql) => {
    await sql("update pets set species='fish' where id='clover'");
    for (const area of ["pond", "meadow"]) {
      await sql(
        "insert into fleet_dependencies(gateway_id,power,water,network,controller,equipment,revision,air) values($1,$2,$3,'lan-main',$4,$5,1,$6)",
        [
          "gw-" + area,
          "grid-" + area,
          "water-" + area,
          "ctl-" + area,
          "unit-" + area,
          "air-" + area,
        ],
      );
    }
    await sql(
      "insert into aquatic_tanks values($1,'simulation','A 区 · 晒台缸','turtle','pond','剃刀龟','juvenile',1,1),($2,'simulation','B 区 · 草景缸','fish','meadow','孔雀鱼','adult',28,1)",
      [tank.turtle, tank.fish],
    );
    await sql(
      "insert into aquatic_groups values('school',$1,28,null,null,'active')",
      [tank.fish],
    );
    await sql(
      "insert into feed_products(id,name,species,kind,listed) values('sample-grain','校验样品','turtle','meal',true)",
    );
    await sql(
      "insert into feed_grants(pet,product_id,allowed) values('moss','sample-grain',true)",
    );
    await sql(
      "insert into meal_templates values('lab-plan','空载校准样例','turtle',$1,'[]')",
      [
        JSON.stringify([
          {
            time: "16:00",
            grams: 7,
            product_id: "sample-grain",
            capacity: 1,
            preparation: "automatic",
          },
        ]),
      ],
    );
    await sql(
      "insert into meal_bindings values('lab-binding','moss','lab-plan',$1)",
      [day(now)],
    );
    // The admin landing also reads this ledger. Keep the calibration fixture
    // attached to the seeded turtle feeder instead of adding a partial plan.
    await sql(
      "update equipment_plans set data=jsonb_set(data, '{on_hand}', '1'::jsonb) where id='GH-040'",
    );
    await sql(
      "insert into equipment_assets values('test-device','GH-040',$1)",
      [
        JSON.stringify({
          ...fixture,
          state: "installed",
          calibration_due: null,
        }),
      ],
    );
  });
  async function equipment(patch: object) {
    await db.tx((sql) =>
      sql("update equipment_assets set data=$1 where id='test-device'", [
        JSON.stringify({ ...fixture, ...patch }),
      ]),
    );
  }
  const path = (op: Op, id = "") =>
    operations[op].path.replace("{id}", encodeURIComponent(id));
  const browser = (chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  const button = (scope: Page | Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });
  const csrf = new Map<Page, string>();
  async function act(
    page: Page,
    op: Op,
    trigger: Locator,
    id = "",
    expected = 200,
  ) {
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === path(op, id) &&
          r.request().method() === operations[op].method,
      ),
      trigger.click(),
    ]);
    const data = await response.json();
    assert.equal(
      response.status(),
      expected,
      op + " " + JSON.stringify(data.error),
    );
    if (op !== "staffLogin")
      assert.match(response.headers()["cache-control"] ?? "", /no-store/);
    return data;
  }
  async function direct(
    page: Page,
    op: Op,
    id = "",
    expected = 200,
    body?: object,
  ) {
    const r = await page.request.fetch(host + path(op, id), {
      method: operations[op].method,
      data: body,
      headers: { "x-csrf-token": csrf.get(page)! },
    });
    const data = await r.json();
    assert.equal(r.status(), expected, op + " " + JSON.stringify(data.error));
    return data;
  }

  async function login(role: keyof typeof staffKeys, width: number) {
    const page = await browser.newPage({
      locale: "zh-CN",
      timezoneId: "UTC",
      viewport: { width, height: 920 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(25000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(staffKeys[role]);
    const session = await act(page, "staffLogin", button(page, "进入工作台"));
    csrf.set(page, session.csrf);
    await button(page, "退出").waitFor();
    if (role === "finance") {
      await workspaceOptions(page, ["水族照护"]);
      await direct(page, "aquaticCareDesk", "", 403);
    } else {
      await act(
        page,
        "aquaticCareDesk",
        await workspaceTarget(page, "水族照护"),
      );
      await page
        .getByRole("heading", { name: "按缸核验与授权", level: 2 })
        .waitFor();
      await page.getByText(/精细计量设备尚未接入/).waitFor();
      await page.getByText("A 区 · 晒台缸", { exact: true }).waitFor();
    }
    return page;
  }
  const card = (p: Page, which: keyof typeof tank) =>
    p.locator(".farm-list > article").filter({
      hasText: which === "fish" ? "B 区 · 草景缸" : "A 区 · 晒台缸",
    });
  const refresh = (p: Page) =>
    act(p, "aquaticCareDesk", button(p.locator(".farm-banner"), "刷新"));
  const text = (card: Locator, t: string) => card.getByText(t, { exact: true });
  async function fit(p: Page, save = false) {
    const width = p.viewportSize()!.width;
    await p.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    const metrics = await p.evaluate(() => ({
      width: window.innerWidth,
      scroll: document.documentElement.scrollWidth,
      tooWide: [
        ...document.querySelectorAll(
          ".production :is(article,details[open],form,input,select)",
        ),
      ]
        .filter(
          (e) =>
            e.clientWidth > 0 &&
            e.scrollWidth > e.clientWidth + 2 &&
            !(e instanceof HTMLInputElement),
        )
        .map(
          (e) =>
            e.tagName +
            " " +
            e.className +
            " " +
            e.clientWidth +
            "/" +
            e.scrollWidth,
        ),
    }));
    assert.equal(metrics.width, width);
    assert.equal(metrics.scroll, width);
    assert.deepEqual(metrics.tooWide, []);
    assert.deepEqual(errors, []);
    const html = await p.content();
    for (const value of Object.values(staffKeys))
      assert.ok(!html.includes(value));
    if (save)
      await p.screenshot({
        path: join(shots, "aquatic-care-" + width + ".png"),
        animations: "disabled",
        caret: "hide",
        fullPage: true,
      });
  }
  async function observe(p: Page, kind: keyof typeof tank, stop = false) {
    const c = card(p, kind),
      panel = text(c, "记录现场手测");
    await panel.click();
    const common = {
      water_a_c: "24.2",
      water_b_c: "24.3",
      source:
        "模拟核对-" +
        (kind === "fish" ? "B" : "A") +
        (stop ? "-异常" : "-常规"),
    };
    const vals =
      kind === "fish"
        ? {
            ...common,
            tds_mg_l: "136",
            ammonia_mg_l: "0.02",
            nitrite_mg_l: "0.03",
          }
        : {
            ...common,
            basking_ir_c: "26.5",
            uv_index: "1.2",
            air_c: "24.6",
            humidity_percent: "61",
          };
    for (const [k, v] of Object.entries(vals))
      await c.locator('input[name="' + k + '"]').fill(v);
    await c.locator("select[name=water_level]").selectOption("ok");
    await c.locator("select[name=leak]").selectOption("clear");
    if (kind === "fish") {
      await c.getByText(/TDS 无法代替氨和亚硝酸盐检测/).waitFor();
      assert.equal(await c.locator("input[name=uv_index]").count(), 0);
      await c
        .locator("select[name=flow]")
        .selectOption(stop ? "stopped" : "verified");
    } else {
      await c.getByText(/红外温度和紫外线强度分开记录/).waitFor();
      assert.equal(await c.locator("input[name=ammonia_mg_l]").count(), 0);
    }
    await fit(p);
    await Promise.all([
      p.waitForResponse(
        (r) => new URL(r.url()).pathname === path("aquaticCareDesk"),
      ),
      act(p, "recordAquaticObservation", button(c, "保存手测记录"), tank[kind]),
    ]);
    await c.locator("summary").filter({ hasText: "最近手测" }).waitFor();
  }
  const keeper = await login("keeper", 1280),
    kt = card(keeper, "turtle"),
    kf = card(keeper, "fish");
  await observe(keeper, "turtle");
  await text(kt, "设备未验收、停用或校准到期 · 禁止执行").waitFor();
  await observe(keeper, "fish");
  await text(kf, "未授权 · 仅观察").waitFor();
  assert.equal(await text(kf, "登记人工观察计划").count(), 0);
  const admin = await login("admin", 1440),
    at = card(admin, "turtle");
  assert.equal(await text(at, "核验并授权龟粮餐表").count(), 0);
  const vet = await login("vet", 1440),
    vt = card(vet, "turtle"),
    vf = card(vet, "fish");
  await equipment({});
  await refresh(vet);
  await text(vt, "核验并授权龟粮餐表").click();
  await vt.locator("select[name=binding_id]").selectOption("lab-binding");
  await vt.locator("input[name=calibration]").fill("空载验证 A-07");
  const calibrate = vt.getByRole("checkbox", { name: /已核对本缸/ });
  assert.equal(
    await calibrate.evaluate(
      (el) => (el as HTMLInputElement).validity.valueMissing,
    ),
    true,
  );
  await calibrate.check();
  // The operator's still-open form may predate maintenance or expiry.
  await equipment({ calibration_due: day(now) });
  const denial = await act(
    vet,
    "approveAquaticCare",
    button(vt, "确认授权指定餐表"),
    tank.turtle,
    409,
  );
  assert.equal(denial.error.code, "AQUATIC_EQUIPMENT_REQUIRED");
  await vt.getByRole("alert").waitFor();
  await equipment({});
  await act(
    vet,
    "approveAquaticCare",
    button(vt, "确认授权指定餐表"),
    tank.turtle,
  );
  await text(vt, "已授权指定龟粮餐表").waitFor();
  await vt.getByText(/失联时到场隔离，切勿补发/).waitFor();
  await vt.getByText(/16:00 UTC · 7 克/).waitFor();
  await text(vf, "登记人工观察计划").click();
  await vf.getByText(/网关不支持精细计量/).waitFor();
  await vf.locator("input[name=time]").fill("16:00");
  await vf.locator("input[name=amount_mg]").fill("0.4");
  assert.ok(
    await vf
      .locator("input[name=amount_mg]")
      .evaluate((e) => !(e as HTMLInputElement).validity.valid),
  );
  await vf.locator("input[name=amount_mg]").fill("17");
  await vf.locator("input[name=calibration]").fill("人工复核 B-17");
  await vf.getByRole("checkbox", { name: /已核对本缸/ }).check();
  const body = await Promise.all([
    vet.waitForRequest(
      (r) =>
        new URL(r.url()).pathname === path("approveAquaticCare", tank.fish),
    ),
    act(vet, "approveAquaticCare", button(vf, "保存人工计划"), tank.fish),
  ]);
  const fishPlan = body[0].postDataJSON();
  assert.equal(fishPlan.amount_mg, 17);
  assert.equal("grams" in fishPlan, false);
  await vf.getByText(/17 毫克（人工）/).waitFor();
  await text(vf, "鱼群取食核对").waitFor();
  await vt.locator("summary").filter({ hasText: "最近手测" }).click();
  await vf.locator("summary").filter({ hasText: "最近手测" }).click();
  await vf.getByText(/氨（mg\/L） · 0.02/).waitFor();
  await fit(vet, true);
  await direct(keeper, "approveAquaticCare", tank.fish, 403, fishPlan);
  const ops = await login("operations", 1280);
  assert.equal(
    await ops
      .locator("summary")
      .filter({ hasText: /撤销当前授权|记录现场手测|鱼群取食核对/ })
      .count(),
    0,
  );
  await direct(ops, "approveAquaticCare", tank.fish, 403, fishPlan);
  await direct(ops, "revokeAquaticCare", tank.fish, 403, {
    authorization_id: fishPlan.request_id,
    reason: "越权验证",
  });
  await fit(ops);
  await refresh(keeper);
  await text(kf, "已登记 · 仅人工观察").waitFor();
  await observe(keeper, "fish", true);
  await text(kf, "等待现场复测").waitFor();
  await kf.getByRole("alert").filter({ hasText: "已报告停流" }).waitFor();
  await kf.getByText(/现场异常或资料缺失/).waitFor();
  assert.equal(await text(kf, "鱼群取食核对").count(), 0);
  await kf.locator("summary").filter({ hasText: "最近手测" }).click();
  await kf.getByText(/模拟核对-B-异常.*停流/).waitFor();
  await fit(keeper, true);
  await text(kt, "撤销当前授权").click();
  await kt.locator("input[name=reason]").fill("现场暂停，检查设备");
  await act(
    keeper,
    "revokeAquaticCare",
    button(kt, "确认撤销授权"),
    tank.turtle,
  );
  await kt.getByText(/现场暂停，检查设备/).waitFor();
  await kt.getByText(/失联时到场隔离/).waitFor();
  await login("finance", 1440);
  const records = await db.tx((sql) =>
    sql("select kind,reason from aquatic_authorizations order by kind"),
  );
  assert.deepEqual(records, [
    { kind: "fish", reason: "unsafe-observation" },
    { kind: "turtle", reason: "现场暂停，检查设备" },
  ]);
  assert.deepEqual(errors, []);
  console.log(
    "Aquatic care Chrome 1280/1440 passed · isolated app and DB, manual water measurements, calibration expiry, air loss, exact mg, stop warning, revocation and five staff roles.",
  );
} finally {
  process.chdir(work);
  await chrome?.close();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
