import type {
  AquaticInput as Input,
  AquaticSnapshot as View,
} from "../../packages/contracts/aquatic";
import { deny } from "./base";
type Tank = View["tanks"][number] & { at: number };
type Entry = View["events"][number];
type Lot = View["lots"][number];
type Proof = {
  id: string;
  stage: Tank["stage"];
  standard: string;
  quantity: number;
  premium: number;
  lot: string | null;
  species: string;
};
type Fish = Pick<
  View["groups"][number],
  | "id"
  | "quantity"
  | "tag"
  | "tank_id"
  | "lot_ids"
  | "disposition"
  | "species"
  | "stage"
  | "name"
> & {
  incomplete: Set<string>;
  parent: string | null;
  at: number;
  actual: Map<string, number>;
  budget: number;
  minutes: number;
  marks: Map<string, Proof>;
  latest: Proof | null;
  status: "active" | "moved" | "sold" | "merged" | "lost";
  revenue: number;
};
const categories = [
  "stock",
  "feed",
  "utilities",
  "labor",
  "medical",
  "depreciation",
  "loss",
  "operations",
];
const sum = (values: number[]) => {
  const n = values.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(n)) deny(409, "AQUATIC_LIMIT");
  return n;
};
const value = (g: Fish) => sum([...g.actual.values()]);
const missed = (rows: Fish[]) =>
  categories.filter(
    (k) =>
      !rows.length || rows.some((g) => !g.actual.has(k) || g.incomplete.has(k)),
  );
const units = (rows: Fish[]) => sum(rows.map((g) => g.quantity));
const total = (rows: Fish[]) => sum(rows.map(value));
const split = (amount: number, count: number, n: number) =>
  Number((BigInt(amount) * BigInt(count)) / BigInt(n));
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) deny(409, "AQUATIC_" + reason);
}
const counted = (g: Fish) =>
  g.latest?.quantity === g.quantity
    ? g.latest.premium
    : g.latest?.premium === 0
      ? 0
      : g.latest?.premium === g.latest?.quantity && g.latest
        ? g.quantity
        : null;
