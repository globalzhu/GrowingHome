/* GrowingHome 浏览器演示版：在页面里模拟 Hub 的 /api。
 * 硬件（ESP32 传感器、智能插座、喂食器、摄像头）全部由虚拟龟缸代替；
 * 安全规则、计划校验、加热滞回、喂食闸门按 hub/growinghome 里的 Python 逻辑移植。
 * 数据只在这个页面里，刷新就重来。 */
(() => {
  "use strict";
  // ---------------------------------------------------------------- 物种参数（与 hub/species/*.yaml 一致）
  const SPECIES = {
    red_eared_slider: { name: "巴西龟（红耳龟）", juvMax: 100, upgrade: 50,
      water: { juvenile: [26, 26.5, 27], adult: [24, 25.5, 27], night: 20, hardMin: 20, hardMax: 30 },
      bask: [32, 33.5, 35], airMax: 30, pp: [10, 14, 12],
      feed: { juvenile: [1, 3], adult: [2, 5], perDay: 2, gapH: 3, foods: ["pellet", "protein", "greens"] } },
    reeves_turtle: { name: "草龟（中华草龟）", juvMax: 80, upgrade: 60,
      water: { juvenile: [24, 25, 26], adult: [22, 24, 26], night: 20, hardMin: 19, hardMax: 29 },
      bask: [30, 32.5, 35], airMax: 30, pp: [11, 13, 12],
      feed: { juvenile: [1, 3], adult: [2, 4], perDay: 2, gapH: 3, foods: ["pellet", "protein", "greens"] } },
    musk_mud_turtle: { name: "麝香龟 / 动胸龟", juvMax: 70, upgrade: 60,
      water: { juvenile: [26, 26.5, 27], adult: [22, 24.5, 26], night: 20, hardMin: 19, hardMax: 29 },
      bask: [32, 33.5, 35], airMax: 30, pp: [11, 13, 12],
      feed: { juvenile: [1, 2], adult: [2, 3], perDay: 2, gapH: 3, foods: ["pellet", "protein"] } },
    generic: { name: "通用（未定物种）", juvMax: 80, upgrade: 50,
      water: { juvenile: [24.5, 25.5, 26.5], adult: [24, 25, 26], night: 20, hardMin: 19, hardMax: 29 },
      bask: [30, 32, 33], airMax: 30, pp: [11, 13, 12],
      feed: { juvenile: [1, 2], adult: [2, 3], perDay: 2, gapH: 3, foods: ["pellet", "protein", "greens"] } },
  };
  const LABEL = { heater: "加热棒", basking_lamp: "晒灯", uvb_lamp: "UVB 灯", filter: "过滤器", fan: "排风扇" };
  const FOOD = { pellet: "龟粮", protein: "蛋白质", greens: "蔬菜" };

  // ---------------------------------------------------------------- 时间
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const S = {
    t: d0.getTime() / 1000, speed: 60, species: "red_eared_slider", approval: "confirm_big", notes: "",
    sim: { water: 23.2, air: 21.5, bask: 21.5, hum: 64, tds: 186, tdsBase: 180, food: 0, faults: new Set(),
           dev: { heater: false, basking_lamp: false, uvb_lamp: false, filter: true, fan: false },
           turtle: { where: "water", x: 0.35, y: 0.5, weight: 62, shell: 48, hunger: 0.6 } },
    devices: {}, manual: {}, filterPauseUntil: 0, lastSwitch: {}, bcool: 0,
    alerts: {}, events: [], tel: [], lastTel: 0, plans: {}, feedings: [], health: [],
    turtles: [{ id: 1, name: "小绿", history: [] }], done: new Set(), reviews: [], positions: [],
    activity: { score: null, ts: 0 }, uvbHours: 0, lastPos: 0, lastAct: 0, healthDone: new Set(),
  };
  S.turtles[0].history.push({ ts: S.t - 30 * 86400, weight_g: 56.3, shell_mm: 45 }, { ts: S.t - 86400, weight_g: 61.8, shell_mm: 48 });
  const rnd = (() => { let x = 20261204; return () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648); })();
  const gauss = (s) => (rnd() + rnd() + rnd() - 1.5) * s * 1.4;
  const pad = (n) => String(n).padStart(2, "0");
  const dt = (ts) => new Date(ts * 1000);
  const dateStr = (ts) => { const d = dt(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const hmStr = (ts) => { const d = dt(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const minOf = (s) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
  const fmtHM = (m) => { m = Math.max(0, Math.min(1439, Math.round(m))); return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; };
  const nowMin = () => { const d = dt(S.t); return d.getHours() * 60 + d.getMinutes(); };
  const iso = (ts) => { const d = dt(ts), off = -d.getTimezoneOffset(); return `${dateStr(ts)}T${hmStr(ts)}:${pad(d.getSeconds())}${off >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`; };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const P = () => SPECIES[S.species];
  const stage = () => (Math.min(...S.turtles.map((t) => last(t).shell_mm || 999)) < P().juvMax ? "juvenile" : "adult");
  const last = (t) => t.history[t.history.length - 1] || {};
  const band = () => { const b = P().water[stage()]; return { min: b[0], target: b[1], max: b[2] }; };
  const event = (level, code, message) => { S.events.unshift({ ts: S.t, level, code, message }); S.events.length = Math.min(S.events.length, 200); };

  // ---------------------------------------------------------------- 计划（默认 + 校验，移植自 policy.py）
  function defaultPlan(date) {
    const p = P(), b = band(), st = stage(), on = 8 * 60, off = on + p.pp[2] * 60;
    const [every, maxU] = p.feed[st];
    const day = Math.floor(new Date(date + "T12:00:00").getTime() / 86400000);
    const feedings = day % every === 0 ? [{ time: fmtHM(on + 150), food: "pellet", units: Math.max(1, maxU - 1), note: "晒背 2.5 小时后喂" }] : [];
    return { date, lights: { basking_on: fmtHM(on), basking_off: fmtHM(off), uvb_on: fmtHM(on + 30), uvb_off: fmtHM(off - 30) },
      water_temp_day: b.target, water_temp_night: Math.max(p.water.night, +(b.target - 1).toFixed(1)), feedings,
      filter_pause_min: 15, water_change: { recommended: false, percent: 0, reason: "" }, human_tasks: [], summary: "物种模板默认计划" };
  }
  function validate(raw, date, prev) {
    const p = P(), b = band(), plan = defaultPlan(date), adj = [];
    const L = { ...plan.lights, ...(raw.lights || {}) };
    let on = minOf(L.basking_on), off = minOf(L.basking_off);
    if (on < 300 || on > 660) { const o2 = clamp(on, 300, 660); adj.push(`开灯时间 ${fmtHM(on)} → ${fmtHM(o2)}（限定 05:00–11:00）`); on = o2; }
    const dur = off - on, lo = p.pp[0] * 60, hi = p.pp[1] * 60;
    if (dur < lo || dur > hi) { const d2 = clamp(dur, lo, hi); adj.push(`光照时长 ${(dur / 60).toFixed(1)} h → ${(d2 / 60).toFixed(1)} h（物种范围 ${p.pp[0]}–${p.pp[1]} h）`); off = on + d2; }
    let uo = clamp(minOf(L.uvb_on), on, off), uf = clamp(minOf(L.uvb_off), on, off);
    if (uf <= uo) { uo = on; uf = off; }
    plan.lights = { basking_on: fmtHM(on), basking_off: fmtHM(off), uvb_on: fmtHM(uo), uvb_off: fmtHM(uf) };
    if (raw.water_temp_day != null) {
      const v = +raw.water_temp_day, v2 = +clamp(v, b.min, b.max).toFixed(1);
      if (v2 !== +v.toFixed(1)) adj.push(`白天水温 ${v} ℃ → ${v2} ℃（${stage() === "juvenile" ? "幼体" : "成体"}范围 ${b.min}–${b.max} ℃）`);
      plan.water_temp_day = v2;
    }
    plan.water_temp_night = Math.min(plan.water_temp_night, plan.water_temp_day);
    if (Array.isArray(raw.feedings)) {
      const [, maxU] = p.feed[stage()];
      let fs = raw.feedings.map((f) => {
        let t = minOf(f.time); const t2 = clamp(t, on + 60, off - 120);
        if (t2 !== t) adj.push(`喂食时间 ${fmtHM(t)} → ${fmtHM(t2)}（开灯 1 小时后、关灯 2 小时前）`);
        const u2 = clamp(Math.round(f.units || 1), 1, maxU);
        if (u2 !== f.units) adj.push(`喂食份量 ${f.units} → ${u2}（单次上限 ${maxU} 份）`);
        return { time: fmtHM(t2), food: p.feed.foods.includes(f.food) ? f.food : "pellet", units: u2, note: f.note || "" };
      }).sort((a, c) => minOf(a.time) - minOf(c.time));
      if (fs.length > p.feed.perDay) { adj.push(`喂食 ${fs.length} 次 → ${p.feed.perDay} 次（每日上限）`); fs = fs.slice(0, p.feed.perDay); }
      plan.feedings = fs;
    }
    ["water_change", "human_tasks", "summary"].forEach((k) => { if (raw[k] != null) plan[k] = raw[k]; });
    const durOf = (x) => minOf(x.lights.basking_off) - minOf(x.lights.basking_on);
    const big = !!prev && (Math.abs(plan.water_temp_day - prev.water_temp_day) > 1 || Math.abs(durOf(plan) - durOf(prev)) > 60);
    return { plan, adj, big };
  }
  // 演示用的「AI」：日常计划依据数据小幅调整；手动重新生成时故意给出越界建议，展示裁剪与审批
  function generatePlan(date, reason) {
    const prevRow = (S.plans[date] && S.plans[date].status === "active" ? S.plans[date] : null) || Object.values(S.plans).filter((r) => r.status === "active" && r.plan.date < date).sort((a, b) => (a.plan.date < b.plan.date ? 1 : -1))[0];
    const raw = defaultPlan(date), notes = [];
    const lastFeed = S.feedings.find((f) => f.eaten_ratio != null);
    if (lastFeed && lastFeed.eaten_ratio < 0.7 && raw.feedings[0]) { raw.feedings[0].units = Math.max(1, raw.feedings[0].units - 1); notes.push(`上一顿只吃了约 ${Math.round(lastFeed.eaten_ratio * 100)}%，份量减 1`); }
    if (S.sim.tds - S.sim.tdsBase > 150) raw.water_change = { recommended: true, percent: 30, reason: `TDS 比换水后高了 ${Math.round(S.sim.tds - S.sim.tdsBase)} ppm` };
    raw.human_tasks = [{ title: "冲洗过滤棉", priority: "low" }];
    if (reason === "manual") {
      raw.water_temp_day = band().max + 1;
      raw.lights.basking_off = fmtHM(minOf(raw.lights.basking_on) + (P().pp[1] + 1.5) * 60);
      raw.lights.uvb_off = fmtHM(minOf(raw.lights.basking_off) - 30);
      raw.summary = "（演示 AI 故意给出越界建议：水温调高 1.5 ℃、光照延长到 " + (P().pp[1] + 1.5) + " 小时，用来展示安全边界裁剪和「变化大时等你确认」。）";
    } else {
      raw.summary = "（演示 AI）" + (notes.length ? notes.join("；") : "环境稳定，沿用物种默认节律。") + " 晒点和水温都在范围内。";
    }
    const { plan, adj, big } = validate(raw, date, prevRow && prevRow.plan);
    const status = (S.approval === "manual" || (S.approval === "confirm_big" && big)) && reason !== "startup" ? "pending" : "active";
    S.plans[date] = { status, source: "ai", plan, adjustments: adj };
    event("info", "plan_created", `${date} 计划已生成（${status === "pending" ? "待确认" : "执行中"}，安全边界裁剪 ${adj.length} 处）`);
    if (status === "pending") event("warning", "plan_pending", `${date} 的计划变化较大，等你在「管家」页确认`);
    return S.plans[date];
  }
  function activePlan(date) {
    const r = S.plans[date];
    if (r && r.status === "active") return r.plan;
    const prev = Object.values(S.plans).filter((x) => x.status === "active").sort((a, b) => (a.plan.date < b.plan.date ? 1 : -1))[0];
    return prev ? { ...prev.plan, date, feedings: [] } : defaultPlan(date);
  }

  // ---------------------------------------------------------------- 虚拟龟缸（移植自 simulator.py）
  function physics(dtS) {
    const s = S.sim, hour = dt(S.t).getHours() + dt(S.t).getMinutes() / 60;
    const room = 21 + 1.5 * Math.sin((2 * Math.PI * (hour - 9)) / 24), lamp = s.dev.basking_lamp;
    const heaterW = s.dev.heater && !s.faults.has("level_low") && s.water < 28 ? 50 : 0;
    const c = 40 * 40 * 12 / 1000 * 4186, loss = 3.5 * (s.water - room) + (s.dev.filter ? 1.5 : 0);
    s.water += (heaterW + (lamp ? 6 : 0) - loss) / c * dtS;
    s.air += (room + (lamp ? 3 : 0) + 0.3 * (s.water - room) - s.air) * Math.min(1, dtS / 600);
    s.bask += (s.air + (lamp ? 7.5 : 0) - s.bask) * Math.min(1, dtS / 300);
    s.hum += (62 + 1.5 * (s.water - s.air) - (s.dev.fan ? 6 : 0) - s.hum) * Math.min(1, dtS / 900);
    s.tds += dtS / 86400 * 12 + s.food * dtS * 0.002;
    if (s.dev.filter) s.food = Math.max(0, s.food - dtS * 0.0002);
    const t = s.turtle, appetite = clamp((s.water - 20) / 6, 0, 1), mins = dtS / 60;
    if (s.food > 0 && t.where === "water") { const eat = Math.min(s.food, dtS / 90 * appetite * (0.4 + t.hunger)); s.food -= eat; t.hunger = Math.max(0, t.hunger - eat * 0.3); t.weight += eat * 0.05; }
    t.hunger = Math.min(1, t.hunger + dtS / 86400 * 0.8);
    if (t.where === "water") {
      let p = (lamp ? 0.035 : 0.002) * (s.water < 25 ? 1.3 : 1); if (s.food > 0.2) p *= 0.2;
      if (rnd() < 1 - (1 - p) ** mins) t.where = "basking";
      else { t.x = clamp(t.x + (rnd() - 0.5) * 0.08 * Math.sqrt(mins), 0.08, 0.6); t.y = clamp(t.y + (rnd() - 0.5) * 0.08 * Math.sqrt(mins), 0.15, 0.85); }
    } else if (rnd() < 1 - (1 - (s.bask > 36 ? 0.3 : lamp ? 0.03 : 0.2)) ** mins) { t.where = "water"; t.x = 0.55; t.y = 0.5; } else { t.x = 0.82; t.y = 0.45; }
  }
  function readings() {
    const s = S.sim, w = s.water;
    return { water_temp_1: +(w + gauss(0.04)).toFixed(2), water_temp_2: s.faults.has("probe_fault") ? 85 : +(w + 0.05 + gauss(0.04)).toFixed(2),
      air_temp: +(s.air + gauss(0.1)).toFixed(2), air_humidity: +clamp(s.hum + gauss(0.6), 30, 99).toFixed(1), bask_temp: +(s.bask + gauss(0.2)).toFixed(2),
      uv_index: s.dev.uvb_lamp ? +(2.6 + gauss(0.05)).toFixed(2) : 0, tds: Math.round(s.tds + gauss(2)),
      level_low: s.faults.has("level_low"), level_high: false, leak: s.faults.has("leak") };
  }

  // ---------------------------------------------------------------- 安全规则（移植自 safety.py）
  const validT = (v) => typeof v === "number" && v > -5 && v < 50 && Math.abs(v - 85) > 1e-6;
  function safety(r) {
    const p = P(), res = { off: new Set(), on: new Set(), heater: "normal", water: null, alerts: [] };
    const add = (code, level, message) => res.alerts.push({ code, level, message });
    const temps = [r.water_temp_1, r.water_temp_2].filter(validT), bad = [r.water_temp_1, r.water_temp_2].filter((v) => v != null && !validT(v));
    if (!temps.length) { res.heater = "thermostat"; add("S3_probe_invalid", "warning", "没有有效的水温读数，加热已切到恒温器模式"); }
    else {
      if (bad.length) add("S3_probe_fault", "warning", `有一个水温探头读数异常（${bad[0]}），请检查接线`);
      if (temps.length === 2 && Math.abs(temps[0] - temps[1]) > 1.5) { res.heater = "thermostat"; res.water = Math.max(...temps); add("S3_probe_mismatch", "warning", "两个水温探头相差超过 1.5 ℃，加热已切到恒温器模式"); }
      else res.water = temps.reduce((a, b) => a + b, 0) / temps.length;
      if (Math.max(...temps) >= p.water.hardMax) { res.off.add("heater"); add("S1_water_too_hot", "critical", `水温 ${Math.max(...temps).toFixed(1)} ℃ 已达上限 ${p.water.hardMax} ℃，已关闭加热`); }
      else if (Math.min(...temps) <= p.water.hardMin) { res.on.add("heater"); add("S2_water_too_cold", "critical", `水温 ${Math.min(...temps).toFixed(1)} ℃ 低于下限，加热棒可能故障`); }
    }
    if (r.level_low) { ["heater", "filter"].forEach((d) => res.off.add(d)); add("S4_level_low", "critical", "水位过低：已关闭加热和过滤，防止干烧和空转。请补水"); }
    if (r.leak) { res.off.add("filter"); add("S5_leak", "critical", "检测到漏水：已关闭过滤器和所有水泵，请立刻检查缸体和管路"); }
    if (r.bask_temp > p.bask[2] + 3) { S.bcool = S.t + 1200; add("S6_bask_overheat", "warning", `晒点 ${r.bask_temp.toFixed(1)} ℃ 过高，晒灯冷却 20 分钟`); }
    else if (S.t < S.bcool) add("S6_bask_overheat", "warning", `晒灯冷却中（到 ${hmStr(S.bcool)}）`);
    if (S.t < S.bcool) res.off.add("basking_lamp");
    if (r.air_temp > p.airMax + 3) { res.off.add("basking_lamp"); res.on.add("fan"); add("S7_air_too_hot", "warning", "缸内气温过高，已关晒灯、开风扇"); }
    if (r.air_humidity > 90) { res.on.add("fan"); add("S8_humidity_high", "info", "湿度偏高，已开风扇"); }
    res.off.forEach((d) => res.on.delete(d));
    if (res.off.has("heater")) res.heater = "off";
    return res;
  }
  function checkFeeding(units) {
    const f = P().feed, maxU = f[stage()][1], day0 = new Date(dt(S.t)).setHours(0, 0, 0, 0) / 1000;
    const today = S.feedings.filter((x) => x.ts >= day0);
    if (units > maxU) return `单次 ${units} 份超过上限 ${maxU} 份`;
    if (today.length >= f.perDay) return `今天已经喂了 ${today.length} 次，达到上限`;
    if (today.length && (S.t - today[0].ts) / 3600 < f.gapH) return `距上次喂食只有 ${((S.t - today[0].ts) / 3600).toFixed(1)} 小时，至少间隔 ${f.gapH} 小时`;
    return null;
  }

  // ---------------------------------------------------------------- 控制循环（移植自 controller.py）
  function setDevice(name, want, reason) {
    const d = S.devices[name] || (S.devices[name] = { label: LABEL[name] });
    if (d.state !== want) { d.changed_at = S.t; S.lastSwitch[name] = S.t; }
    d.state = want; d.reason = reason; S.sim.dev[name] = want;
  }
  function feed(units, food, source, slot) {
    const why = checkFeeding(units);
    if (slot) S.done.add(slot);
    if (why) { event("warning", "S10_feeding_blocked", "喂食被拒绝：" + why); return { ok: false, message: why }; }
    S.sim.food += units;
    const f = { id: S.feedings.length + 1, ts: S.t, units, food, source, eaten_ratio: null, before: S.sim.food - units };
    S.feedings.unshift(f);
    S.filterPauseUntil = S.t + (activePlan(dateStr(S.t)).filter_pause_min || 15) * 60;
    setDevice("filter", false, "喂食后暂停");
    S.reviews.push({ at: S.t + 1200, f });
    event("info", "fed", `已喂 ${units} 份（${FOOD[food] || food}，${source === "manual" ? "手动" : "计划"}）`);
    return { ok: true, message: "ok" };
  }
  function tick(dtS) {
    physics(dtS);
    S.t += dtS;
    const date = dateStr(S.t), n = nowMin(), r = readings();
    if (!S.plans[date] && n >= 330) generatePlan(date, "scheduled");
    if (S.t - S.lastTel >= 60) { S.lastTel = S.t; S.tel.push({ t: S.t, ...r }); if (S.tel.length > 4000) S.tel.shift(); }
    S.readings = r;
    const res = safety(r);
    const cur = new Map(res.alerts.map((a) => [a.code, a]));
    cur.forEach((a, code) => { if (!S.alerts[code]) { S.alerts[code] = a; event(a.level, code, a.message); } });
    Object.keys(S.alerts).forEach((code) => { if (!cur.has(code)) { event("info", code + "_cleared", "已恢复：" + S.alerts[code].message); delete S.alerts[code]; } });
    S.mode = res.heater === "thermostat" ? "thermostat" : "normal";
    const plan = activePlan(date), L = plan.lights, day = n >= minOf(L.basking_on) && n < minOf(L.basking_off);
    const target = day ? plan.water_temp_day : plan.water_temp_night;
    const want = { basking_lamp: [day, "计划"], uvb_lamp: [n >= minOf(L.uvb_on) && n < minOf(L.uvb_off), "计划"],
      filter: [S.t >= S.filterPauseUntil, S.t >= S.filterPauseUntil ? "计划" : "喂食后暂停"], fan: [false, "计划"] };
    const curH = (S.devices.heater || {}).state;
    if (res.heater === "thermostat") want.heater = [true, "恒温器模式（由加热棒自带温控）"];
    else if (res.heater === "off") want.heater = [false, "安全规则"];
    else {
      let h = !!curH;
      if (res.water < target - 0.3) h = true; else if (res.water > target + 0.2) h = false;
      if (curH !== undefined && h !== curH && S.t - (S.lastSwitch.heater || 0) < 120) h = curH;
      want.heater = [h, `目标 ${target.toFixed(1)} ℃`];
    }
    Object.entries(S.manual).forEach(([k, m]) => { if (S.t < m.until) want[k] = [m.state, "手动"]; else delete S.manual[k]; });
    res.on.forEach((k) => (want[k] = [true, "安全规则"]));
    res.off.forEach((k) => (want[k] = [false, "安全规则"]));
    Object.entries(want).forEach(([k, [v, why]]) => setDevice(k, v, why));
    if (S.sim.dev.uvb_lamp) S.uvbHours += dtS / 3600;
    // 喂食
    plan.feedings.forEach((f) => {
      const slot = `${date}@${f.time}`, t = minOf(f.time);
      if (S.done.has(slot)) return;
      if (n >= t + 60) { S.done.add(slot); event("info", "feeding_missed", `${f.time} 的喂食已错过，不再补喂`); }
      else if (n >= t && !r.leak) feed(f.units, f.food, "plan", slot);
    });
    // 喂食复核
    S.reviews = S.reviews.filter((rv) => {
      if (S.t < rv.at) return true;
      rv.f.eaten_ratio = +clamp(1 - S.sim.food / rv.f.units, 0, 1).toFixed(2);
      if (rv.f.eaten_ratio < 0.5) event("info", "feeding_leftover", `这顿只吃了约 ${Math.round(rv.f.eaten_ratio * 100)}%，记得捞出残饵`);
      return false;
    });
    // 视觉：每 15 分钟识别位置，每分钟活动度
    if (S.t - S.lastPos >= 900) { S.lastPos = S.t; S.positions.push({ ts: S.t, where: S.sim.turtle.where }); }
    if (S.t - S.lastAct >= 60) { S.lastAct = S.t; S.activity = { score: Math.round((S.sim.turtle.where === "water" ? 25 : 4) + rnd() * 30), ts: S.t }; }
    ["10:30", "16:00"].forEach((h) => { const k = date + h; if (n >= minOf(h) && n < minOf(h) + 60 && !S.healthDone.has(k)) { S.healthDone.add(k); healthCheck(); } });
  }
  function advance(sec) { while (sec > 0) { const d = Math.min(30, sec); tick(d); sec -= d; } }
  function baskMinutesToday() { const d = dateStr(S.t); return S.positions.filter((p) => dateStr(p.ts) === d && p.where === "basking").length * 15; }

  // ---------------------------------------------------------------- 画面
  const cv = document.createElement("canvas"); cv.width = 400; cv.height = 300;
  function snapshot() {
    const g = cv.getContext("2d"), W = 400, H = 300, s = S.sim, t = s.turtle;
    g.fillStyle = "#2b6f71"; g.fillRect(0, 0, W, H);
    g.fillStyle = "#d9c6a3"; g.fillRect(W * 0.7, H * 0.15, W * 0.27, H * 0.65);
    if (s.dev.basking_lamp) { g.fillStyle = "rgba(232,163,61,0.25)"; g.beginPath(); g.arc(W * 0.84, H * 0.45, 95, 0, 7); g.fill(); }
    g.fillStyle = "#6b4e2e"; for (let i = 0; i < Math.round(s.food * 4); i++) { g.beginPath(); g.arc(W * (0.3 + 0.05 * Math.sin(i * 1.7)), H * (0.45 + 0.08 * Math.cos(i * 2.3)), 3, 0, 7); g.fill(); }
    const cx = t.x * W, cy = t.y * H, rr = 20 + (t.shell - 48) * 0.3;
    g.fillStyle = "#3F6B4F"; g.beginPath(); g.ellipse(cx, cy, rr, rr * 0.8, 0, 0, 7); g.fill();
    g.strokeStyle = "#2c4d38"; g.lineWidth = 2; g.stroke();
    g.fillStyle = "#557f63"; g.beginPath(); g.arc(cx - rr - 6, cy, 7, 0, 7); g.fill();
    g.fillStyle = "#f2f2ee"; g.font = "12px sans-serif";
    g.fillText(`模拟画面 ${dateStr(S.t)} ${hmStr(S.t)} · 水温 ${s.water.toFixed(1)}℃ · 晒点 ${s.bask.toFixed(1)}℃`, 10, H - 10);
    return cv.toDataURL("image/jpeg", 0.8);
  }
  function healthCheck() {
    const vis = rnd() > 0.1;
    S.health.unshift({ ts: S.t, risk: vis ? "normal" : "watch", summary: vis ? "（演示 AI）眼睛睁开无肿胀，甲壳未见白斑，活动正常。" : "（演示 AI）这张画面里看不清龟，下次巡检再看。", image_url: snapshot() });
    S.health.length = Math.min(S.health.length, 20);
  }

  // ---------------------------------------------------------------- 对话（演示 AI，按当前数据回答）
  function chat(msg) {
    const r = S.readings, plan = activePlan(dateStr(S.t)), actions = [];
    let reply;
    if (/水温|温度|冷|热/.test(msg)) reply = `现在水温 ${r.water_temp_1.toFixed(1)} ℃，${nowMin() < minOf(plan.lights.basking_off) && nowMin() >= minOf(plan.lights.basking_on) ? "白天" : "夜间"}目标 ${(nowMin() >= minOf(plan.lights.basking_on) && nowMin() < minOf(plan.lights.basking_off) ? plan.water_temp_day : plan.water_temp_night).toFixed(1)} ℃，晒点 ${r.bask_temp.toFixed(1)} ℃（范围 ${P().bask[0]}–${P().bask[2]} ℃）。加热棒现在${S.sim.dev.heater ? "开着" : "关着"}，由滞回控制自动调节。`;
    else if (/晒灯|灯/.test(msg)) { const off = /(关掉|关灯|关闭|熄)/.test(msg) && !/(晚关|晚点关|多开|延长)/.test(msg); reply = "可以临时调整，明天仍按计划。晒点上限仍由安全规则把关。"; actions.push({ type: "set_device", device: "basking_lamp", state: !off, minutes: 30, reason: off ? "按你的要求先关灯 30 分钟" : "按你的要求多开 30 分钟" }); }
    else if (/喂|饿|吃/.test(msg)) { const why = checkFeeding(1); reply = `今天已经喂了 ${S.feedings.filter((f) => dateStr(f.ts) === dateStr(S.t)).length} 次。` + (why ? `现在不建议加喂：${why}。` : "可以少量加喂 1 份。"); if (!why) actions.push({ type: "feed", units: 1, reason: "少量加喂" }); }
    else if (/计划|为什么|调整/.test(msg)) { const row = S.plans[dateStr(S.t)]; reply = (plan.summary || "") + (row && row.adjustments.length ? ` 安全边界改过 ${row.adjustments.length} 处：${row.adjustments.join("；")}。` : ""); actions.push({ type: "regenerate_plan", reason: "按最新数据重新规划" }); }
    else if (/健康|生病|眼|壳|病/.test(msg)) { const h = S.health[0]; reply = (h ? `最近一次巡检（${hmStr(h.ts)}）：${h.summary.replace("（演示 AI）", "")}` : "今天还没做巡检，可以在「龟龟」页点「立即巡检」。") + " 如果看到眼睛肿胀、张口呼吸、游泳歪斜、甲壳变软或连续拒食，请尽快找爬宠兽医。"; }
    else reply = `一切正常：${P().name}，今天晒背 ${baskMinutesToday()} 分钟，水温 ${r.water_temp_1.toFixed(1)} ℃，TDS ${r.tds} ppm。你可以问我水温、喂食、晒灯、计划或健康。`;
    return { reply: "（演示 AI）" + reply, actions };
  }

  // ---------------------------------------------------------------- API
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  function status() {
    const date = dateStr(S.t), row = S.plans[date], r = S.readings, t = [r.water_temp_1, r.water_temp_2].filter(validT);
    return { now: iso(S.t), simulation: true, sim_faults: [...S.sim.faults], role: "admin",
      species: { id: S.species, name: P().name, stage: stage() }, mode: S.mode, node: { online: true, id: "sim" },
      readings: r, water_temp: t.length ? +(t.reduce((a, b) => a + b, 0) / t.length).toFixed(2) : null,
      devices: Object.fromEntries(Object.keys(LABEL).filter((k) => S.devices[k]).map((k) => [k, { ...S.devices[k] }])), alerts: Object.values(S.alerts),
      turtle_position: { where: S.sim.turtle.where }, activity: S.activity,
      plan: { date, status: row ? row.status : null, source: row ? row.source : null, active: activePlan(date) },
      basking_minutes_today: baskMinutesToday(), uvb_lamp_hours: +S.uvbHours.toFixed(1), camera: { enabled: true, live_url: "" },
      ai_provider: "demo", approval: S.approval };
  }
  function route(method, path, q, body) {
    const today = dateStr(S.t);
    if (path === "/api/status") return status();
    if (path === "/api/telemetry") {
      const keys = (q.get("keys") || "water_temp_1").split(","), hours = +(q.get("hours") || 24), b = Math.max(60, hours * 3600 / 240);
      const pts = S.tel.filter((p) => p.t >= S.t - hours * 3600), series = {};
      keys.forEach((k) => { const g = new Map(); pts.forEach((p) => { if (typeof p[k] !== "number" || !validT(p[k]) && k.startsWith("water")) return; const kk = Math.floor(p.t / b) * b; const a = g.get(kk) || [0, 0]; a[0] += p[k]; a[1]++; g.set(kk, a); }); series[k] = [...g].map(([t, [s, n]]) => ({ t, v: +(s / n).toFixed(3) })); });
      return { bucket_s: b, series };
    }
    if (path === "/api/events") return { events: S.events.slice(0, +(q.get("limit") || 50)) };
    if (path === "/api/plan" && method === "GET") {
      const row = S.plans[today];
      return { date: today, row: row ? { ...row } : null, active: activePlan(today),
        recent: Object.values(S.plans).sort((a, b) => (a.plan.date < b.plan.date ? 1 : -1)).map((r) => ({ date: r.plan.date, status: r.status, summary: r.plan.summary })) };
    }
    if (path === "/api/plan/approve") { if (S.plans[today]) { S.plans[today].status = "active"; event("info", "plan_approved", `${today} 计划已批准`); } return { ok: true }; }
    if (path === "/api/plan/regenerate") return { ok: true, row: generatePlan(today, "manual") };
    const dm = path.match(/^\/api\/devices\/(\w+)$/);
    if (dm) { if (body.state === "auto") delete S.manual[dm[1]]; else S.manual[dm[1]] = { state: !!body.state, until: S.t + (body.minutes || 30) * 60 }; advance(5); return { ok: true }; }
    if (path === "/api/feed") { const r = feed(+body.units || 1, body.food || "pellet", "manual"); return [r, r.ok ? 200 : 409]; }
    if (path === "/api/turtles" && method === "GET") return { turtles: S.turtles.map((t) => ({ id: t.id, name: t.name, weight_g: last(t).weight_g, shell_mm: last(t).shell_mm, measured_at: last(t).ts, history: t.history })), feedings: S.feedings.slice(0, 30) };
    const mm = path.match(/^\/api\/turtles\/(\d+)\/measurements$/);
    if (mm) { const t = S.turtles.find((x) => x.id === +mm[1]); if (t) t.history.push({ ts: S.t, weight_g: body.weight_g || last(t).weight_g, shell_mm: body.shell_mm || last(t).shell_mm }); if (body.shell_mm >= P().upgrade) event("info", "upgrade_tank", `背甲已到 ${body.shell_mm} mm，建议准备更大的缸`); return { ok: true }; }
    if (path === "/api/health" && method === "GET") return { checks: S.health };
    if (path === "/api/health/run") { healthCheck(); return { ok: true }; }
    if (path === "/api/chat") return chat(String(body.message || ""));
    if (path === "/api/actions/execute") {
      const a = body.action || {};
      if (a.type === "set_device") { S.manual[a.device] = { state: !!a.state, until: S.t + (a.minutes || 30) * 60 }; advance(5); return { ok: true }; }
      if (a.type === "feed") return feed(a.units || 1, "pellet", "manual");
      if (a.type === "regenerate_plan") { generatePlan(today, "chat"); return { ok: true }; }
      return [{ error: "不支持的动作" }, 400];
    }
    if (path === "/api/settings") { if (SPECIES[body.species]) S.species = body.species; if (body.approval) S.approval = body.approval; if (body.owner_notes != null) S.notes = body.owner_notes; return { ok: true }; }
    if (path === "/api/water-changed") { S.sim.tds = S.sim.tdsBase + 5; event("info", "water_changed", "已换水，TDS 基线已更新"); return { ok: true }; }
    if (path === "/api/meta") return { species: Object.entries(SPECIES).map(([id, s]) => ({ id, name: s.name })), current: S.species, approval: S.approval, simulation: true };
    if (path === "/api/sim/fault") { (body.on ? S.sim.faults.add(body.fault) : S.sim.faults.delete(body.fault)); advance(30); return { ok: true, faults: [...S.sim.faults] }; }
    return [{ error: "not found" }, 404];
  }
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    if (!url.pathname.startsWith("/api/")) return realFetch(input, init);
    let body = {};
    try { body = init.body ? JSON.parse(init.body) : {}; } catch { body = {}; }
    const out = route((init.method || "GET").toUpperCase(), url.pathname, url.searchParams, body);
    return Array.isArray(out) ? json(out[0], out[1]) : json(out);
  };

  // ---------------------------------------------------------------- 启动：从今天 0 点快进到 08:10，再按倍速实时运行
  generatePlan(dateStr(S.t), "startup");
  advance(8 * 3600 + 600);
  window.GH_DEMO = { snapshotUrl: snapshot };
  let lastReal = performance.now();
  setInterval(() => { const now = performance.now(); advance(Math.min(3600, (now - lastReal) / 1000 * S.speed)); lastReal = now; updateBar(); }, 500);

  // 演示控制条
  const bar = document.createElement("div");
  bar.className = "demo-bar";
  bar.innerHTML = `<span>浏览器演示：硬件由模拟器代替，数据不保存 · 模拟时间 <b id="demoClock"></b></span>
    <span class="demo-speed" role="group" aria-label="模拟倍速">${[1, 60, 600].map((v) => `<button type="button" data-speed="${v}">${v}×</button>`).join("")}</span>`;
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("header.top").after(bar);
    bar.querySelectorAll("[data-speed]").forEach((b) => b.addEventListener("click", () => { S.speed = +b.dataset.speed; updateBar(); }));
    updateBar();
  });
  function updateBar() {
    const c = document.getElementById("demoClock"); if (c) c.textContent = `${hmStr(S.t)}`;
    bar.querySelectorAll("[data-speed]").forEach((b) => b.classList.toggle("on", +b.dataset.speed === S.speed));
  }
})();
