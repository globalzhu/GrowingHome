// Exercise the production admin bundle against a temporary database and simulated cohort.
// No writes to preview data, persistent caches or staff credentials.
import {
  workspaceLanding,
  workspaceTarget,
  openWorkspace,
} from "./workspace-nav";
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
import { DAY, nonce, uuid } from "../../services/api/base";
import { database } from "../../services/api/db";
import { server } from "../../services/api/server";

const root = await mkdtemp(join(tmpdir(), "gh-lineage-"));
const work = process.cwd(),
  shots = process.env.GH_LINEAGE_SHOTS;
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
const evidence = "private-evidence",
  privateValues = [evidence, ...Object.values(staffKeys)];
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
    page.setDefaultTimeout(12000);
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (r) => {
      if (
        [
          path("catalogueDesk"),
          path("feedingDesk"),
          path("visitDesk"),
          path("mealMessageDesk"),
        ].includes(new URL(r.url()).pathname)
      )
        errors.push("obsolete desk");
      if (!["admin", "finance"].includes(role) && r.url().endsWith("/report"))
        errors.push("unauthorized report");
    });
    await page.goto(host + "/staff/");
    await page.getByLabel("当班角色").selectOption(role);
    await page.getByLabel("本地开发密码").fill(staffKeys[role]);
    const session = await act(page, "staffLogin", button(page, "进入工作台"));
    csrf.set(page, session.csrf);
    await button(page, "退出").waitFor();
    await workspaceLanding(page, role);
    if (role === "admin") await openWorkspace(page, "养殖经营");
    return page;
  }
  async function fits(page: Page) {
    const sizes = await page.evaluate(async () => {
      await document.fonts.ready;
      return {
        w: innerWidth,
        doc: document.documentElement.scrollWidth,
        modal: [...document.querySelectorAll("dialog[open]")].map(
          (r) => r.scrollWidth - r.clientWidth,
        ),
      };
    });
    assert.ok(
      sizes.w === page.viewportSize()!.width &&
        sizes.doc <= sizes.w &&
        sizes.modal.every((x) => x <= 1),
      "Overflow " + JSON.stringify(sizes),
    );
    assert.deepEqual(errors, []);
  }
  const admin = await login("admin", 1280);
  await db.tx(async (sql) => {
    await sql(
      "insert into habitats(id,zone_id,name,kind) values('nursery','wetland','Nursery','turtle')",
    );
    await sql(
      "insert into pets(id,habitat,name,species,zone,policy) values('sprout','nursery','Sprout','turtle','wetland','{}')",
    );
  });
  const now = Date.now();
  const earlier = (days: number) => now - days * DAY;
  const formDate = (days: number) =>
    new Date(earlier(days)).toISOString().slice(0, 16);
  const input = (name: string) => admin.locator(`[name="${name}"]`);
  const tag = "亲本甲";
  const batch = (
    await direct(admin, "createFarmBatch", "", 200, {
      request_id: uuid(),
      mode: "simulation",
      name: "亲本留种组",
      species: "剃刀龟",
      started_ms: earlier(100),
      source: "private-source-58",
    })
  ).id;
  const animal = (
    await direct(admin, "createFarmAnimal", batch, 200, {
      request_id: uuid(),
      source: "private-source-58",
      tag,
      pet: "moss",
      started_ms: earlier(100),
    })
  ).id;
  const write = (
    kind: string,
    days: number,
    extra: Record<string, unknown> = {},
  ) =>
    direct(admin, "recordFarmGrowth", animal, 200, {
      kind,
      request_id: uuid(),
      at_ms: earlier(days),
      note: "private-note",
      source: "private-source-58",
      evidence_ref: evidence,
      ...extra,
    });
  const original = (await write("growth", 90, { weight_g: 57 })).id;
  await write("growth", 89, { weight_g: 61, corrects: original });
  await write("adult", 80);
  await write("grade", 70, { grade: "premium" });
  await write("grade", 65, {
    classification: "ai",
    grade: "standard",
    model_version: "private-model",
  });
  await write("disposition", 60, { disposition: "breeding" });
  await act(admin, "farmingDesk", button(admin, "真实经营"));
  await act(admin, "farmingDesk", button(admin, "模拟数据"));
  const card = (p: Page, label = tag) =>
    p.getByRole("article", { name: label, exact: true });
  const preview = async (p: Page) => {
    const parent = card(p);
    const opener = parent
      .locator("summary")
      .filter({ hasText: "脱敏履历与分享" });
    const result = await act(p, "previewPassport", opener, animal);
    const view = opener.locator("..");
    await view.getByText(/61 克/).waitFor();
    return { view, result };
  };
  const { view, result } = await preview(admin);
  const redact = (v: unknown) => {
    const raw = JSON.stringify(v);
    for (const secret of [
      ...privateValues,
      original,
      animal,
      batch,
      tag,
      "private-source-58",
      "private-note",
      "private-model",
      "moss",
      "admin",
      "breeding",
      "standard",
      "57 克",
    ])
      assert.ok(
        !raw.includes(secret),
        "Passport included a private or superseded field",
      );
  };
  redact(result);
  redact(await view.innerText());
  assert.deepEqual(
    result.preview.records.map((r: any) => r.kind),
    ["growth", "adult", "grade"],
  );
  assert.equal(result.preview.records[0].revision, true);
  assert.equal(result.preview.records[0].weight_g, 61);
  const guest = await browser.newPage();
  const publicCache: string[] = [];
  async function checkPublic(token: string, status = 200) {
    const response = await guest.request.get(
      host + path("publicPassport", token),
    );
    assert.equal(response.status(), status);
    publicCache.push(response.headers()["cache-control"] ?? "");
    if (status === 200) {
      const body = await response.json();
      redact(body);
      assert.deepEqual(body, result.preview);
    }
  }
  async function publish(name: string) {
    const saved = await act(
      admin,
      "publishPassport",
      button(view, name),
      animal,
    );
    assert.match(saved.path, /^\/record\/[a-zA-Z0-9_-]{43}$/);
    const link = view.locator(`a[href$="${saved.path}"]`);
    await link.waitFor();
    assert.equal(
      new URL((await link.getAttribute("href"))!).pathname,
      saved.path,
    );
    await fits(admin);
    return saved.path.split("/").pop()!;
  }
  const token = await publish("生成 7 天只读链接");
  await checkPublic(token);
  const replacement = await publish("换发链接并撤销旧链接");
  await checkPublic(token, 404);
  await checkPublic(replacement);
  await act(admin, "revokePassport", button(view, "撤销分享"), animal);
  await button(view, "生成 7 天只读链接").waitFor();
  assert.equal(await view.locator("a").count(), 0);
  await checkPublic(replacement, 404);
  await guest.close();

  const first = await act(
    admin,
    "broodDesk",
    button(card(admin), "查看种源与繁殖"),
  );
  assert.equal(first.candidates.length, 1);
  assert.equal(first.candidates[0].grade, "premium");
  await input("name").waitFor();
  assert.equal(await input("species").inputValue(), "剃刀龟");
  for (const role of ["dam", "sire"]) {
    assert.equal(
      await input(role).inputValue(),
      "",
      "Navigating from a parent must not infer sex",
    );
    assert.equal(await input(role + "_unknown").isVisible(), true);
  }
  await input("name").fill("春季子代组");
  await input("source").fill("模拟种源记录 A-01");
  await input("started").fill(formDate(40));
  await input("hatched").fill(formDate(10));
  await input("dam").selectOption(animal);
  assert.equal(await input("sire").inputValue(), "");
  await input("sire_unknown").fill("原始记录未注明");
  await input("tags").fill("子代甲\n子代乙\n子代丙");
  const link = admin.getByRole("checkbox", { name: /为子代关联已有观察个体/ });
  const confirm = admin.getByRole("checkbox", { name: /已逐只核对/ });
  const pick = (name: string) => admin.getByLabel(name + " · 观察个体");
  assert.equal(await link.isChecked(), false);
  assert.equal(await pick("子代甲").count(), 0);
  await act(admin, "farmingDesk", link);
  for (const name of ["子代甲", "子代乙", "子代丙"]) {
    assert.equal(await pick(name).inputValue(), "");
    assert.equal(await pick(name).locator("option[value=moss]").count(), 0);
  }
  await pick("子代乙").selectOption("sprout");
  await admin
    .getByText("子代乙 → Sprout · turtle · sprout · 小屋 nursery", {
      exact: true,
    })
    .waitFor();
  assert.equal(
    await pick("子代甲").locator("option[value=sprout]").isDisabled(),
    true,
  );
  assert.equal(await confirm.isChecked(), false);
  assert.equal(
    await confirm.evaluate((e: HTMLInputElement) => e.validity.valueMissing),
    true,
  );
  await confirm.check();
  await input("tags").fill("子代乙\n子代甲\n子代丙");
  assert.equal(await pick("子代乙").inputValue(), "");
  assert.equal(await pick("子代甲").inputValue(), "");
  assert.equal(await confirm.count(), 0);
  await pick("子代甲").selectOption("sprout");
  await confirm.check();
  await link.uncheck();
  assert.equal(await pick("子代甲").count(), 0);
  await act(admin, "farmingDesk", link);
  assert.equal(await pick("子代甲").inputValue(), "");
  await pick("子代甲").selectOption("sprout");
  await confirm.check();
  await pick("子代甲").selectOption("");
  assert.equal(await confirm.count(), 0);
  await pick("子代甲").selectOption("sprout");
  assert.equal(await confirm.isChecked(), false);
  await confirm.check();
  await fits(admin);
  const built = await act(
    admin,
    "createBrood",
    button(admin, "确认建立模拟批次"),
  );
  const cohort = admin
    .getByRole("article")
    .filter({ has: admin.getByRole("heading", { name: "春季子代组" }) });
  await cohort.waitFor();
  assert.match(
    await cohort.innerText(),
    /父本\s*·\s*未知\s*·\s*原始记录未注明/,
  );
  for (const child of ["子代甲", "子代乙", "子代丙"])
    await cohort.getByRole("button", { name: new RegExp(child) }).waitFor();
  const accounting = cohort.locator("summary").filter({ hasText: "繁殖投入" });
  await accounting.click();
  await input("voucher").fill("模拟凭据 L-100");
  await input("when").fill(formDate(20));
  await input("amount").fill("10.01");
  await fits(admin);
  await act(admin, "allocateBroodCost", button(cohort, "保存并分摊"), built.id);
  await accounting.filter({ hasText: /1 笔/ }).waitFor();
  await accounting.click();
  await cohort.getByText(/模拟凭据 L-100/).waitFor();
  const costs = await cohort.innerText();
  assert.equal((costs.match(/3\.34/g) ?? []).length, 2);
  assert.equal((costs.match(/3\.33/g) ?? []).length, 1);
  const [{ batch_id }] = await db.tx((sql) =>
    sql("select batch_id from farm_broods where id=$1", [built.id]),
  );
  const sub = await direct(admin, "farmingReport", batch_id, 200);
  assert.equal(sub.summary.actual_minor, 1001);
  assert.equal(sub.summary.early_sold, 0);
  assert.equal(sub.animals.length, 3);
  assert.deepEqual(
    Object.fromEntries(
      sub.animals.map((a: { tag: string; pet: string | null }) => [
        a.tag,
        a.pet,
      ]),
    ),
    {
      子代甲: "sprout",
      子代乙: null,
      子代丙: null,
    },
  );
  await button(cohort, "子代甲 · 在养 · 观察编号 sprout").waitFor();
  assert.deepEqual(
    sub.animals.map((a: any) => a.summary.actual_minor).sort(),
    [333, 334, 334],
  );
  assert.equal(
    (await direct(admin, "farmingReport", batch, 200)).summary.actual_minor,
    0,
  );
  await fits(admin);
  async function shot(p: Page, name: string) {
    await fits(p);
    if (shots)
      await p.screenshot({
        path: join(shots, "lineage-" + name + ".png"),
        animations: "disabled",
        fullPage: true,
      });
  }
  await shot(admin, "1280");
  async function jump(p: Page, control: Locator, label: string) {
    await act(p, "farmingDesk", control);
    await card(p, label).getByText("当前定位", { exact: true }).waitFor();
    await fits(p);
  }
  await jump(admin, button(cohort, "亲本留种组 / 亲本甲"), tag);
  const history = await act(
    admin,
    "careHistory",
    button(card(admin), "追溯照护记录"),
    animal,
  );
  assert.equal(history.batch, "亲本留种组");
  assert.equal(history.tag, tag);
  assert.equal(history.linked, true);
  await admin.getByRole("heading", { name: tag + " 的照护记录" }).waitFor();
  assert.equal(await admin.getByLabel("选择个体").inputValue(), animal);
  await fits(admin);
  await jump(admin, button(admin, "查看个体档案"), tag);
  await act(admin, "broodDesk", button(card(admin), "查看种源与繁殖"));
  await jump(admin, button(cohort, "子代乙 · 在养"), "子代乙");
  const childId = sub.animals.find(
    (a: { tag: string }) => a.tag === "子代乙",
  ).id;
  const childHistory = await act(
    admin,
    "careHistory",
    button(card(admin, "子代乙"), "追溯照护记录"),
    childId,
  );
  assert.equal(childHistory.batch, "春季子代组");
  assert.equal(childHistory.tag, "子代乙");
  assert.equal(childHistory.linked, false);
  await admin.getByText(/未关联可核验的小屋资料/).waitFor();
  assert.equal(await admin.getByLabel("选择个体").inputValue(), childId);
  await fits(admin);
  await jump(admin, button(admin, "查看个体档案"), "子代乙");

  const finance = await login("finance", 1440);
  const ledger = await act(
    finance,
    "broodDesk",
    await workspaceTarget(finance, "种源与繁殖"),
  );
  assert.equal(ledger.items[0].costs[0].amount_minor, 1001);
  await finance.getByText(/繁殖投入 · 1 笔/).click();
  await finance.getByText(/模拟凭据 L-100/).waitFor();
  assert.equal(await button(finance, "保存并分摊").count(), 0);
  await shot(finance, "1440");
  await jump(finance, button(finance, "亲本留种组 / 亲本甲"), tag);
  await direct(finance, "previewPassport", animal, 403);
  const vet = await login("vet", 1440);
  const limited = await act(
    vet,
    "broodDesk",
    await workspaceTarget(vet, "种源与繁殖"),
  );
  assert.equal(limited.items[0].costs, null);
  assert.doesNotMatch(
    await vet.locator("main").innerText(),
    /模拟凭据 L-100|保存并分摊|登记繁殖批次/,
  );
  await jump(vet, button(vet, "亲本留种组 / 亲本甲"), tag);
  const vetView = await preview(vet);
  redact(vetView.result);
  assert.equal(await button(vetView.view, "生成 7 天只读链接").count(), 0);
  await direct(vet, "publishPassport", animal, 403, { confirmed: true });
  await fits(vet);
  for (const policy of publicCache) assert.match(policy, /no-store/);
  assert.deepEqual(errors, []);
  console.log(
    "Lineage Chrome 1280/1440 passed: explicit parent selection, optional verified child linkage, unknown sire, three independent children, conserved costs, parent and child jumps, redacted preview, rotation, revocation and role boundaries.",
  );
} finally {
  await chrome?.close();
  app?.getHttpServer().closeAllConnections?.();
  await app?.close();
  await db.close();
  await rm(root, { recursive: true, force: true });
}