const union = (groups: Fish[]) => [
  ...new Set(groups.flatMap((g) => g.lot_ids)),
];
const norm = (v: string) => v.trim().toLowerCase();
// Group evidence is shared by reference. A split never assigns the original
// premium count to either child unless every member had the same grade.
export class Stock {
  tanks = new Map<string, Tank>();
  groups = new Map<string, Fish>();
  lots = new Map<string, Lot>();
  turtle = new Map<string, string>();
  links: [string, string][] = [];
  closed: Fish[] = [];
  touched = new Set<string>();
  vouchers = new Set<string>();
  samples: Proof[] = [];
  // A merged pool can no longer attribute a subsequent sale or assessment
  // to a source. Retain each source's final separately observed assessment.
  beforeMix: { p: Proof; n: number }[] = [];
  retired = new Map<string, Fish>();
  at = 0;
  tank(id: string) {
    const t = this.tanks.get(id);
    check(t, "TANK");
    return t;
  }
  group(id: string) {
    const a = this.groups.get(id);
    check(a, "GROUP");
    return a;
  }
  touch(t: Tank) {
    check(this.at >= t.at, "TIME");
    t.at = this.at;
    this.touched.add(t.id);
  }
  charge(
    g: Fish,
    category: string,
    amount: number,
    basis: string,
    minutes = 0,
  ) {
    if (basis === "budget") g.budget = sum([g.budget, amount]);
    else {
      g.incomplete.delete(category);
      g.actual.set(category, sum([g.actual.get(category) ?? 0, amount]));
      g.minutes = sum([g.minutes, minutes]);
    }
  }
  cut(g: Fish, n: number, id: string) {
    check(n <= g.quantity, "QUANTITY");
    const x: Fish = {
      ...g,
      incomplete: new Set(g.incomplete),
      id,
      quantity: n,
      at: this.at,
      parent: g.id,
      marks: new Map(g.marks),
      actual: new Map(),
      budget: split(g.budget, n, g.quantity),
      minutes: split(g.minutes, n, g.quantity),
    };
    for (const [k, v] of g.actual) {
      const part = split(v, n, g.quantity);
      x.actual.set(k, part);
      g.actual.set(k, v - part);
    }
    g.quantity -= n;
    g.minutes -= x.minutes;
    g.budget -= x.budget;
    return x;
  }
  retire(g: Fish, status: Fish["status"]) {
    this.groups.delete(g.id);
    this.retired.set(g.id, { ...g, quantity: 0, status });
  }
  apply(entry: Entry) {
    const { data: b, id } = entry;
    this.at = b.at_ms;
    this.touched.clear();
    const use = (key: string) => {
      const g = this.group(key);
      check(this.at >= g.at, "TIME");
      g.at = this.at;
      return g;
    };
    if (b.kind === "reverse") return;
    if (b.kind === "tank") {
      check(
        ![...this.tanks.values()].some(
          (t) =>
            norm(t.name) === norm(b.name) ||
            (b.habitat_id && b.habitat_id === t.habitat_id),
        ),
        "DUPLICATE",
      );
      const t: Tank = {
        id,
        stage: b.stage,
        kind: b.animal_kind,
        name: b.name,
        mode: b.mode,
        species: b.species,
        habitat_id: b.habitat_id ?? null,
        revision: 1,
        quantity: 0,
        at: b.at_ms,
      };
      this.tanks.set(id, t);
      this.touch(t);
      return;
    }
    const expense = b.kind === "cost" || b.kind === "shared";
    if (
      expense ||
      b.kind === "sale" ||
      b.kind === "brood" ||
      b.kind === "intake"
    ) {
      const k =
        (expense ? b.basis : b.kind === "sale" ? "sale" : "actual") +
        ":" +
        norm(b.source);
      check(!this.vouchers.has(k), "DUPLICATE");
      this.vouchers.add(k);
    }
    if (b.kind === "turtle") {
      const t = this.tank(b.tank_id),
        prev = this.turtle.get(b.animal_id);
      if (entry.turtle_effect) {
        check(prev === t.id, "TANK");
        this.touch(t);
        if (entry.turtle_effect === "exit") {
          this.turtle.delete(b.animal_id);
          t.quantity--;
        } else {
          check(t.quantity === 1, "STAGE");
          t.stage = entry.turtle_effect;
        }
        return;
      }
      check(t.kind === "turtle" && prev !== t.id, "TANK");
      if (prev) {
        const old = this.tank(prev);
        this.touch(old);
        old.quantity--;
      }
      this.touch(t);
      t.quantity++;
      this.turtle.set(b.animal_id, t.id);
      return;
    }
    if (b.kind === "stage") {
      const t = this.tank(b.tank_id);
      this.touch(t);
      const phases = ["hatchling", "juvenile", "subadult", "adult"];
      check(
        t.kind === "fish" && phases.indexOf(b.stage) > phases.indexOf(t.stage),
        "STAGE",
      );
      t.stage = b.stage;
      for (const g of this.groups.values())
        if (g.tank_id === t.id) {
          use(g.id);
          g.stage = t.stage;
          g.latest = null;
          g.disposition = "growing";
        }
      return;
    }
    if (b.kind === "brood" || b.kind === "intake") {
      const t = this.tank(b.tank_id);
      check(t.kind === "fish", "TANK");
      this.touch(t);
      check(
        ![...this.lots.values()].some((l) => norm(l.name) === norm(b.name)),
        "DUPLICATE",
      );
      if (b.kind === "brood") {
        check(
          t.stage === "hatchling" &&
            new Set(b.parents).size === b.parents.length &&
            (b.parents.length >= 2 || b.unknown),
          "PARENT",
        );
        for (const p of b.parents) {
          const g = use(p);
          check(
            g.species === t.species &&
              g.disposition === "breeding" &&
              g.stage === "adult",
            "PARENT",
          );
        }
      }
      const g: Fish = {
        id,
        incomplete: new Set(),
        name: b.name,
        quantity: b.quantity,
        tag: null,
        lot_ids: [id],
        parent: null,
        tank_id: t.id,
        stage: t.stage,
        species: t.species,
        disposition: "growing",
        at: this.at,
        actual: new Map(),
        budget: 0,
        minutes: 0,
        marks: new Map(),
        latest: null,
        status: "active",
        revenue: 0,
      };
      if (b.amount_minor != null)
        this.charge(
          g,
          b.kind === "intake" ? "stock" : "operations",
          b.amount_minor,
          "actual",
        );
      t.quantity += b.quantity;
      this.groups.set(id, g);
      entry.lot_ids = [id];
      this.lots.set(id, {
        id,
        name: b.name,
        initial: b.quantity,
        species: t.species,
        started_ms: b.at_ms,
        parents: b.kind === "brood" ? b.parents : [],
        unknown: b.kind === "brood" ? (b.unknown ?? null) : null,
        active: null,
        sold: null,
        lost: null,
        mixed: false,
        actual_minor: null,
        minutes: null,
        missing: [],
        revenue_minor: null,
        realized_profit_minor: null,
      });
      return;
    }
    if (b.kind === "shared" || b.kind === "cost") {
      check((b.category === "labor") === (b.minutes !== undefined), "COST");
      const shares =
        b.kind === "cost"
          ? [{ group_id: b.group_id, weight: 1 }]
          : [...b.shares].sort((a, b) => a.group_id.localeCompare(b.group_id));
      check(
        new Set(shares.map((a) => a.group_id)).size === shares.length,
        "DUPLICATE",
      );
      const rows = shares.map((a) => use(a.group_id));
      entry.lot_ids = union(rows);
      let w = sum(shares.map((a) => a.weight)),
        amount = b.amount_minor,
        min = b.minutes ?? 0;
      for (const [i, s] of shares.entries()) {
        const part = split(amount, s.weight, w),
          m = split(min, s.weight, w);
        this.charge(rows[i], b.category, part, b.basis, m);
        amount -= part;
        min -= m;
        w -= s.weight;
      }
      entry.allocated_minor = b.amount_minor;
      return;
    }
    const g = use(b.group_id),
      t = this.tank(g.tank_id);
    entry.lot_ids = g.lot_ids;
    if (b.kind === "census") {
      check(
        b.quantity === g.quantity && b.sample_size <= g.quantity,
        "QUANTITY",
      );
      return;
    }
    if (b.kind === "grade") {
      check(
        b.premium <= b.assessed &&
          b.assessed <= g.quantity &&
          (b.sample || b.assessed === g.quantity),
        "GRADE",
      );
      const proof: Proof = {
        id,
        stage: g.stage,
        standard: b.standard,
        quantity: b.assessed,
        premium: b.premium,
        lot: g.lot_ids.length === 1 ? g.lot_ids[0] : null,
        species: g.species,
      };
      if (b.sample) {
        this.samples.push(proof);
        return;
      }
      g.marks.set(JSON.stringify([g.stage, b.standard]), proof);
      g.latest = proof;
      if (g.disposition !== "breeding") g.disposition = "growing";
      return;
    }
    if (b.kind === "direction") {
      const d = b.disposition;
      check(g.disposition !== "breeding" || d === "growing", "DIRECTION");
      if (d !== "growing") check(g.latest, "GRADE");
      if (d === "breeding") check(g.stage === "adult", "STAGE");
      if (d === "premium_hold") check(counted(g) === g.quantity, "GRADE");
      g.disposition = d;
      return;
    }
    this.touch(t);
    if (b.kind === "merge") {
      const h = use(b.other_id);
      check(
        g !== h &&
          h.tank_id === t.id &&
          !h.tag &&
          !g.tag &&
          g.disposition === "growing" &&
          h.disposition === "growing",
        "GROUP",
      );
      const ids = union([g, h]);
      entry.lot_ids = ids;
      entry.allocated_minor = total([g, h]);
      entry.contributions = [g, h].map((r) => ({
        group_id: r.id,
        lot_ids: r.lot_ids,
        quantity: r.quantity,
        actual_minor: value(r),
        minutes: r.minutes,
      }));
      const x: Fish = {
        ...g,
        incomplete: new Set(missed([g, h])),
        id,
        name: t.name,
        quantity: g.quantity + h.quantity,
        lot_ids: ids,
        parent: null,
        actual: new Map(),
        minutes: g.minutes + h.minutes,
        budget: g.budget + h.budget,
        latest: null,
        marks: new Map(),
      };
      // Missing coverage must not become an explicit zero when mixing cohorts.
      for (const k of categories)
        if (g.actual.has(k) || h.actual.has(k))
          x.actual.set(k, (g.actual.get(k) ?? 0) + (h.actual.get(k) ?? 0));
      if (ids.length > 1) {
        for (const group of [g, h])
          for (const p of group.marks.values())
            if (p.lot) this.beforeMix.push({ p, n: group.quantity });
      }
      for (const [key, p] of g.marks) {
        const q = h.marks.get(key);
        if (!q || (ids.length > 1 && (p.lot || q.lot))) continue;
        if (p.id === q.id) x.marks.set(key, p);
        else if (
          p.quantity === g.quantity &&
          q.quantity === h.quantity &&
          p.lot === q.lot
        )
          x.marks.set(key, {
            ...p,
            id: id + ":" + key,
            quantity: x.quantity,
            premium: p.premium + q.premium,
          });
        if (g.latest === p && h.latest === q)
          x.latest = x.marks.get(key) ?? null;
      }
      this.retire(g, "merged");
      this.retire(h, "merged");
      this.links.push([g.id, id], [h.id, id]);
      this.groups.set(id, x);
      return;
    }
    if (b.kind === "move" || b.kind === "promote") {
      const dst = b.kind === "move" ? this.tank(b.tank_id) : t;
      check(dst.kind === "fish" && dst.species === g.species, "SPECIES");
      check(dst.stage === g.stage, "STAGE");
      this.touch(dst);
      const n = b.kind === "move" ? b.quantity : 1;
      check(n <= g.quantity, "QUANTITY");
      if (b.kind === "promote") {
        check(
          !g.tag &&
            ![...this.groups.values(), ...this.retired.values()].some(
              (a) => a.tag && norm(a.tag) === norm(b.tag),
            ),
          "DUPLICATE",
        );
      }
      if (n === g.quantity && b.kind === "move") {
        check(t.id !== dst.id, "TANK");
        g.tank_id = dst.id;
        entry.allocated_minor = value(g);
      } else {
        const x = this.cut(g, n, id);
        x.tank_id = dst.id;
        if (b.kind === "promote") x.tag = b.tag;
        this.groups.set(id, x);
        this.links.push([g.id, id]);
        entry.allocated_minor = value(x);
        if (!g.quantity) this.retire(g, "moved");
      }
      t.quantity -= n;
      dst.quantity += n;
      return;
    }
    check(b.kind === "sale" || b.kind === "loss", "GROUP");
    check(
      b.kind === "loss" || (g.disposition === "for_sale" && g.latest),
      "DIRECTION",
    );
    const x = this.cut(g, b.quantity, id);
    entry.allocated_minor = value(x);
    x.status = b.kind === "loss" ? "lost" : "sold";
    x.revenue = b.kind === "sale" ? b.amount_minor : 0;
    this.closed.push(x);
    t.quantity -= b.quantity;
    if (!g.quantity) this.retire(g, x.status);
  }
}

