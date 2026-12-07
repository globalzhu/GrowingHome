/* GrowingHome Web App：原生 JS，无需构建。所有数据来自 Hub 的 /api。 */
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* 无痕模式等场景下不保存 */ } },
  };
  let token = store.get("gh_token") || new URLSearchParams(location.search).get("token") || "";
  let status = null;
  let meta = null;
  const POS = { basking: "正在晒台上晒背", water: "在水里活动", unknown: "暂时看不到" };
  const RISK = { normal: ["正常", "ok"], watch: ["留意", "warn"], concern: ["需关注", "crit"], urgent: ["紧急", "crit"] };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (v, d = 1) => (typeof v === "number" ? v.toFixed(d) : "—");
  const hm = (ts) => new Date(ts * 1000).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

  async function api(path, opts = {}) {
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = "Bearer " + token;
    const res = await fetch(path, { ...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    if (res.status === 401) { toast("需要访问令牌，请在设置里填写"); throw new Error("401"); }
    const ct = res.headers.get("content-type") || "";
    const data = ct.includes("json") ? await res.json() : null;
    if (!res.ok) throw new Error(data?.error || data?.message || "请求失败，请检查 Hub 连接");
    return data;
  }
  function toast(msg) {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 2600);
  }

  // ---------------- 页签
  $$(".tabs button").forEach((b) => b.addEventListener("click", () => {
    $$(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
    $$(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + b.dataset.tab));
    loadTab(b.dataset.tab);
  }));
  function loadTab(name) {
    if (name === "live") refreshLive();
    if (name === "keeper") loadPlan();
    if (name === "turtle") loadTurtles();
    if (name === "devices") loadEvents();
  }

  // ---------------- 总览
  async function refreshStatus() {
    try { status = await api("/api/status"); } catch { return; }
    const s = status, r = s.readings || {};
    const mode = { normal: ["运行正常", "ok"], safe: ["安全模式", "crit"], thermostat: ["恒温器模式", "warn"] }[s.mode] || [s.mode, ""];
    $("#modeChip").textContent = (s.simulation ? "模拟 · " : "") + mode[0];
    $("#modeChip").className = "chip " + mode[1];
    $("#speciesLine").textContent = `${s.species.name} · ${s.species.stage === "juvenile" ? "幼体" : "成体"}`;
    $("#whereLine").textContent = POS[s.turtle_position.where] || POS.unknown;
    $("#baskLine").textContent = `今日晒背 ${Math.round(s.basking_minutes_today || 0)} 分钟 · 活动度 ${s.activity.score ?? "—"}`;
    const plan = s.plan.active;
    $("#tWater").textContent = fmt(s.water_temp) + "℃";
    const nowT = (s.now || "").slice(11, 16);
    const day = nowT >= plan.lights.basking_on && nowT < plan.lights.basking_off;
    $("#tWaterSub").textContent = `目标 ${fmt(day ? plan.water_temp_day : plan.water_temp_night)}℃`;
    $("#tBask").textContent = fmt(r.bask_temp) + "℃";
    const lamp = s.devices.basking_lamp?.state;
    $("#tBaskSub").textContent = lamp == null ? "晒灯状态未知" : lamp ? "晒灯开" : "晒灯关";
    $("#tTds").textContent = r.tds != null ? Math.round(r.tds) : "—";
    $("#tTdsSub").textContent = "ppm";
    $("#tLevel").textContent = r.level_low ? "偏低" : r.level_high ? "偏高" :
      r.level_low === false && s.node?.online !== false ? "正常" : "待确认";
    $("#tAir").textContent = `气温 ${fmt(r.air_temp)}℃ · 湿度 ${fmt(r.air_humidity, 0)}%`;
    $("#alerts").innerHTML = (s.alerts || []).map((a) => `<div class="alert ${a.level}">${esc(a.message)}</div>`).join("");
    renderTimeline(plan, s.plan, nowT);
    if (!refreshStatus._thumbAt || Date.now() - refreshStatus._thumbAt > 30000) {
      refreshStatus._thumbAt = Date.now();
      $("#heroThumb").src = snapUrl();
    }
  }
  function renderTimeline(plan, info, now) {
    const items = [
      [plan.lights.basking_on, "晒灯开"], [plan.lights.uvb_on, "UVB 开"],
      ...plan.feedings.map((f) => [f.time, `喂食 ${f.units} 份（${{ pellet: "龟粮", protein: "蛋白质", greens: "蔬菜" }[f.food] || f.food}）`]),
      [plan.lights.uvb_off, "UVB 关"], [plan.lights.basking_off, `晒灯关，夜间水温 ${fmt(plan.water_temp_night)}℃`],
    ].sort((a, b) => a[0].localeCompare(b[0]));
    $("#timeline").innerHTML = items.map(([t, txt]) => `<li class="${t <= now ? "past" : ""}"><span class="t">${t}</span>${esc(txt)}</li>`).join("");
    const st = { active: ["执行中", "ok"], pending: ["待你确认", "warn"] }[info.status] || ["默认", ""];
    $("#planChip").textContent = st[0]; $("#planChip").className = "chip " + st[1];
    const tasks = plan.human_tasks || [];
    $("#todo").innerHTML = tasks.length ? `<p class="muted">待你处理：${tasks.map((t) => esc(t.title)).join("、")}</p>` : "";
  }
  async function drawChart() {
    let d; try { d = await api("/api/telemetry?keys=water_temp_1,bask_temp&hours=24"); } catch { return; }
    const svg = $("#chart"), W = Math.max(200, Math.round(svg.clientWidth || 340)), H = 140, P = 6;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const all = [...d.series.water_temp_1, ...d.series.bask_temp];
    if (!all.length) { svg.innerHTML = `<text x="10" y="70" fill="currentColor" font-size="12">还没有数据</text>`; return; }
    const t0 = Math.min(...all.map((p) => p.t)), t1 = Math.max(...all.map((p) => p.t)) || t0 + 1;
    const v0 = Math.floor(Math.min(...all.map((p) => p.v)) - 1), v1 = Math.ceil(Math.max(...all.map((p) => p.v)) + 1);
    const x = (t) => P + ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * P);
    const y = (v) => H - P - ((v - v0) / Math.max(1, v1 - v0)) * (H - 2 * P);
    const path = (pts) => pts.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
    svg.innerHTML = `<path d="${path(d.series.water_temp_1)}" fill="none" stroke="#2E8C8C" stroke-width="2"/>
      <path d="${path(d.series.bask_temp)}" fill="none" stroke="#E8A33D" stroke-width="2"/>
      <text x="${W - P}" y="12" text-anchor="end" font-size="10" fill="currentColor">${v1}℃</text>
      <text x="${W - P}" y="${H - 8}" text-anchor="end" font-size="10" fill="currentColor">${v0}℃</text>`;
    $("#chartNote").textContent = `每 ${Math.round(d.bucket_s / 60)} 分钟一个点`;
  }

  // ---------------- 直播
  const snapUrl = () => (window.GH_DEMO ? window.GH_DEMO.snapshotUrl() : "/api/snapshot.jpg?t=" + Date.now() + (token ? "&token=" + encodeURIComponent(token) : ""));
  function refreshLive() {
    const live = status && status.camera.live_url;
    $("#liveFrame").hidden = !live; $("#liveImg").hidden = !!live;
    if (live) { if ($("#liveFrame").src !== live) $("#liveFrame").src = live; return; }
    $("#liveImg").src = snapUrl();
    $("#liveTime").textContent = "画面时间 " + new Date().toLocaleTimeString("zh-CN");
  }
  $("#refreshImg").addEventListener("click", refreshLive);
  $$("[data-feed]").forEach((b) => b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      const r = await fetch("/api/feed", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify({ units: +b.dataset.feed }) }).then((x) => x.json());
      $("#feedMsg").textContent = r.ok ? "投喂指令已确认，请观察实际出料" : (r.message || r.error || "未确认投喂结果");
    } finally { b.disabled = false; }
  }));

  // ---------------- 管家
  async function loadPlan() {
    const d = await api("/api/plan");
    const row = d.row, plan = d.active;
    const st = row ? ({ active: ["执行中", "ok"], pending: ["待你确认", "warn"] }[row.status] || [row.status, ""]) : ["默认", ""];
    $("#planStatus").textContent = st[0] + (row ? ` · ${{ ai: "AI", fallback_yesterday: "沿用昨日", default: "物种默认" }[row.source] || row.source}` : "");
    $("#planStatus").className = "chip " + st[1];
    $("#planSummary").textContent = plan.summary || "";
    $("#planAdj").innerHTML = (row?.adjustments || []).map((a) => `<div class="adj">安全边界调整：${esc(a)}</div>`).join("");
    $("#approveBtn").hidden = !(row && row.status === "pending");
    $("#planHistory").innerHTML = d.recent.map((p) => `<li><span>${p.date}</span><span class="muted">${esc((p.summary || "").slice(0, 40))}</span></li>`).join("");
  }
  $("#approveBtn").addEventListener("click", async () => { await api("/api/plan/approve", { method: "POST", body: {} }); toast("已批准"); loadPlan(); });
  $("#regenBtn").addEventListener("click", async (e) => {
    e.target.disabled = true; toast("龟管家正在重新规划…");
    try { await api("/api/plan/regenerate", { method: "POST", body: {} }); loadPlan(); refreshStatus(); } finally { e.target.disabled = false; }
  });
  function addMsg(text, who, actions = []) {
    const div = document.createElement("div");
    div.className = "msg " + who; div.textContent = text;
    actions.forEach((a) => {
      const box = document.createElement("div"); box.className = "action";
      const devName = (status && status.devices[a.device] && status.devices[a.device].label) || a.device;
      const label = a.type === "set_device" ? `${a.state ? "打开" : "关闭"}${devName} ${a.minutes} 分钟` : a.type === "feed" ? `喂 ${a.units} 份` : "重新生成今日计划";
      box.innerHTML = `建议：${esc(label)}<br><span class="muted">${esc(a.reason)}</span><br>`;
      const btn = document.createElement("button"); btn.className = "btn small"; btn.textContent = "确认执行";
      btn.onclick = async () => { btn.disabled = true; const r = await api("/api/actions/execute", { method: "POST", body: { action: a } }); toast(r.ok ? "已执行" : "没有执行：" + (r.message || "")); };
      box.appendChild(btn); div.appendChild(box);
    });
    $("#chatLog").appendChild(div); $("#chatLog").scrollTop = 1e9;
  }
  $("#chatForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("#chatInput").value.trim(); if (!msg) return;
    $("#chatInput").value = ""; addMsg(msg, "me");
    try { const r = await api("/api/chat", { method: "POST", body: { message: msg } }); addMsg(r.reply, "ai", r.actions || []); }
    catch (err) { addMsg("出错了：" + err.message, "ai"); }
  });

  // ---------------- 龟龟
  async function loadTurtles() {
    const [t, h] = await Promise.all([api("/api/turtles"), api("/api/health")]);
    $("#turtleCards").innerHTML = t.turtles.map((x) => `<div class="card"><div class="card-head"><h3>${esc(x.name)}</h3><span class="muted">${x.measured_at ? "更新于 " + hm(x.measured_at) : ""}</span></div>
      <div class="tiles"><div class="tile"><div class="label">体重</div><div class="value">${fmt(x.weight_g)} g</div></div>
      <div class="tile"><div class="label">背甲</div><div class="value">${fmt(x.shell_mm, 0)} mm</div></div></div>
      <p class="muted">${x.history.length} 条测量记录</p></div>`).join("") || `<div class="card muted">还没有龟档案</div>`;
    $("#mTurtle").innerHTML = t.turtles.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join("");
    $("#healthList").innerHTML = h.checks.map((c) => {
      const [label, cls] = RISK[c.risk] || [c.risk, ""];
      const src = c.image_url || (c.image ? `/api/snapshots/${encodeURIComponent(c.image)}${token ? "?token=" + encodeURIComponent(token) : ""}` : "");
      const img = src ? `<img class="thumb" src="${src}" alt="巡检抓拍">` : "";
      return `<li>${img}<span style="flex:1">${esc(c.summary)}<br><span class="muted">${hm(c.ts)}</span></span><span class="chip ${cls}">${label}</span></li>`;
    }).join("") || `<li class="muted">还没有巡检记录</li>`;
    $("#feedList").innerHTML = t.feedings.map((f) => `<li><span>${hm(f.ts)} · ${f.units} 份 · ${f.source === "manual" ? "手动" : "计划"}</span><span class="muted">${f.eaten_ratio != null ? "吃掉约 " + Math.round(f.eaten_ratio * 100) + "%" : "待复核"}</span></li>`).join("") || `<li class="muted">还没有喂食记录</li>`;
  }
  $("#measureForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = $("#mTurtle").value; if (!id) return;
    await api(`/api/turtles/${id}/measurements`, { method: "POST", body: { weight_g: +$("#mWeight").value || null, shell_mm: +$("#mShell").value || null } });
    toast("已记录"); loadTurtles();
  });
  $("#healthBtn").addEventListener("click", async (e) => {
    e.target.disabled = true; toast("正在巡检…");
    try { await api("/api/health/run", { method: "POST", body: {} }); loadTurtles(); } finally { e.target.disabled = false; }
  });

  // ---------------- 设备
  setupTuya({ api, toast, refresh: async () => { await refreshStatus(); renderDevices(); } });
  function meterText(d) {
    const parts = [];
    if (d.power_w != null) parts.push(fmt(d.power_w) + " W");
    if (d.energy_kwh != null) parts.push(fmt(d.energy_kwh, 3) + " kWh");
    if (!parts.length) return "";
    return "<br><span class='why'>" + (d.power_scope === "total" ? "整排合计" : "单孔") + " · " + parts.join(" / ") + "</span>";
  }
  function renderDevices() {
    if (!status) return;
    $("#tuyaOpen").hidden = !status.tuya_setup || status.simulation;
    $("#tuyaHint").hidden = window.GH_DEMO || !$("#tuyaOpen").hidden;
    $("#tuyaHint").textContent = status.simulation ? "模拟模式不会连接真实设备。关闭模拟后可接入涂鸦。" : "请设置 Hub 管理员令牌并登录，再接入涂鸦。";
    $("#feederStatus").textContent = status.feeder?.driver === "tuya_feeder" ? "喂食器已绑定 · 前往直播页手动投喂" : "";
    $("#deviceList").innerHTML = Object.entries(status.devices).map(([name, d]) => `<li>
      <span><span class="state ${d.state == null ? "unknown" : d.state ? "on" : ""}"></span><span class="name">${esc(d.label)} · ${d.state == null ? "待确认" : d.state ? "开" : "关"}</span>
      <br><span class="why">${d.driver === "tuya" ? "DP " + esc(d.dp ?? 1) + " · " : ""}${esc(d.error || d.reason || "等待回读")}</span>${meterText(d)}</span>
      <span class="ctrl" ${status.role === "viewer" ? "hidden" : ""}><button class="btn small" data-dev="${esc(name)}" data-state="on">开</button><button class="btn small ghost" data-dev="${esc(name)}" data-state="off">关</button><button class="btn small ghost" data-dev="${esc(name)}" data-state="auto">自动</button></span></li>`).join("") || '<li class="muted">暂无开关设备</li>';
    $$("[data-dev]").forEach((b) => b.addEventListener("click", async () => {
      const st = b.dataset.state;
      b.disabled = true;
      try {
        await api(`/api/devices/${b.dataset.dev}`, { method: "POST", body: { state: st === "auto" ? "auto" : st === "on", minutes: 30 } });
        toast(st === "auto" ? "已交回自动控制" : "手动控制 30 分钟（安全规则仍然优先）");
      } catch (e) { toast(e.message); }
      await refreshStatus(); renderDevices();
    }));
    $("#simCard").hidden = !status.simulation;
    $$("[data-fault]").forEach((c) => { c.checked = (status.sim_faults || []).includes(c.dataset.fault); });
  }
  async function loadEvents() {
    renderDevices();
    const d = await api("/api/events?limit=60");
    $("#eventList").innerHTML = d.events.map((e) => `<li><span>${esc(e.message)}<br><span class="muted">${hm(e.ts)}</span></span><span class="chip ${e.level === "critical" ? "crit" : e.level === "warning" ? "warn" : ""}">${{ info: "信息", warning: "警告", critical: "紧急" }[e.level]}</span></li>`).join("");
  }
  $("#waterChanged").addEventListener("click", async () => { await api("/api/water-changed", { method: "POST", body: {} }); toast("已记录换水"); });
  $$("[data-fault]").forEach((c) => c.addEventListener("change", async () => {
    await api("/api/sim/fault", { method: "POST", body: { fault: c.dataset.fault, on: c.checked } });
    toast(c.checked ? "已注入故障，看看安全规则怎么处理" : "已解除故障"); await refreshStatus(); loadEvents();
  }));

  // ---------------- 设置
  $("#settingsBtn").addEventListener("click", async () => {
    try { meta = await api("/api/meta"); } catch { meta = null; }
    $("#sToken").value = token;
    if (meta) {
      $("#sSpecies").innerHTML = meta.species.map((s) => `<option value="${s.id}" ${s.id === meta.current ? "selected" : ""}>${esc(s.name)}</option>`).join("");
      $("#sApproval").value = meta.approval;
    }
    $("#settings").showModal();
  });
  $("#settings").addEventListener("close", async () => {
    if ($("#settings").returnValue !== "save") return;
    token = $("#sToken").value.trim(); store.set("gh_token", token);
    try {
      await api("/api/settings", { method: "POST", body: { species: $("#sSpecies").value, approval: $("#sApproval").value, owner_notes: $("#sNotes").value } });
      toast("已保存");
    } catch (e) { toast("保存失败：" + e.message); }
    refreshStatus().then(renderDevices);
  });

  // ---------------- 启动
  refreshStatus().then(() => { drawChart(); renderDevices(); });
  setInterval(() => { refreshStatus().then(() => { if ($("#tab-devices").classList.contains("active")) renderDevices(); }); }, 5000);
  setInterval(drawChart, window.GH_DEMO ? 5000 : 60000);
  setInterval(() => { if ($("#tab-live").classList.contains("active")) refreshLive(); }, 5000);
})();
