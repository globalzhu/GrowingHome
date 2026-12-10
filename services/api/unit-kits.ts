import type { Op } from "../../packages/contracts/registry";
import {
  equipmentChange,
  type EquipmentSnapshot as Stock,
} from "../../packages/contracts/equipment";
import {
  kit as schema,
  type Kit,
  type KitCommand,
} from "../../packages/contracts/kits";
import { day, deny, sha, uuid, type Context } from "./base";
import { available, planKit, spaceWarning } from "./kit-planner";
import { equipment, kitInventory } from "./equipment";
import {
  requireCatalogSection,
  staffCatalogPage,
  staffSearch,
} from "./staff-catalog-page";
function check(test: unknown, code: string): asserts test {
  if (!test) deny(409, "KIT_" + code);
}
const unique = (ids: string[]) => new Set(ids).size === ids.length;
const assigned = (k: Kit) => [
  k.unit.container,
  ...k.parts.filter((x) => x.role !== "tool").map((x) => x.asset),
];
const orders = (k: Kit) => [...k.pending, ...k.issued];
function sync(k: Kit, s: Pick<Stock, "assets" | "orders">) {
  for (const a of s.assets)
    if (
      a.order_id &&
      orders(k).includes(a.order_id) &&
      !k.parts.some((x) => x.asset === a.id)
    )
      k.parts.push({ asset: a.id, role: "use" });
  const blocks: string[] = [];
  if (k.unit.purpose !== "bench" && spaceWarning(k.unit))
    blocks.push("容器空间不足，禁止正式饲养启用");
  if (
    k.unit.purpose !== "bench" &&
    (k.profile === "unknown" ||
      (k.profile === "other" && k.unit.habitat === "auto"))
  )
    blocks.push("需先确认适用的饲养环境");
  if (!k.parts.some((x) => x.role === "use")) blocks.push("尚未选用设备");
  for (const id of orders(k)) {
    const o = s.orders.find((x) => x.id === id);
    if (!o || o.in_transit || o.cancelled)
      blocks.push((o?.reference ?? "采购项") + "待核对入库");
  }
  const waiting = k.parts.filter(
    (x) =>
      s.assets.find((a) => a.id === x.asset)?.inventory?.in_stock === false,
  );
  if (waiting.length) blocks.push("已购待入库 " + waiting.length + " 件");
  const uses = [
    k.unit.container,
    ...k.parts.filter((x) => x.role === "use").map((x) => x.asset),
  ];
  const invalid = uses.filter((id) => {
    const a = s.assets.find((x) => x.id === id);
    return (
      !a ||
      !available(a) ||
      a.inventory?.in_stock === false ||
      a.inventory?.condition !== "normal" ||
      a.online === false ||
      a.maintenance_due_now
    );
  });
  if (invalid.length)
    blocks.push("待核验的在用设备及容器共 " + invalid.length + " 件");
  k.blocks = blocks;
  return k;
}
async function roomAssets(c: Context) {
  const q = staffSearch(c.query.q);
  const page = staffCatalogPage(c, "room-assets", q);
  const stored =
    "data->>'state' not in ('retired','returned') and coalesce((data#>>'{inventory,in_stock}')::boolean,true)";
  const items = await c.sql(
    `select id,data->>'model' model,0 as rank from equipment_assets where ${stored}
    and ($1::text is null or id>$1) and ($2='' or strpos(lower(concat_ws(' ',id,data->>'model')),lower($2))>0)
    order by id limit $3`,
    [page.id, q, page.size + 1],
  );
  const [counts] =
    await c.sql(`select count(*) filter(where ${stored})::int stored,
    count(*) filter(where ${stored} and coalesce(data#>>'{inventory,condition}','unchecked')='unchecked')::int unchecked,
    (count(*) filter(where data->>'state' not in ('retired','returned') and data#>>'{inventory,in_stock}'='false')
      + (select coalesce(sum((data->>'in_transit')::int),0) from equipment_orders))::int in_transit from equipment_assets`);
  return {
    items: [],
    next_cursor: page.next(items),
    inventory: { ...counts, items: items.slice(0, page.size) },
  };
}
export async function unitKits(op: Op, c: Context) {
  if (op !== "kitList" && op !== "kitChange" && op !== "kitCatalog") return;
  if (c.staff?.actor !== "admin") deny(403, "FORBIDDEN");
  const { sql, now } = c;
  if (op === "kitList") requireCatalogSection(c);
  if (op === "kitList" && c.query.section === "room-assets")
    return roomAssets(c);
  if (op === "kitList" && c.query.section !== undefined) {
    if (c.query.section !== "units") deny(422, "INVALID_QUERY");
    const q = staffSearch(c.query.q);
    const selectedId = staffSearch(c.query.selected);
    const page = staffCatalogPage(c, "units", q);
    const rows = await sql(
      `select id,data,(data->>'updated')::float8 as rank from gh_unit_kits
       where ($1::bigint is null or ((data->>'updated')::bigint,id)<($1,$2))
         and ($3='' or strpos(lower(concat_ws(' ',id,data#>>'{unit,name}',data#>>'{unit,species}')),lower($3))>0)
       order by (data->>'updated')::bigint desc,id desc limit $4`,
      [page.rank, page.id, q, page.size + 1],
    );
    const kits: Kit[] = rows
      .slice(0, page.size)
      .map((r) => schema.parse(r.data));
    let selected: Kit | null = null;
    if (selectedId && !kits.some((k) => k.id === selectedId)) {
      const [found] = await sql("select data from gh_unit_kits where id=$1", [
        selectedId,
      ]);
      if (found) selected = schema.parse(found.data);
    }
    const relevant = selected ? [...kits, selected] : kits;
    const stock = await kitInventory(
      c,
      [
        ...new Set(
          relevant.flatMap((k) => [
            k.unit.container,
            ...k.parts.map((p) => p.asset),
          ]),
        ),
      ],
      [...new Set(relevant.flatMap(orders))],
    );
    const items = kits.map((k) => sync(k, stock));
    if (selected) sync(selected, stock);
    const details =
      c.query.room === "1"
        ? Object.fromEntries(
            items.map((k) => [
              k.id,
              {
                container:
                  stock.assets.find((a) => a.id === k.unit.container)?.model ??
                  k.unit.container,
                pending:
                  k.parts.filter(
                    (p) =>
                      stock.assets.find((a) => a.id === p.asset)?.inventory
                        ?.in_stock === false,
                  ).length +
                  stock.orders
                    .filter((o) => orders(k).includes(o.id))
                    .reduce((n, o) => n + o.in_transit, 0),
              },
            ]),
          )
        : undefined;
    const [totals] = await sql(`select count(*)::int units,
      coalesce(sum((data#>>'{unit,count}')::int) filter(where data#>>'{unit,purpose}'='occupied'),0)::int housed from gh_unit_kits`);
    return { items, next_cursor: page.next(rows), selected, totals, details };
  }
  const stock = async () =>
    (await equipment("equipmentDesk", {
      ...c,
      query: { view: "kit-management" },
    })) as Stock;
  const s = await stock();
  if (op === "kitCatalog") {
    const { name, container, request_id } = c.body;
    const prev = await sql(
      "select id,data from equipment_plans where data->>'notes'=$1",
      ["套装目录 " + request_id],
    );
    if (prev[0]) {
      check(
        prev[0].data.name === name &&
          container === (prev[0].data.zone === "饲养容器"),
        "REPLAY",
      );
      return { plan: prev[0].id };
    }
    check(
      !s.plans.some((p) => p.name.trim().toLowerCase() === name.toLowerCase()),
      "NAME",
    );
    const next = Math.max(...s.plans.map((p) => Number(p.id.slice(3)))) + 1;
    check(next <= 999, "PLAN");
    const id = "GH-" + String(next).padStart(3, "0");
    const p = {
      id,
      name,
      unit: "件",
      zone: container ? "饲养容器" : "自定义硬件",
      planned: container ? 1 : 0,
      on_hand: container ? 1 : 0,
      original_qty: 0,
      deferred: null,
      notes: "套装目录 " + request_id,
    };
    await sql("insert into equipment_plans values($1,0,$2)", [
      id,
      JSON.stringify(p),
    ]);
    if (container)
      await equipment("equipmentChange", {
        ...c,
        body: equipmentChange.parse({
          kind: "register",
          model: name,
          plan_id: id,
          revision: 0,
          request_id: uuid(),
          reason: "管理员确认已有饲养容器",
        }),
      });
    return { plan: id };
  }
  const all: Kit[] = (
    await sql(
      "select data from gh_unit_kits order by (data->>'updated')::bigint desc",
    )
  ).map((r) => sync(schema.parse(r.data), s));
  if (op === "kitList") return { items: all };
  const b: KitCommand = c.body;
  const fingerprint = sha(JSON.stringify(b));
  const [prior] = await sql(
    "select kit_id,revision,fingerprint from gh_unit_kit_events where request_id=$1",
    [b.request_id],
  );
  if (prior) {
    check(prior.fingerprint === fingerprint, "REPLAY");
    return { id: prior.kit_id, revision: prior.revision };
  }
  const previous = all.find((k) => k.id === b.id);
  check((previous?.revision ?? 0) === b.revision, "STALE");
  const others = all.filter((x) => x.id !== b.id);
  const busy = new Set(others.flatMap(assigned)),
    reserved = new Set(others.flatMap(orders));
  const today = day(now);
  let k: Kit;
  const post = async (p: Stock["plans"][number], event: object) => {
    const body = equipmentChange.parse({
      request_id: uuid(),
      plan_id: p.id,
      revision: p.revision++,
      reason: "饲养单元 " + b.id,
      ...event,
    });
    return (await equipment("equipmentChange", { ...c, body })) as {
      id: string;
      asset_ids: string[];
    };
  };
  if (b.kind === "generate") {
    check(
      !previous ||
        previous.phase === "draft" ||
        (previous.phase === "paused" &&
          orders(previous).every(
            (id) => !s.orders.find((o) => o.id === id)?.in_transit,
          )),
      "STATE",
    );
    const u = b.unit;
    check(
      !busy.has(u.container) &&
        s.assets.some(
          (a) =>
            a.id === u.container &&
            available(a) &&
            a.inventory?.in_stock !== false &&
            (["GH-002", "GH-031"].includes(a.plan_id) ||
              s.plans.some((p) => p.id === a.plan_id && p.zone === "饲养容器")),
        ),
      "CONTAINER",
    );
    check(!others.some((x) => x.unit.name === u.name), "NAME");
    k = {
      id: b.id,
      revision: b.revision,
      phase: "draft",
      unit: u,
      issued: [],
      updated: now,
      blocks: [],
      ...planKit(u, s, busy, reserved),
    };
  } else {
    check(previous, "STALE");
    k = previous;
    if (b.kind === "revise") {
      check(k.phase === "draft", "STATE");
      check(
        unique([k.unit.container, ...b.parts.map((x) => x.asset)]) &&
          b.parts.every(
            (x) =>
              !busy.has(x.asset) &&
              s.assets.some((a) => a.id === x.asset && available(a)),
          ),
        "ASSET",
      );
      check(
        unique(b.needs.map((x) => x.plan)) &&
          b.needs.every((x) =>
            s.plans.some((p) => p.id === x.plan && !p.deferred),
          ),
        "PLAN",
      );
      check(
        unique(b.pending) &&
          b.pending.every(
            (id) =>
              !reserved.has(id) &&
              s.orders.some((o) => o.id === id && o.in_transit),
          ),
        "ORDER",
      );
      Object.assign(k, { parts: b.parts, needs: b.needs, pending: b.pending });
    } else if (b.kind === "issue") {
      check(
        k.phase === "draft" &&
          assigned(k).every(
            (id) =>
              !busy.has(id) &&
              s.assets.some((a) => a.id === id && available(a)),
          ),
        "STATE",
      );
      for (const line of k.needs) {
        const p = s.plans.find((x) => x.id === line.plan);
        check(
          p &&
            !p.deferred &&
            !p.in_transit &&
            (p.on_hand ?? 0) === p.registered,
          "PLAN",
        );
        check(
          !s.assets.some(
            (a) =>
              a.plan_id === p.id &&
              available(a) &&
              !busy.has(a.id) &&
              !k.parts.some((x) => x.asset === a.id),
          ),
          "STOCK",
        );
        const required = p.registered + line.qty;
        if (p.on_hand === null || p.planned < required)
          await post(p, {
            kind: "plan",
            zone: p.zone,
            notes: p.notes,
            planned: Math.max(p.planned, required),
            on_hand: p.registered,
            deferred: null,
          });
        const result = await post(p, {
          kind: "order",
          quantity: line.qty,
          reference: "套装 " + k.id + " / " + (k.revision + 1) + " / " + p.name,
          estimated_minor: null,
          ordered_day: today,
        });
        k.issued.push(result.id);
      }
      k.phase = "issued";
    } else if (b.kind === "receive") {
      check(k.phase === "issued" && orders(k).includes(b.order), "STATE");
      const o = s.orders.find((x) => x.id === b.order);
      check(o && o.in_transit >= b.qty, "ORDER");
      const p = s.plans.find((x) => x.id === o.plan_id)!;
      await post(p, {
        kind: "receive",
        order_id: o.id,
        received_day: today,
        paid_minor: b.paid_minor,
        items: Array.from({ length: b.qty }, () => ({ model: b.model })),
      });
    } else if (b.kind === "activate") {
      check(k.phase === "issued" || k.phase === "paused", "STATE");
      check(
        !k.blocks.length && assigned(k).every((id) => !busy.has(id)),
        "BLOCKED",
      );
      for (const id of [
        k.unit.container,
        ...k.parts.filter((x) => x.role === "use").map((x) => x.asset),
      ]) {
        const a = s.assets.find((x) => x.id === id)!;
        if (a.inventory && !a.inventory.start_day)
          await post(
            s.plans.find((x) => x.id === a.plan_id)!,
            {
              kind: "inventory",
              asset_id: id,
              inventory: { ...a.inventory, start_day: today },
            },
          );
      }
      k.phase = "active";
    } else {
      check(
        k.phase === "active" ||
          (k.phase === "issued" &&
            orders(k).every(
              (id) => !s.orders.find((o) => o.id === id)?.in_transit,
            )),
        "STATE",
      );
      k.phase = "paused";
    }
  }
  k.updated = now;
  k.revision++;
  sync(k, await stock());
  const snapshot = JSON.stringify(schema.parse(k));
  await sql(
    "insert into gh_unit_kits values($1,$2,$3) on conflict(id) do update set revision=excluded.revision,data=excluded.data",
    [k.id, k.revision, snapshot],
  );
  await sql("insert into gh_unit_kit_events values($1,$2,$3,$4,$5,$6,$7,$8)", [
    b.request_id,
    k.id,
    k.revision,
    fingerprint,
    b.kind,
    c.staff.actor,
    now,
    snapshot,
  ]);
  return { id: k.id, revision: k.revision };
}