export function report(s: Stock) {
  const groups = [...s.groups.values()],
    all = [...groups, ...s.closed];
  const quality = new Map<string, View["quality"][number]>();
  function row(p: Proof) {
    const key = JSON.stringify([p.lot, p.species, p.stage, p.standard]);
    let r = quality.get(key);
    if (!r) {
      const initial = p.lot ? s.lots.get(p.lot)!.initial : 0;
      r = {
        lot_id: p.lot,
        stage: p.stage,
        species: p.species,
        standard: p.standard,
        initial,
        premium: null,
        assessed: 0,
        ungraded: initial,
        unknown: 0,
        sampled: 0,
        sample_premium: 0,
      };
      quality.set(key, r);
    }
    return r;
  }
  const byProof = new Map<string, { p: Proof; n: number }>();
  for (const { p, n } of s.beforeMix) {
    const m = byProof.get(p.id) ?? { p, n: 0 };
    m.n += n;
    byProof.set(p.id, m);
  }
  for (const g of all)
    for (const p of g.marks.values()) {
      const m = byProof.get(p.id) ?? { p, n: 0 };
      m.n += g.quantity;
      byProof.set(p.id, m);
    }
  for (const { p, n } of byProof.values()) {
    const r = row(p);
    check(n <= p.quantity, "GRADE");
    if (n !== p.quantity && p.premium !== 0 && p.premium !== p.quantity) {
      r.unknown += n;
      continue;
    }
    r.assessed += n;
    r.premium = (r.premium ?? 0) + (p.premium === p.quantity ? n : p.premium);
  }
  for (const p of s.samples) {
    const r = row(p);
    r.sampled = p.quantity;
    r.sample_premium = p.premium;
  }
  for (const r of quality.values())
    r.ungraded = Math.max(0, r.initial - r.assessed - r.unknown);
  function stats(rows: Fish[]) {
    const sold = rows.filter((g) => g.status === "sold"),
      lost = rows.filter((g) => g.status === "lost"),
      active = rows.filter((g) => g.status === "active"),
      closed = [...sold, ...lost];
    const revenue = sum(sold.map((g) => g.revenue)),
      actual = total(rows),
      missing = missed(rows);
    const individual = active.filter((g) => g.tag),
      grouped = active.filter((g) => !g.tag),
      survived = units(active) + units(sold);
    return {
      initial: units(rows),
      active: units(active),
      sold: units(sold),
      lost: units(lost),
      actual_minor: actual,
      closed_minor: total(closed),
      revenue_minor: revenue,
      budget_minor: sum(rows.map((g) => g.budget)),
      minutes: sum(rows.map((g) => g.minutes)),
      missing,
      unit_cost_minor:
        !missing.length && survived ? Math.ceil(actual / survived) : null,
      break_even_minor:
        !missing.length && active.length
          ? Math.ceil(Math.max(0, actual - revenue) / units(active))
          : null,
      realized_profit_minor:
        sold.length && !missed(closed).length ? revenue - total(closed) : null,
      grouped: units(grouped),
      individuals: units(individual),
      group_minor: total(grouped),
      individual_minor: total(individual),
      sold_minor: total(sold),
      lost_minor: total(lost),
      breeding: units(active.filter((g) => g.disposition === "breeding")),
      early_sold: units(sold.filter((g) => g.stage !== "adult")),
    };
  }
  const lots = [...s.lots.values()].map((l) => {
    const rows = all.filter((g) => g.lot_ids.includes(l.id));
    if (rows.some((g) => g.lot_ids.length > 1)) return { ...l, mixed: true };
    const v = stats(rows);
    return {
      ...l,
      active: v.active,
      sold: v.sold,
      lost: v.lost,
      actual_minor: v.actual_minor,
      minutes: v.minutes,
      missing: v.missing,
      revenue_minor: v.revenue_minor,
      realized_profit_minor: v.realized_profit_minor,
    };
  });
  return {
    summary: stats(all),
    quality: [...quality.values()],
    lots,
    groups: groups.map((g) => ({
      id: g.id,
      tank_id: g.tank_id,
      name: g.name,
      species: g.species,
      stage: g.stage,
      tag: g.tag,
      lot_ids: g.lot_ids,
      quantity: g.quantity,
      mixed: g.lot_ids.length > 1,
      disposition: g.disposition,
      actual_minor: value(g),
      budget_minor: g.budget,
      minutes: g.minutes,
      missing: missed([g]),
      standard: g.latest?.standard ?? null,
      premium: counted(g),
      assessed: g.latest ? g.quantity : 0,
    })),
  };
}
