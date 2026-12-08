/* 设备密钥只在本次表单输入时发送到 Hub。已绑定设备用 ID 取回映射，不回传密钥。 */
function setupTuya({ api, refresh, toast }) {
  const el = id => document.getElementById("tuya" + id);
  const roles = { heater: "加热棒", basking_lamp: "晒背灯", uvb_lamp: "UVB 灯", filter: "过滤器", fan: "排风扇" };
  let devices = [], found = [], reserved = [], editing = null;
  const post = (action, body) => api("/hub/api/tuya/" + action, { method: "POST", body });
  const connection = () => ({
    device_id: el("Id").value.trim(), ip: el("Ip").value.trim(),
    version: el("Version").value, local_key: el("Key").value
  });

  function message(text, error = false) {
    el("Message").textContent = text;
    el("Message").classList.toggle("error", error);
  }
  async function run(text, callback) {
    if (el("Fields").disabled) return;
    el("Fields").disabled = true;
    message(text);
    try {
      await callback();
    } catch (e) {
      message(e.message, true);
      el("Message").scrollIntoView({ block: "nearest" });
    } finally {
      el("Fields").disabled = false;
    }
  }
  function channels() {
    if (el("Kind").value === "feeder") {
      return [{ role: "feeder", dp: Number(el("FeedDp").value), value_mode: el("Mode").value }];
    }
    const rows = [];
    for (const node of el("Map").children) {
      const row = { role: node.dataset.role };
      for (const input of node.querySelectorAll("[name]")) {
        if (input.value) row[input.name] = input.name === "power_scope" ? input.value : Number(input.value);
      }
      if (row.dp) rows.push(row);
    }
    return rows;
  }

  function drawMap(rows, points = {}) {
    el("Map").replaceChildren();
    for (const [role, label] of Object.entries(roles)) {
      const group = document.createElement("div");
      group.className = "tuya-channel";
      group.dataset.role = role;
      const row = rows.find(c => c.role === role) || {};
      group.innerHTML = '<label>' + label + '<select name="dp"></select></label>' +
        '<details><summary>选填计量数据</summary>' +
        '<label>计量范围<select name="power_scope"><option value="total">整排合计（只填一次）</option>' +
        '<option value="channel">此插孔独立计量</option></select></label>' +
        ['power', 'energy'].map((name, i) => '<div class="tuya-pair"><label>' + (i ? '累计电量' : '实时功率') +
          ' DP<input type="number" min="1" max="255" name="' + name + '_dp"></label><label>倍率 → ' +
          (i ? 'kWh' : 'W') + '<input type="number" min="0.00000001" step="any" name="' + name + '_scale" placeholder="1"></label></div>').join("") +
        '</details>';
      const select = group.querySelector("select");
      select.add(new Option(reserved.includes(role) ? "YAML 已占用" : "不接管", ""));
      select.disabled = reserved.includes(role);
      for (const [id, value] of Object.entries(points)) {
        if (typeof value === "boolean") select.add(new Option("DP " + id + (value ? " · 开" : " · 关"), id));
      }
      if (row.dp && typeof points[row.dp] !== "boolean") select.add(new Option("DP " + row.dp + " · 待核实", row.dp));
      for (const input of group.querySelectorAll("[name]")) {
        if (row[input.name] != null) input.value = row[input.name];
      }
      const details = group.querySelector("details");
      details.hidden = !select.value;
      select.onchange = () => { details.hidden = !select.value; };
      el("Map").append(group);
    }
  }
  function toggleKind() {
    const feeder = el("Kind").value === "feeder";
    el("Map").hidden = feeder;
    el("Feed").hidden = !feeder;
  }
  function invalidate() {
    el("Points").textContent = "读取只查询状态。用排插实体键切换单个空插孔，再读一次找出变化的 DP。";
    el("Save").disabled = true;
  }
  function edit(device = null) {
    editing = device;
    el("Id").readOnly = Boolean(device);
    el("Id").value = device?.device_id || "";
    el("Ip").value = device?.ip || "";
    el("Version").value = device?.version || "3.3";
    el("Key").value = "";
    el("Key").placeholder = device ? "留空沿用原密钥" : "留空从 Mac 本机向导文件读取";
    el("Remove").hidden = !device;
    const rows = device?.channels || [];
    const feeder = rows.find(c => c.role === "feeder");
    el("Kind").value = feeder ? "feeder" : "strip";
    el("FeedDp").value = feeder?.dp || "";
    el("Mode").value = feeder?.value_mode || "trigger";
    drawMap(rows);
    toggleKind();
    invalidate();
    message("");
  }
  function show(data) {
    devices = data.devices;
    reserved = data.reserved;
    el("Saved").replaceChildren(new Option("添加新设备", ""));
    for (const device of devices) {
      const names = device.channels.map(c => roles[c.role] || "喂食器").join("、");
      el("Saved").add(new Option(device.ip + " · " + names, device.device_id));
    }
    el("Results").hidden = true;
    edit();
  }
  el("Open").onclick = async () => {
    try {
      show(await api("/hub/api/tuya"));
      el("Dialog").showModal();
      el("Dialog").scrollTop = 0;
    } catch (e) { toast(e.message); }
  };
  el("Dialog").onclose = () => { el("Key").value = ""; };
  el("Close").onclick = () => el("Dialog").close();
  el("Saved").onchange = () => edit(devices.find(d => d.device_id === el("Saved").value));
  el("Kind").onchange = toggleKind;
  for (const name of ["Id", "Ip", "Version", "Key"]) el(name).oninput = invalidate;
  el("Scan").onclick = () => run("正在监听局域网广播…", async () => {
    found = (await post("scan", {})).devices;
    const select = el("Results");
    select.replaceChildren(new Option("选择搜索结果", ""));
    found.forEach((d, i) => select.add(new Option(d.ip + " · " + d.device_id, i)));
    select.hidden = !found.length;
    message(found.length ? "请选择设备，或手动填写连接参数。" : "未收到设备广播，可手动填写设备 ID、IP 和版本。");
  });
  el("Results").onchange = () => {
    const result = found[el("Results").value];
    if (!result) return;
    el("Saved").value = devices.some(d => d.device_id === result.device_id) ? result.device_id : "";
    el("Saved").onchange();
    el("Id").value = result.device_id;
    el("Ip").value = result.ip;
    el("Version").value = result.version;
  };
  el("Probe").onclick = () => run("正在读取设备状态…", async () => {
    el("Save").disabled = true;
    const { dps } = await post("probe", connection());
    el("Points").textContent = Object.entries(dps).map(([k, v]) =>
      "DP " + k + " · " + (typeof v === "boolean" ? (v ? "开" : "关") : v)).join("　") || "没有可显示的布尔或数值数据点";
    if (el("Kind").value === "strip") drawMap(channels(), dps);
    el("Save").disabled = false;
    message("读取成功。仅选择已经核实的插孔，避开总开关和 USB。");
  });
  el("Form").onsubmit = e => {
    e.preventDefault();
    if (el("Save").disabled) return;
    const rows = channels();
    if (!rows.length) return message("请先为一个用途选择开关 DP。", true);
    const summary = rows.map(c => (roles[c.role] || "喂食器") + " → DP " + c.dp).join("，");
    if (!confirm(summary + "。保存后立即按计划控制，未选中的旧映射停止管理且不改变通断。已断开负载并确认对应关系？")) return;
    run("正在复核设备…", async () => {
      await post("save", { ...connection(), channels: rows });
      el("Dialog").close();
      await refresh();
      toast("已接入，等待下一轮状态回读");
    });
  };
  el("Remove").onclick = () => {
    if (!editing || !confirm("解除后不再控制此设备，插孔保持当前通断。已安排好加热与过滤的供电？")) return;
    run("正在解除绑定…", async () => {
      await post("remove", { device_id: editing.device_id });
      el("Dialog").close();
      await refresh();
      toast("已解除绑定");
    });
  };
}
