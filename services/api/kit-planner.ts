import type { Kit, Unit } from "../../packages/contracts/kits";
import type { EquipmentSnapshot as Stock } from "../../packages/contracts/equipment";
// Nearest labelled example over character n-grams. Reject low confidence
// matches rather than extrapolating species-specific husbandry requirements.
const corpus = {
  water: [
    "东部锦龟",
    "锦龟",
    "西部锦龟",
    "剃刀龟",
    "麝香龟",
    "草龟",
    "花龟",
    "巴西龟",
    "水龟",
    "painted turtle",
    "Chrysemys picta",
    "中华草龟",
    "黄腹滑龟",
  ],
  aquatic: ["蝾螈", "六角恐龙", "美西螈", "水生蛙", "水生两栖"],
  fish: [
    "观赏鱼",
    "金鱼",
    "斗鱼",
    "孔雀鱼",
    "锦鲤",
    "灯鱼",
    "热带鱼",
    "斑马鱼",
    "七彩神仙鱼",
  ],
  dry: [
    "陆龟",
    "苏卡达陆龟",
    "蜥蜴",
    "守宫",
    "豹纹守宫",
    "鬃狮蜥",
    "玉米蛇",
    "球蟒",
    "蛇",
    "甲虫",
    "昆虫",
  ],
  other: ["猫", "狗", "犬", "仓鼠", "兔", "鹦鹉", "植物"],
};
const tokens = (s: string) => {
  const t = s.toLowerCase().replace(/\s+/g, "");
  return new Set([
    ...t,
    ...Array.from({ length: Math.max(0, t.length - 1) }, (_, i) =>
      t.slice(i, i + 2),
    ),
  ]);
};
const training = Object.entries(corpus).flatMap(([label, examples]) =>
  examples.map((example) => ({ label, features: tokens(example) })),
);
export function classify(s: string) {
  const x = tokens(s);
  const scores = training
    .map(({ label, features: f }) => ({
      label,
      score: [...x].filter((k) => f.has(k)).length / Math.sqrt(x.size * f.size),
    }))
    .sort((a, b) => b.score - a.score);
  const top = scores[0];
  return top.score >= 0.58 &&
    top.score - (scores.find((s) => s.label !== top.label)?.score ?? 0) > 0.08
    ? top.label
    : "unknown";
}
// Conservative rejection only, never proof of suitability. See docs/unit-kits.md.
export function spaceWarning(u: Unit) {
  const lit = (u.length * u.width * u.height) / 1000;
  return (
    /锦龟|painted turtle|chrysemys picta/i.test(u.species) &&
    lit < (20 + 10 * (u.count - 1)) * 3.78541
  );
}
export const available = (a: Stock["assets"][number]) =>
  !["retired", "returned", "disabled", "maintenance"].includes(a.state) &&
  a.inventory?.condition !== "fault";
export function planKit(
  u: Unit,
  s: Stock,
  busy: Set<string>,
  reserved: Set<string>,
) {
  const profile = u.habitat === "auto" ? classify(u.species) : u.habitat;
  const parts: Kit["parts"] = [],
    needs: Kit["needs"] = [],
    pending: string[] = [],
    advice: string[] = [];
  const liters = Number(((u.length * u.width * u.height) / 1000).toFixed(2));
  advice.push("几何上限 " + liters + " L，须另测实际水量与可用空间。");
  if (spaceWarning(u))
    advice.push(
      "容积不足，不能作为这组锦龟的长期住所。先调整容器或分缸，再复核体长、水深和相互攻击风险。",
    );
  if (u.count > 1)
    advice.push(
      "群养 " + u.count + " 只，分别检查个体可用空间、进食竞争和隔离条件。",
    );
  if (/幼|苗|新生|稚/.test(u.age))
    advice.push("幼体先核对进出水口、防夹、可达休息点和最小投喂量。");
  if (profile === "water" && /成年|成体|adult/i.test(u.age))
    advice.push(
      "按每只成年个体的实际背甲长度核算活动空间。先确定长期容器，再选过滤流量和灯具距离。",
    );
  if (profile === "unknown" || profile === "other")
    advice.push("缺少可靠的专属模板，请选择环境类别并由管理员补充物种需求。");
  const required = new Map<number, [number, string]>();
  const add = (id: number, qty: number, why: string) =>
    required.set(id, [qty, why]);
  add(3, 1, "环境采集主控");
  add(5, 1, "固定视角观察");
  add(23, 1, "空气温湿度");
  if (["water", "aquatic", "fish"].includes(profile)) {
    add(
      15,
      u.count > 1 || liters > 50 || /幼|苗|稚/.test(u.age) ? 2 : 1,
      "水温比对",
    );
    add(16, 1, "探头接线");
  }
  if (u.purpose !== "bench") {
    if (["water", "aquatic"].includes(profile))
      add(26, 1, "按实际水量及饲养负荷核对过滤");
    if (profile === "water") {
      add(28, 1, "核对全部个体能同时上岸与防逃");
      add(29, 1, "按有效距离核对 UVB");
      add(30, 1, "核对晒点温度和防护");
    }
    if (profile === "fish") {
      add(32, 1, "水体过滤");
      add(33, 1, "增氧");
    }
    if (["water", "aquatic", "fish"].includes(profile))
      add(13, 1, "检测氨、亚硝酸盐等");
    add(12, 1, "体重和投喂量记录");
  }
  const tools = [1, 4, 10, 14, 21, 36, 39];
  for (const a of s.assets) {
    if (a.id === u.container || busy.has(a.id) || !available(a)) continue;
    const num = Number(a.plan_id.slice(3)),
      r = required.get(num);
    if (!r && !tools.includes(num)) continue;
    const role = r ? (r[0] > 0 ? "use" : "spare") : "tool";
    if (r && r[0] > 0) r[0]--;
    parts.push({ asset: a.id, role });
  }
  for (const o of s.orders.filter((o) => o.in_transit && !reserved.has(o.id))) {
    const num = Number(o.plan_id.slice(3)),
      r = required.get(num);
    if ((r && r[0] > 0) || (num === 21 && /数据线/.test(o.reference))) {
      pending.push(o.id);
      if (r) r[0] -= o.in_transit;
    }
  }
  for (const [n, [qty, why]] of required) {
    if (qty <= 0) continue;
    const plan = s.plans.find((p) => Number(p.id.slice(3)) === n)!;
    if (plan.deferred) {
      advice.push(plan.name + "已暂缓，未列采购。");
      continue;
    }
    if ((plan.on_hand ?? 0) > plan.registered) {
      advice.push(plan.name + "有未编号库存，请先盘点。");
      continue;
    }
    needs.push({ plan: plan.id, qty, why });
  }
  if (u.purpose === "bench")
    advice.push(
      "仅做空缸低压联调。供电、接线与支架需现场核对，工具和备件不自动通电。",
    );
  return { parts, needs, pending, profile, advice };
}
