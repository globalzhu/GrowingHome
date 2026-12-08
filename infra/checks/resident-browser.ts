import {
  workspaceTarget,
  workspaceOptions,
  assertActiveRail,
} from "./workspace-nav";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type Page,
  type Locator,
} from "playwright-core";
import { operations } from "../../packages/contracts/operations";
import { DAY, day, nonce } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

import { carePhoto } from "../../tests/care-photo-fixture";
const root = await mkdtemp(join(tmpdir(), "gh-resident-"));
const db = await database(),
  staffKeys = {
    operations: nonce(),
    admin: nonce(),
    vet: nonce(),
    keeper: nonce(),
  };
const now = Date.now();
const app = await server(
  db,
  {
    now: () => now,
    local: true,
    secret: nonce(),
    staffKeys,
    mediaBase: "",
    mail: async () => {
      throw Error("Unexpected outbound email");
    },
  },
  root,
);
const shots = process.env.GH_RESIDENT_SHOTS;
let chrome: Browser | undefined;
const errors: string[] = [];
type Op = keyof typeof operations;

try {
  if (shots) await mkdir(shots, { recursive: true });
  await app.listen(0, "127.0.0.1");
  const host = await app.getUrl();
  // A disconnected empty habitat is a fixture. Every profile, photo, chart
  // and welfare mutation below goes through the real staff UI.
  await db.tx(async (sql) => {
    await sql(
      "insert into habitats(id,zone_id,name,kind) values('fern-den','garden','蕨叶小屋','rabbit')",
    );
  });
  async function pub(
    op: "pet" | "petProducts" | "residentAvatar",
    id: string,
    date?: string,
    status = 200,
  ) {
    const path =
      operations[op].path.replace("{id}", id) + (date ? "?date=" + date : "");
    const res = await fetch(host + path, { cache: "no-store" });
    assert.equal(res.status, status, path);
    return res.json();
  }
  const browser = (chrome = await chromium.launch({
    headless: true,
    ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
  }));
  const button = (scope: Page | Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });
  const dialog = (page: Page, name: string) =>
    page.getByRole("dialog", { name, exact: true });
  const view = (page: Page) => page.locator(".residents");
  const card = (page: Page, text: string) =>
    view(page).locator("article").filter({ hasText: text });
  async function act(page: Page, op: Op, trigger: Locator, id = "") {
    const spec = operations[op];
    const [res] = await Promise.all([
      page.waitForResponse(
        (r) =>
          (op === "saveResident" && !id
            ? new URL(r.url()).pathname.startsWith(spec.path.split("{id}")[0])
            : new URL(r.url()).pathname === spec.path.replace("{id}", id)) &&
          r.request().method() === spec.method,
      ),
      trigger.click(),
    ]);
    const data = await res.json();
    assert.equal(res.status(), 200, op + " " + JSON.stringify(data.error));
    return data;
  }
  async function open(page: Page, label: string, op: Op) {
    const result = await act(page, op, await workspaceTarget(page, label));
    await view(page).waitFor();
    await assertActiveRail(page);
    return result;
  }
  async function fits(page: Page, photo: string) {
    const widths = await page.evaluate(async () => {
      await document.fonts.ready;
      return [
        window.innerWidth,
        document.documentElement.scrollWidth,
        ...[...document.querySelectorAll("dialog[open]")].map(
          (x) => x.scrollWidth - x.clientWidth,
        ),
      ];
    });
    assert.equal(widths[0], page.viewportSize()!.width);
    assert.ok(
      widths[1] <= widths[0] && widths.slice(2).every((n) => n === 0),
      photo + " overflow " + widths,
    );
    assert.deepEqual(errors, []);
    if (shots)
      await page.screenshot({
        path: join(shots, photo + ".png"),
        caret: "hide",
        animations: "disabled",
        fullPage: false,
      });
  }
  async function login(role: keyof typeof staffKeys, width = 1280) {
    const page = await browser.newPage({
      locale: "zh-CN",
      timezoneId: "UTC",
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
      acceptDownloads: true,
    });
    page.setDefaultTimeout(15000);
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(staffKeys[role]);
    await act(page, "staffLogin", button(page, "进入工作台"));
    await button(page, "退出").waitFor();
    return page;
  }
  const ops = await login("operations");
  await workspaceOptions(ops, ["健康记录", "福利管理"]);
  await open(ops, "住户档案", "residentDesk");
  const privateOrigin = "合作救助机构转入",
    privateNote = "当班复核记录仅在内部保存";
  await button(ops, "新增住户").click();
  const create = dialog(ops, "新增住户");
  await create.getByLabel("住户名字").fill("阿蕨");
  await create.getByLabel("所属小屋").selectOption("fern-den");
  await create.getByLabel("品种").fill("垂耳兔");
  await create.getByLabel("性别").selectOption("female");
  await create.getByLabel("估计出生日期").fill(day(now - 400 * DAY));
  await create.getByLabel("入园日期").fill(day(now - DAY));
  await create.getByLabel("来源").fill(privateOrigin);
  await create.getByLabel("性格标签").fill("好奇、安静");
  await create.getByLabel("公开介绍").fill("喜欢在树荫下打盹。");
  await act(ops, "saveResident", button(create, "创建档案"));
  const fern = card(ops, "阿蕨");
  await fern.getByText("休养中", { exact: true }).waitFor();
  const [{ id }] = await db.tx((sql) =>
    sql("select id from pets where habitat='fern-den'"),
  );
  const first = await pub("pet", id);
  assert.equal(first.species, "rabbit");
  assert.equal(first.health, "resting");
  assert.deepEqual(first.tags, ["好奇", "安静"]);
  assert.ok(first.age_estimated);
  assert.ok(!JSON.stringify(first).includes(privateOrigin));
  await view(ops).getByRole("searchbox").fill("阿蕨");
  await button(fern, "编辑档案").click();
  const edit = dialog(ops, "编辑档案");
  assert.ok(await edit.getByLabel("入园日期").isDisabled());
  await edit.getByLabel("公开介绍").fill("喜欢观察新叶。");
  await act(ops, "saveResident", button(edit, "保存档案"), id);
  await fern.waitFor();
  assert.equal((await pub("pet", id)).intro, "喜欢观察新叶。");
  await button(fern, "管理头像").click();
  const photo = dialog(ops, "管理头像");
  await photo.getByLabel("选择头像照片").setInputFiles({
    name: "sample.png",
    mimeType: "image/png",
    buffer: Buffer.from(carePhoto, "base64"),
  });
  await photo.getByAltText("待公开头像预览").waitFor();
  assert.ok(await button(photo, "发布头像").isDisabled());
  await photo.getByLabel(/已核对画面/).check();
  await act(ops, "residentPhoto", button(photo, "发布头像"), id);
  await fern.getByAltText("阿蕨 的头像").waitFor();
  await fits(ops, "resident-profile");
  const photoId = (await pub("pet", id)).photo_id;
  assert.ok((await pub("residentAvatar", photoId)).image_base64);
  await button(fern, "管理头像").click();
  await photo.getByLabel("撤回现有头像").check();
  await photo.getByLabel("确认撤回公开头像").check();
  await act(ops, "residentPhoto", button(photo, "确认撤回"), id);
  assert.equal((await pub("pet", id)).photo_id, null);
  await pub("residentAvatar", photoId, undefined, 404);
  const vet = await login("vet");
  await open(vet, "住户档案", "residentDesk");
  await view(vet).getByText("兽医只读").waitFor();
  for (const name of ["新增住户", "编辑档案", "管理头像"])
    assert.equal(await button(vet, name).count(), 0);
  await act(vet, "welfareDesk", button(card(vet, "阿蕨"), "查看福利管理"));
  const picker = view(vet).getByLabel("选择住户");
  await picker.waitFor();
  assert.equal(await picker.inputValue(), id);
  await button(vet, "恢复在园").click();
  const resume = dialog(vet, "恢复在园");
  await resume.getByLabel("已核对住户状态和影响").check();
  await button(resume, "提交状态变更").click();
  await resume.getByText(/请先在福利管理中审核/).waitFor();
  await button(resume, "关闭").click();
  async function status(title: string, who: string, away = false) {
    await button(view(vet), title).click();
    const box = dialog(vet, title);
    if (away) {
      await box
        .getByLabel("预计回园时间（UTC）")
        .fill(new Date(now + DAY).toISOString().slice(0, 16));
      await box
        .getByLabel("公开说明（选填）")
        .fill("短期外出，请留意预计回园时间。");
      await fits(vet, "resident-away");
    }
    const submit = button(box, "提交状态变更");
    assert.ok(await submit.isDisabled());
    await box.getByLabel("已核对住户状态和影响").check();
    const result = await act(vet, "setResidence", submit, who);
    await box.waitFor({ state: "hidden" });
    await picker.waitFor();
    assert.equal(await picker.inputValue(), who);
    return result;
  }
  async function policy(who: string, allowSnack: boolean) {
    await button(view(vet), "编辑福利策略").click();
    const box = dialog(vet, "编辑福利策略");
    await box.getByLabel("允许照护人员安排限额内的零食").setChecked(allowSnack);
    await box.getByLabel("允许家人加入正餐见证").check();
    await box.getByLabel("每日零食份数").fill("5");
    await box.getByLabel("体重上限（克）").clear();
    await box.getByLabel("体重下限（克）").fill("4000");
    await box.getByText(/请成对填写/).waitFor();
    await box.getByLabel("体重上限（克）").fill("4500");
    const submit = button(box, "保存福利策略");
    assert.ok(await submit.isDisabled());
    await box.getByLabel("已核对策略和照护影响").check();
    const data = await act(vet, "saveWelfare", submit, who);
    await box.waitFor({ state: "hidden" });
    await picker.waitFor();
    return data;
  }
  await policy(id, false);
  assert.equal((await status("恢复在园", id)).health, "active");
  const next = day(now + 3 * DAY);
  // The public catalogue has retired. Verify availability on the actual
  // witness feed and cross-check each eligible row against its scheduled meal.
  const guest = await fetch(host + operations.guest.path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(guest.status, 200);
  const token = (await guest.json()).access_token;
  async function plan(who: string, date: string) {
    const response = await fetch(
      host + operations.watchMeals.path.replace("{id}", who),
      { headers: { authorization: "Bearer " + token } },
    );
    assert.equal(response.status, 200);
    const { items } = await response.json();
    assert.doesNotMatch(
      JSON.stringify(items),
      /amount_minor|price|order_id|capacity/,
    );
    return items.filter(
      (meal: { due_ms: number }) => day(meal.due_ms) === date,
    ) as { id: string; can_join: boolean; state: string }[];
  }
  assert.equal(
    (await pub("petProducts", id, next, 410)).error.code,
    "COMPANION_COMMERCE_RETIRED",
  );
  // Uncommissioned rooms remain offline even after a veterinary release.
  assert.deepEqual(
    (await plan(id, next)).filter((m) => m.can_join),
    [],
  );
  await picker.selectOption("pip");
  await policy("pip", false);
  const planned = await plan("pip", next);
  const joinable = planned.filter((m) => m.can_join).map((m) => m.id);
  assert.equal(joinable.length, 1);
  assert.deepEqual(
    await db.tx((sql) =>
      sql("select kind from slots where pet='pip' and id=any($1::text[])", [
        joinable,
      ]),
    ),
    [{ kind: "meal" }],
  );
  await act(vet, "residentDesk", button(vet, "查看健康记录"));
  await button(vet, "新增记录").click();
  assert.equal(await picker.inputValue(), "pip");
  const entry = dialog(vet, "新增健康记录");
  await entry.getByLabel("体重（克）").fill("5000");
  await entry.getByLabel("内部记录").fill(privateNote);
  assert.equal(await entry.getByLabel("公开摘要").inputValue(), "");
  const saved = await act(
    vet,
    "saveVetRecord",
    button(entry, "保存记录"),
    "pip",
  );
  await card(vet, privateNote).getByText("仅内部").waitFor();
  const pet = async () => pub("pet", "pip");
  assert.ok(!JSON.stringify(await pet()).includes(privateNote));
  assert.equal((await pet()).health_records.length, 0);
  await button(card(vet, privateNote), "更正").click();
  const change = dialog(vet, "更正健康记录");
  await change.getByLabel("公开摘要").selectOption("recorded");
  await change.getByLabel("更正原因").fill("核实后公开体重");
  const revised = await act(
    vet,
    "saveVetRecord",
    button(change, "保存更正"),
    "pip",
  );
  assert.equal(revised.version, 2);
  assert.equal((await pet()).health_records[0].grams, 5000);
  assert.ok(!JSON.stringify(await pet()).includes(privateNote));
  await card(vet, privateNote).getByText("公开 · 已记录").waitFor();
  await fits(vet, "resident-health");
  await act(
    vet,
    "vetHistory",
    button(card(vet, privateNote), "版本记录"),
    saved.id,
  );
  const history = dialog(vet, "版本记录");
  await history.getByText(/第 1 版/).waitFor();
  await history.getByText(/第 2 版/).waitFor();
  await button(history, "关闭").click();
  await act(vet, "welfareDesk", button(vet, "查看福利管理"));
  const adjusted = await policy("pip", true);
  assert.equal(adjusted.weight_alert, true);
  assert.equal(adjusted.usage.limit, 2);
  await view(vet)
    .getByText(/每日零食上限已减半至/)
    .waitFor();
  assert.equal((await pet()).welfare.usage.limit, 2);
  await fits(vet, "resident-welfare");
  await status("暂停互动与投喂", "pip");
  assert.equal((await pet()).health, "resting");
  assert.deepEqual(
    (await plan("pip", next)).map((m) => [m.id, m.can_join, m.state]),
    joinable.map((id) => [id, false, "paused"]),
  );
  await status("恢复在园", "pip");
  await status("登记外出", "pip", true);
  assert.equal((await pet()).health, "away");
  assert.deepEqual(
    (await plan("pip", day(now))).filter((m) => m.can_join),
    [],
  );
  // Future meals remain scheduled. They can be joined only after confirmed return.
  assert.deepEqual(
    (await plan("pip", next)).map((m) => [m.id, m.can_join, m.state]),
    joinable.map((id) => [id, false, "paused"]),
  );
  await status("确认回园", "pip");
  assert.deepEqual(
    (await plan("pip", next)).filter((m) => m.can_join).map((m) => m.id),
    joinable,
  );
  assert.equal((await pet()).health, "active");
  const admin = await login("admin", 1440);
  await open(admin, "福利管理", "welfareDesk");
  const selected = view(admin).getByLabel("选择住户");
  await selected.waitFor();
  assert.equal(
    await selected.inputValue(),
    "pip",
    "Prioritize the resident with a weight alert",
  );
  await fits(admin, "resident-desktop");
  await act(vet, "residentDesk", button(vet, "查看健康记录"));
  await button(card(vet, privateNote), "撤回").click();
  const remove = dialog(vet, "撤回健康记录");
  await remove.getByLabel("撤回原因").fill("复核后撤回本次称重");
  await remove.getByLabel("确认撤回这条记录").check();
  await act(vet, "withdrawVetRecord", button(remove, "撤回记录"), saved.id);
  await card(vet, privateNote).getByText("已撤回").waitFor();
  assert.equal((await pet()).welfare.usage.limit, 5);
  assert.deepEqual((await pet()).health_records, []);
  const keeper = await login("keeper");
  await workspaceOptions(keeper, ["住户档案", "健康记录", "福利管理"]);
  await workspaceOptions(keeper, [], ["照护排期"]);
  const audit = await db.tx((sql) =>
    sql("select actor,action,target,detail from audit"),
  );
  for (const v of [privateOrigin, privateNote, carePhoto])
    assert.ok(!JSON.stringify(audit).includes(v));
  for (const action of [
    "saveResident",
    "residentPhoto",
    "saveVetRecord",
    "withdrawVetRecord",
    "saveWelfare",
    "setResidence",
  ])
    assert.ok(
      audit.some((a) => a.action === action),
      action,
    );
  assert.deepEqual(errors, []);
  console.log(
    "Resident desk passed in 1280px and 1440px Chrome: roles, profiles and photo revocation, clinical privacy, version history, weight budgets, onboarding, pause, return and free witness eligibility.",
  );
} finally {
  await chrome?.close();
  await app.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
