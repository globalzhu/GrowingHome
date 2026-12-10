import { KitDesk } from "./KitDesk";
import { Inventory, InventoryFields } from "./Inventory";
import React, { useRef, useState } from "react";
import type {
  EquipmentChange,
  EquipmentSnapshot as Data,
} from "../../../packages/contracts/equipment";
import { Modal, Result, stamp, useRead } from "./SupportCommon";
import { yuan, type FarmProps } from "./FarmData";
import "./equipment.css";
type Plan = Data["plans"][number];
type Asset = Data["assets"][number];
type Order = Data["orders"][number];
type Kind = EquipmentChange["kind"];
export type EquipmentFocus = {
  deviceId?: string;
  gatewayId?: string;
  habitatId?: string;
  assetId?: string;
  maintenance?: boolean;
  filter?: Exclude<Filter, "全部">;
  label?: string;
};
type Props = FarmProps & {
  focus?: EquipmentFocus;
  kits: boolean;
  showKits: (open: boolean) => void;
  onLocate?: (habitatId: string, deviceId?: string) => void;
  onExitFocus?: () => void;
};
type Edit = {
  kind: Kind;
  plan: Plan;
  asset?: Asset;
  order?: Order;
  target?: EquipmentFocus;
};
const inactive = (a: Asset) =>
  ["disabled", "retired", "returned"].includes(a.state);

// Use the actual binding graph. A planning zone or an installation note is never a room ID.
function fieldLink(data: Data, ref: EquipmentFocus, tankId?: string | null) {
  const device = data.devices.find((d) => d.id === ref.deviceId);
  const gatewayId = ref.gatewayId ?? device?.gateway_id;
  const gateway = data.gateways.find((g) => g.id === gatewayId);
  const tank = data.tanks.find((t) => t.id === tankId);
  const rooms = new Set(
    [
      ref.habitatId,
      device?.habitat_id,
      gateway?.habitat_id,
      tank?.habitat_id,
    ].filter((v): v is string => !!v),
  );
  const conflict = !!(
    (ref.habitatId &&
      data.habitats &&
      !data.habitats.some((h) => h.id === ref.habitatId)) ||
    (ref.deviceId && !device) ||
    (gatewayId && !gateway) ||
    (tankId && !tank) ||
    (device && device.gateway_id !== gatewayId) ||
    rooms.size > 1 ||
    (tank && !tank.habitat_id && gateway)
  );
  const habitatId = conflict ? undefined : [...rooms][0];
  const room = data.habitats?.find((h) => h.id === habitatId);
  return { device, gateway, tank, conflict, habitatId, room };
}
function assetLink(data: Data, a: Asset) {
  return fieldLink(
    data,
    {
      deviceId: a.device_id ?? undefined,
      gatewayId: a.gateway_id ?? undefined,
    },
    a.tank_id,
  );
}
function inScope(data: Data, a: Asset, focus: EquipmentFocus) {
  if (focus.assetId && focus.assetId !== a.id) return false;
  if (!focus.deviceId && !focus.gatewayId && !focus.habitatId) return true;
  if (inactive(a)) return false;
  const link = assetLink(data, a);
  return (
    !link.conflict &&
    (!focus.deviceId || focus.deviceId === link.device?.id) &&
    (!focus.gatewayId || focus.gatewayId === link.gateway?.id) &&
    (!focus.habitatId || focus.habitatId === link.habitatId)
  );
}
type Start = (kind: Kind, order?: Order, asset?: Asset) => void;
const labels: Record<Kind, string> = {
  inventory: "检测与折旧",
  plan: "盘点与计划",
  order: "登记下单",
  receive: "登记到货",
  register: "已有实物编号",
  cancel: "取消在途余量",
  install: "安装与绑定",
  calibrate: "校准验收",
  maintain: "维护记录",
  disable: "停用",
  retire: "退役",
  return: "退货退款",
};
const states: Record<Asset["state"], string> = {
  received: "已入库",
  installed: "已安装待验收",
  accepted: "已验收",
  maintenance: "维护中",
  disabled: "已停用",
  retired: "已退役",
  returned: "已退货",
};
const postponed = {
  safety: "待安全核实",
  fish: "鱼区方案待定",
  later: "后续阶段",
};
const errors: Record<string, string> = {
  EQUIPMENT_STALE: "计划已更新，请关闭窗口并刷新台账，再核对库存。",
  EQUIPMENT_DEFERRED: "本项已暂缓。请先恢复计划并明确所需数量。",
  EQUIPMENT_COUNT: "请核对已盘数量、在途余量及已编号实物，避免重复登记。",
  EQUIPMENT_ORDER: "请核对采购缺口和在途余量。请勿重复登记已到货的物品。",
  EQUIPMENT_DATE: "请核对采购、到货、保修或下次维护日期。",
  EQUIPMENT_DUPLICATE: "凭据、序列号或绑定对象已登记，请核对记录。",
  EQUIPMENT_STATE: "当前资产状态不支持此操作，请刷新后核对。",
  EQUIPMENT_BINDING: "请检查缸位、网关和设备的归属及现有绑定。",
  EQUIPMENT_AMOUNT: "请核对本次金额，退货款不得高于已付金额。",
  EQUIPMENT_UNKNOWN: "请先完成实物盘点。确认没有实物时填写 0。",
  AQUATIC_STOP_REQUIRED: "须先撤销关联的养护授权并确认现场停用，再修改设备。",
  IDEMPOTENCY_CONFLICT: "该次提交已被处理，请刷新核对台账。",
};
const today = () => new Date().toISOString().slice(0, 10);
function money(text: string) {
  const [v, d = ""] = text.split(".");
  return Number(v) * 100 + Number(d.padEnd(2, "0"));
}
const filters = {
  全部: (_p: Plan) => true,
  待盘点: (p: Plan) => p.on_hand === null && !p.deferred,
  待采购: (p: Plan) => !p.deferred && (p.gap ?? 0) > 0,
  在途: (p: Plan) => p.in_transit > 0,
  暂缓: (p: Plan) => !!p.deferred,
  待维护: (p: Plan) => p.maintenance_due > 0,
};
type Filter = keyof typeof filters;
function values(form: HTMLFormElement, edit: Edit) {
  const f = new FormData(form),
    v = (key: string) => String(f.get(key) ?? "").trim(),
    optional = (key: string) => v(key) || undefined;
  const { kind, asset, order } = edit;
  const asset_id = asset?.id;
  const item = (index: string) => ({
    model: v("model" + index) || v("model"),
    serial: optional("serial" + index),
    warranty_until: optional("warranty" + index) ?? optional("warranty"),
  });
  switch (kind) {
    case "inventory":
      return {
        asset_id,
        inventory: {
          condition: v("condition"),
          treatment: v("treatment"),
          in_stock: v("in_stock") !== "pending",
          start_day: v("start_day") || null,
        },
      };
    case "plan":
      return {
        planned: v("deferred") ? 0 : Number(v("planned")),
        on_hand: v("on_hand") ? Number(v("on_hand")) : null,
        zone: v("zone"),
        notes: v("notes"),
        deferred: v("deferred") || null,
      };
    case "order":
      return {
        quantity: Number(v("quantity")),
        ordered_day: v("ordered_day"),
        reference: v("reference"),
        estimated_minor: v("price") ? money(v("price")) : null,
      };
    case "receive":
      return {
        order_id: order!.id,
        received_day: v("received_day"),
        paid_minor: money(v("price")),
        items: Array.from({ length: Number(v("quantity")) }, (_, i) =>
          item("-" + i),
        ),
      };
    case "register":
      return {
        ...item(""),
        purchased_day: optional("purchased_day"),
        paid_minor: v("price") ? money(v("price")) : undefined,
      };
    case "cancel":
      return { order_id: order!.id };
    case "install":
      return {
        asset_id,
        tank_id: optional("tank"),
        gateway_id: optional("gateway"),
        device_id: optional("device"),
        location: v("location"),
      };
    case "calibrate":
      return { asset_id, due_day: v("due_day"), reference: v("reference") };
    case "maintain":
      return {
        asset_id,
        due_day: optional("due_day"),
        fault: v("fault") === "yes",
      };
    case "return":
      return { asset_id, refund_minor: money(v("price")) };
    case "disable":
    case "retire":
      return { asset_id };
  }
}
function Price({
  label,
  optional = false,
}: {
  label: string;
  optional?: boolean;
}) {
  return (
    <label>
      {label}（元{optional ? "，选填" : ""}）
      <input
        name="price"
        inputMode="decimal"
        pattern="[0-9]+([.][0-9]{1,2})?"
        required={!optional}
        maxLength={12}
      />
    </label>
  );
}
function Planning({ plan: p }: { plan: Plan }) {
  const [status, set] = useState<string>(p.deferred ?? "");
  const [stock, count] = useState(String(p.on_hand ?? ""));
  const [want, change] = useState(
    String(p.deferred ? p.original_qty : p.planned),
  );
  return (
    <>
      <div className="eq-duo">
        <label>
          所属区域
          <input
            name="zone"
            defaultValue={p.zone}
            maxLength={180}
            required
            list="equipment-zone"
          />
          <datalist id="equipment-zone">
            {["共用", "双区", "龟缸", "鱼缸"].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </datalist>
        </label>
        <label>
          采购状态
          <select
            name="deferred"
            value={status}
            onChange={(e) => set(e.target.value)}
          >
            <option value="">列入计划</option>
            {Object.entries(postponed).map(([k, v]) => (
              <option key={k} value={k}>
                暂缓 · {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          计划数量（{p.unit}）
          <input
            name="planned"
            type="number"
            value={status ? "0" : want}
            onChange={(e) => change(e.target.value)}
            min={!status && p.deferred ? 1 : 0}
            max={100000}
            readOnly={!!status}
            inputMode="numeric"
            required
          />
        </label>
        <label>
          在手数量（{p.unit}）
          <input
            name="on_hand"
            placeholder="待盘点"
            type="number"
            value={stock}
            onChange={(e) => count(e.target.value)}
            min={p.registered}
            max={100000}
            inputMode="numeric"
            required={p.registered > 0 || p.in_transit > 0}
          />
        </label>
      </div>
      <small>
        未盘点请留空，确认为零时填 0。在手数含已编号 {p.registered} {p.unit}
        ，不含在途 {p.in_transit} {p.unit}。
      </small>
      <p className="note">
        {status
          ? "暂缓期间不计入待购。"
          : stock === ""
            ? "完成盘点后计算待购数量。"
            : "预计仍需采购 " +
              Math.max(0, Number(want) - Number(stock) - p.in_transit) +
              " " +
              p.unit}
      </p>
      <label>
        需求与核对事项
        <textarea name="notes" maxLength={1200} defaultValue={p.notes} />
      </label>
    </>
  );
}
function Arrival({ order }: { order: Order }) {
  const [raw, change] = useState(String(order.in_transit));
  const n = Number(raw);
  return (
    <>
      <div className="eq-duo">
        <label>
          本次到货数量
          <input
            required
            type="number"
            name="quantity"
            min={1}
            max={order.in_transit}
            value={raw}
            onChange={(e) => change(e.target.value)}
            inputMode="numeric"
          />
        </label>
        <label>
          到货日期
          <input
            required
            type="date"
            name="received_day"
            min={order.ordered_day}
            max={today()}
            defaultValue={today()}
          />
        </label>
      </div>
      <Price label="本次实付总额" />
      <small>仅录本次到货金额。每件将分配独立资产号，金额按分分配一次。</small>
      <label>
        本批型号或规格
        <input name="model" required maxLength={180} />
      </label>
      <label>
        本批保修到期日（选填）
        <input name="warranty" type="date" />
      </label>
      <details>
        <summary>逐件填写序列号或不同规格（选填）</summary>
        <div className="stack">
          {Number.isInteger(n) &&
            n > 0 &&
            n <= order.in_transit &&
            Array.from({ length: n }, (_, i) => (
              <fieldset key={i} className="stack tight">
                <legend>第 {i + 1} 件</legend>
                <label>
                  序列号
                  <input name={"serial-" + i} maxLength={180} />
                </label>
                <label>
                  单件型号
                  <input
                    name={"model-" + i}
                    placeholder="同本批型号"
                    maxLength={180}
                  />
                </label>
                <label>
                  单件保修到期日
                  <input name={"warranty-" + i} type="date" />
                </label>
              </fieldset>
            ))}
        </div>
      </details>
    </>
  );
}
function Install({
  data,
  asset: a,
  target,
}: {
  data: Data;
  asset: Asset;
  target?: EquipmentFocus;
}) {
  const link = target && fieldLink(data, target);
  const occupied =
    link?.device &&
    data.assets.some(
      (other) =>
        other.id !== a.id &&
        other.device_id === link.device?.id &&
        !inactive(other),
    );
  const previous = assetLink(data, a);
  const previousDifferent =
    !inactive(a) &&
    !!(
      (a.device_id && a.device_id !== link?.device?.id) ||
      (a.gateway_id && link?.gateway && a.gateway_id !== link.gateway.id) ||
      (a.tank_id && previous.tank?.habitat_id !== link?.habitatId)
    );
  const prefill =
    link && !link.conflict && !previousDifferent && !occupied
      ? link
      : undefined;
  const [tank, choose] = useState(
      prefill && previous.tank?.habitat_id !== prefill.habitatId
        ? ""
        : (a.tank_id ?? ""),
    ),
    [gateway, connect] = useState(
      prefill?.gateway?.id ??
        (prefill && inactive(a) ? "" : (a.gateway_id ?? "")),
    ),
    [device, bind] = useState(
      prefill?.device?.id ??
        (prefill && inactive(a) ? "" : (a.device_id ?? "")),
    );
  const room =
    data.tanks.find((t) => t.id === tank)?.habitat_id ?? prefill?.habitatId;
  const gateways = data.gateways.filter(
    (g) => (!tank && !prefill?.habitatId) || g.habitat_id === room,
  );
  const devices = data.devices.filter(
    (d) =>
      (!gateway || d.gateway_id === gateway) &&
      ((!tank && !prefill?.habitatId) || d.habitat_id === room),
  );
  return (
    <>
      {target && (
        <div className="eq-proof">
          <strong>
            现场目标 ·{" "}
            {target.label ||
              target.deviceId ||
              target.gatewayId ||
              target.habitatId}
          </strong>
          <p>
            {!prefill
              ? "现有绑定或现场资料有变化，已保留原值。请先核对设备归属。"
              : prefill.gateway
                ? "已带入现场目标。请核对实物编号、安装位置及下方关联，确认后才会保存。"
                : "仅列出该小屋的关联对象。请选择实际安装的缸位或网关。"}
          </p>
          {previousDifferent && (
            <small>该实物已有其他现场关联，修改将替换原绑定。</small>
          )}
        </div>
      )}
      <label>
        安装位置
        <input
          name="location"
          maxLength={180}
          defaultValue={a.location ?? ""}
          required
        />
      </label>
      <label>
        关联缸位（选填）
        <select
          name="tank"
          value={tank}
          onChange={(e) => {
            choose(e.target.value);
            connect("");
            bind("");
          }}
        >
          <option value="">未绑定缸位</option>
          {data.tanks
            .filter(
              (t) => !prefill?.habitatId || t.habitat_id === prefill.habitatId,
            )
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} · {t.mode === "real" ? "真实经营" : "模拟数据"}
              </option>
            ))}
        </select>
      </label>
      <label>
        网关（选填）
        <select
          name="gateway"
          value={gateway}
          onChange={(e) => {
            connect(e.target.value);
            bind("");
          }}
        >
          <option value="">未绑定网关</option>
          {gateways.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name} · {g.id}
            </option>
          ))}
        </select>
      </label>
      <label>
        联网设备（选填）
        <select
          name="device"
          value={device}
          onChange={(e) => {
            const d = devices.find((d) => d.id === e.target.value);
            if (d) connect(d.gateway_id);
            bind(e.target.value);
          }}
        >
          <option value="">未绑定设备</option>
          {devices.map((d) => (
            <option
              key={d.id}
              value={d.id}
              disabled={data.assets.some(
                (other) =>
                  other.id !== a.id &&
                  other.device_id === d.id &&
                  !["retired", "returned", "disabled"].includes(other.state),
              )}
            >
              {d.name} · {d.id}
            </option>
          ))}
        </select>
      </label>
      <small>
        非联网物品可只记录安装位置。更换缸位或网关后需重新核对关联。安装记录不会启用自动控制。
      </small>
    </>
  );
}
function Fields({ edit, data }: { edit: Edit; data: Data }) {
  const { kind, plan: p, order, asset } = edit;
  switch (kind) {
    case "inventory":
      return <InventoryFields asset={asset!} />;
    case "plan":
      return <Planning plan={p} />;
    case "order":
      return (
        <>
          <div className="eq-duo">
            <label>
              下单数量
              <input
                name="quantity"
                required
                type="number"
                min={1}
                max={Math.min(500, p.gap ?? 0)}
                inputMode="numeric"
              />
            </label>
            <label>
              下单日期
              <input
                type="date"
                name="ordered_day"
                required
                max={today()}
                defaultValue={today()}
              />
            </label>
          </div>
          <label>
            采购单号
            <input name="reference" required maxLength={180} />
          </label>
          <Price label="预估总额" optional />
          <small>
            当前缺口 {p.gap} {p.unit}
            。登记已下达的采购单，不产生支付或实物库存。
          </small>
        </>
      );
    case "receive":
      return <Arrival order={order!} />;
    case "register":
      return (
        <>
          <small>
            仅为已盘点的 {p.on_hand} {p.unit} 实物补编号，在手数不增加。尚有{" "}
            {(p.on_hand ?? 0) - p.registered} {p.unit} 未编号。
          </small>
          <label>
            型号或规格
            <input name="model" required maxLength={180} />
          </label>
          <label>
            序列号（选填）
            <input name="serial" maxLength={180} />
          </label>
          <label>
            购入日期（选填）
            <input name="purchased_day" type="date" max={today()} />
          </label>
          <label>
            保修到期日（选填）
            <input name="warranty" type="date" />
          </label>
          <Price label="单件实付" optional />
        </>
      );
    case "cancel":
      return (
        <p>
          本次取消 {order!.in_transit} {p.unit} 在途余量，保留已到货资产。
        </p>
      );
    case "install":
      return <Install data={data} asset={asset!} target={edit.target} />;
    case "calibrate":
      return (
        <>
          <label>
            校准与验收凭据
            <input name="reference" required maxLength={180} />
          </label>
          <label>
            校准有效期至
            <input
              name="due_day"
              type="date"
              min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)}
              required
            />
          </label>
          <small>仅在完成现场验证后登记。控制计划仍须独立授权。</small>
        </>
      );
    case "maintain":
      return (
        <>
          <label>
            维护结果
            <select name="fault" defaultValue="" required>
              <option value="" disabled>
                请选择实际结果
              </option>
              <option value="yes">发现故障，停用检修</option>
              <option value="no">已完成维护</option>
            </select>
          </label>
          <label>
            下次维护日期（选填）
            <input name="due_day" type="date" min={today()} />
          </label>
        </>
      );
    case "return":
      return (
        <>
          <p>
            已记实付 {yuan(asset!.paid_minor, "未知")}，按实际到账金额登记。
          </p>
          <Price label="本次退款" />
        </>
      );
    case "disable":
      return <p>保留资产和采购记录，停止使用该件设备。</p>;
    case "retire":
      return <p>退役后退出在手库存，资产号和历史凭据保留。此操作不可撤回。</p>;
  }
}

function ChangeForm({
  edit,
  data,
  desk,
  close,
  saved,
}: {
  edit: Edit;
  data: Data;
  desk: FarmProps;
  close: () => void;
  saved: (ids: string[]) => void;
}) {
  const { kind, plan: p, order, asset } = edit;
  const [busy, wait] = useState(false),
    [failure, fail] = useState("");
  const retry = useRef({ token: "", request: "" });
  const critical = ["retire", "disable", "cancel", "return"].includes(kind);
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget,
      reason = String(new FormData(form).get("reason") ?? "").trim();
    if (kind === "install" && edit.target) {
      const fields = new FormData(form);
      const selected = fieldLink(
        data,
        {
          deviceId: String(fields.get("device") || "") || undefined,
          gatewayId: String(fields.get("gateway") || "") || undefined,
        },
        String(fields.get("tank") || "") || undefined,
      );
      const requested = edit.target;
      if (
        selected.conflict ||
        (requested.deviceId && requested.deviceId !== selected.device?.id) ||
        (requested.gatewayId && requested.gatewayId !== selected.gateway?.id) ||
        (requested.habitatId && requested.habitatId !== selected.habitatId)
      ) {
        fail("实际关联与待绑定现场不一致。请核对选择，或清除范围后单独登记。");
        return;
      }
    }
    const body = {
      plan_id: p.id,
      revision: p.revision,
      kind,
      reason,
      ...values(form, edit),
    };
    const request = JSON.stringify(body);
    if (request !== retry.current.request)
      retry.current = { token: crypto.randomUUID(), request };
    fail("");
    wait(true);
    try {
      const res = await desk.api("equipmentChange", {
        ...body,
        request_id: retry.current.token,
      });
      saved(res.asset_ids);
    } catch (err) {
      const code = (err as Error).message;
      fail(
        errors[code] ??
          (/\p{Script=Han}/u.test(code)
            ? code
            : "提交未确认。请保持内容不变重试，或刷新台账核对。"),
      );
    } finally {
      wait(false);
    }
  }
  return (
    <Modal title={labels[kind]} busy={busy} close={close}>
      <form className="stack eq-entry" autoComplete="off" onSubmit={submit}>
        <div className="eq-proof">
          <strong>{p.name}</strong>
          <br />
          <small>
            {p.id} · {p.zone}
            {order && " · " + order.reference}
            {asset && " · " + asset.id + " · " + asset.model}
          </small>
        </div>
        <Fields edit={edit} data={data} />
        <label>
          操作依据或说明
          <input
            name="reason"
            required
            maxLength={180}
            placeholder="请勿填写密码、密钥或个人联系方式"
          />
        </label>
        {(critical || kind === "calibrate" || kind === "install") && (
          <label className="tick">
            <input type="checkbox" required />
            已核对实物和{labels[kind]}记录
          </label>
        )}
        {failure && (
          <p className="note bad" role="alert">
            {failure}
          </p>
        )}
        <button
          type="submit"
          className={critical ? "danger" : "major"}
          disabled={busy}
        >
          {busy ? "正在登记…" : "确认" + labels[kind]}
        </button>
      </form>
    </Modal>
  );
}
function actions(a: Asset): Kind[] {
  if (["retired", "returned"].includes(a.state)) return [];
  const options: Kind[] = ["install"];
  if (["installed", "maintenance", "accepted"].includes(a.state))
    options.push("calibrate", "maintain");
  if (a.state !== "disabled") options.push("disable");
  if (a.paid_minor !== null) options.push("return");
  return [...options, "retire"];
}
function AssetCard({
  a,
  data,
  start,
  onLocate,
}: {
  onLocate?: Props["onLocate"];
  a: Asset;
  data: Data;
  start?: Start;
}) {
  const { room, habitatId, conflict, gateway, device, tank } = assetLink(
    data,
    a,
  );
  const terminal = ["retired", "returned"].includes(a.state);
  const readings: Record<string, string> = {
    temperature_c: "温度 ℃",
    humidity_percent: "湿度 %",
    leak: "漏水",
    low_water: "低水位",
    interlock: "联锁",
    grams: "重量 g",
    battery_percent: "电量 %",
    water_level: "水位",
    flow: "流量",
    temperature: "温度",
    humidity: "湿度",
    online: "在线",
    stock_g: "余量 g",
    voltage: "电压",
    water_a_c: "水温 A ℃",
    water_b_c: "水温 B ℃",
    uv: "紫外线",
    basking_c: "晒点 ℃",
  };
  return (
    <div role="group" aria-label={a.id} className="eq-part stack tight">
      <div className="flow between">
        <h4>
          {a.id} · {a.model}
        </h4>
        <span
          className="eq-status"
          data-tone={terminal ? "quiet" : a.maintenance_due_now ? "warn" : ""}
        >
          {a.inventory?.in_stock === false ? "待入库" : states[a.state]}
          {a.maintenance_due_now && " · 待维护"}
        </span>
      </div>
      <small>
        {a.serial ? "序列号 " + a.serial + " · " : ""}
        {a.order_id
          ? "采购单 " + data.orders.find((o) => o.id === a.order_id)?.reference
          : "原有实物"}
        {a.purchased_day && " · 购入 " + a.purchased_day}
        {a.received_day && " · 到货 " + a.received_day}
        {" · 实付 " + yuan(a.paid_minor, "未记录")}
        {a.state === "returned" && " · 退款 " + yuan(a.refund_minor)}
        {a.warranty_until && " · 保修至 " + a.warranty_until}
      </small>
      <div className="eq-relation">
        <div className="stack tight">
          <strong>
            {inactive(a) ? "原安装位置" : "安装位置"} · {a.location || "未记录"}
          </strong>
          {!!(a.tank_id || a.gateway_id || a.device_id) && (
            <small>
              {[
                a.tank_id && "缸位 " + (tank?.name ?? a.tank_id),
                a.gateway_id &&
                  "网关 " +
                    (gateway?.name ? gateway.name + " · " : "") +
                    a.gateway_id,
                a.device_id &&
                  "设备 " +
                    (device?.name ? device.name + " · " : "") +
                    a.device_id,
              ]
                .filter(Boolean)
                .join(" / ")}
            </small>
          )}
          <small>
            {inactive(a)
              ? "仅保留历史安装记录"
              : conflict
                ? "关联资料已变化，请核对绑定后再定位。"
                : habitatId
                  ? [
                      room?.site,
                      room?.zone,
                      "小屋 " + (room?.name || habitatId),
                      room?.pet && "住户 " + room.pet,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : "未关联小屋，不能从安装位置推断现场。"}
          </small>
        </div>
        {!inactive(a) && habitatId && onLocate && (
          <button onClick={() => onLocate(habitatId, device?.id)}>
            查看现场
          </button>
        )}
      </div>
      {(a.calibration_due || a.reference || a.maintenance_due) && (
        <small>
          {[
            a.reference && "凭据 " + a.reference,
            a.calibration_due && "校准有效期至 " + a.calibration_due,
            a.maintenance_due && "下次维护 " + a.maintenance_due,
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
      )}
      {a.online !== null && (
        <details>
          <summary>
            {a.online ? "在线" : "离线或未报到"} · 最近读数{" "}
            {stamp(a.last_seen_ms)}
          </summary>
          <div>
            {Object.entries(a.readings ?? {})
              .filter(([k]) => k in readings)
              .map(([k, v]) => (
                <p key={k}>
                  {readings[k]} ·{" "}
                  {typeof v === "boolean" ? (v ? "是" : "否") : v}
                </p>
              ))}
          </div>
        </details>
      )}
      {start && !terminal && (
        <div className="flow eq-buttons">
          {(a.inventory?.in_stock === false
            ? ["inventory" as const]
            : actions(a)
          ).map((k) => (
            <button
              key={k}
              className={
                ["return", "retire", "disable"].includes(k) ? "eq-risk" : ""
              }
              onClick={() => start(k, undefined, a)}
            >
              {labels[k]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
function Detail({
  p,
  data,
  assets,
  start,
  scoped,
  onLocate,
}: {
  scoped: boolean;
  onLocate?: Props["onLocate"];
  p: Plan;
  data: Data;
  assets: Asset[];
  start?: Start;
}) {
  const orders = data.orders.filter((o) => o.plan_id === p.id);
  const ids = new Set(assets.map((a) => a.id));
  const history = data.history.filter(
    (h) =>
      h.plan_id === p.id && (!scoped || h.asset_ids.some((id) => ids.has(id))),
  );
  const cards = assets.map((a) => (
    <AssetCard key={a.id} a={a} data={data} start={start} onLocate={onLocate} />
  ));
  return (
    <div className="eq-detail stack">
      {scoped && cards}
      {!scoped && (
        <>
          <div className="stack tight">
            <small>{p.notes || "尚无核对说明"}</small>
            <small>
              初始需求 {p.original_qty} {p.unit} · 在手已编号 {p.registered} ·
              已知净实付 {yuan(p.paid_minor)}
              {p.maintenance_due > 0 && " · 待维护 " + p.maintenance_due}
            </small>
          </div>
          {start && (
            <div className="flow eq-buttons">
              <button className="major" onClick={() => start("plan")}>
                盘点与计划
              </button>
              {filters.待采购(p) && (
                <button onClick={() => start("order")}>登记下单</button>
              )}
              {(p.on_hand ?? 0) > p.registered && (
                <button onClick={() => start("register")}>已有实物编号</button>
              )}
              {filters.待盘点(p) && (
                <small>请先核实在手数，再确定采购缺口。</small>
              )}
            </div>
          )}
          {orders.map((o) => (
            <div
              className="eq-part stack tight"
              key={o.id}
              role="group"
              aria-label={"采购单 " + o.reference}
            >
              <div className="flow between">
                <h4>采购单 {o.reference}</h4>
                <small>{o.ordered_day}</small>
              </div>
              <small>
                下单 {o.quantity} · 到货 {o.received} · 在途 {o.in_transit} ·
                取消 {o.cancelled}
              </small>
              <small>
                预估 {yuan(o.estimated_minor, "未记录")} · 到货实付{" "}
                {yuan(o.paid_minor)}
              </small>
              {start && o.in_transit > 0 && (
                <div className="flow eq-buttons">
                  <button className="major" onClick={() => start("receive", o)}>
                    登记到货
                  </button>
                  <button
                    className="eq-risk"
                    onClick={() => start("cancel", o)}
                  >
                    取消在途余量
                  </button>
                </div>
              )}
            </div>
          ))}
          {cards}
        </>
      )}
      <details className="eq-part" open={scoped || undefined}>
        <summary>操作记录 · {history.length} 条</summary>
        <div className="stack">
          {!history.length && <small>尚未变更初始记录。</small>}
          {history.map((h) => (
            <div className="eq-proof" key={h.id}>
              <b>
                {labels[h.data.kind]} · {h.actor}
              </b>
              <small>
                {" "}
                · {stamp(h.at_ms)} · 版本 {h.revision}
              </small>
              <p>{h.reason}</p>
              {h.data.kind === "plan" && (
                <small>
                  {h.data.zone} · 计划 {h.data.planned} · 在手{" "}
                  {h.data.on_hand ?? "待盘点"}
                  {h.data.deferred && " · 暂缓 " + postponed[h.data.deferred]}
                </small>
              )}
              {h.data.kind === "install" && (
                <small>
                  {[h.data.location, h.data.gateway_id, h.data.device_id]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
              )}
              {h.data.kind === "calibrate" && (
                <small>
                  {h.data.reference} · 有效期至 {h.data.due_day}
                </small>
              )}
              {h.data.kind === "maintain" && (
                <small>
                  {h.data.fault ? "故障检修" : "已维护待验收"}
                  {h.data.due_day && " · 下次维护 " + h.data.due_day}
                </small>
              )}
              {h.asset_ids.length > 0 && (
                <p>
                  <small>
                    {h.asset_ids
                      .filter((id) => !scoped || ids.has(id))
                      .join("、")}
                  </small>
                </p>
              )}
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
function Status({ p, due }: { p: Plan; due: number }) {
  if (p.deferred)
    return (
      <span className="eq-status" data-tone="quiet">
        暂缓 · {postponed[p.deferred]}
      </span>
    );
  if (due > 0)
    return (
      <span className="eq-status" data-tone="warn">
        待维护 {due} 件
      </span>
    );
  if (p.on_hand === null)
    return (
      <span className="eq-status" data-tone="warn">
        待盘点
      </span>
    );
  if (p.gap)
    return (
      <span className="eq-status" data-tone="warn">
        待采购 {p.gap} {p.unit}
      </span>
    );
  return (
    <span className="eq-status">{p.in_transit ? "待入库" : "数量已足"}</span>
  );
}
export function EquipmentDesk(desk: Props) {
  return <Ledger key={JSON.stringify([desk.role, desk.focus])} {...desk} />;
}
function Ledger(desk: Props) {
  const [view, setView] = useState<"scope" | "choose" | "all">("scope");
  const focus = view === "all" ? undefined : desk.focus;
  const scoped = !!(
    view === "scope" &&
    focus &&
    (focus.deviceId || focus.gatewayId || focus.habitatId || focus.assetId)
  );
  const choosing = view === "choose";
  const initial = desk.focus?.maintenance
    ? "待维护"
    : (desk.focus?.filter ?? "全部");
  const source = useRead(desk, "equipmentDesk", desk.kits ? {view:"kit-management"} : {}),
    data = source.data as Data | undefined;
  const [query, search] = useState(""),
    [zone, setZone] = useState(""),
    [place, setPlace] = useState(""),
    [state, setState] = useState(""),
    [filter, setFilter] = useState<Filter>(initial);
  const [selectedKit, selectKit] = useState(""),
    [selected, set] = useState<string>(),
    [edit, change] = useState<Edit>(),
    [notice, notify] = useState("");
  function reset(next: Filter = "全部") {
    search("");
    setZone("");
    setPlace("");
    setState("");
    setFilter(next);
    set(undefined);
  }
  function leave() {
    reset();
    setView("all");
    desk.onExitFocus?.();
  }
  const target = data && focus ? fieldLink(data, focus) : undefined;
  const linked =
    scoped && data && focus
      ? data.assets.filter((a) => inScope(data, a, focus))
      : [];
  const unnumbered =
    data?.plans.filter((p) => !p.deferred && (p.on_hand ?? 0) > p.registered) ??
    [];
  const available = scoped ? linked : data?.assets;
  const title =
    focus?.label ||
    focus?.assetId ||
    focus?.deviceId ||
    focus?.gatewayId ||
    target?.room?.name ||
    focus?.habitatId ||
    initial;
  const needle = query.trim().toLowerCase();
  const matches = (values: (string | null | undefined)[]) =>
    values.some((v) => v?.toLowerCase().includes(needle));
  const locations = Array.from(
    new Set(available?.flatMap((a) => (a.location ? [a.location] : []))),
  ).sort((a, b) => a.localeCompare(b, "zh-CN"));
  // A due flag from a sibling asset must never satisfy this asset's filters.
  const base = desk.kits ? [] :
    data?.plans.flatMap((p) => {
      if (zone && p.zone !== zone) return [];
      const planMatch = !needle || matches([p.id, p.name, p.notes]);
      const orderIds = new Set(
        data.orders
          .filter((o) => o.plan_id === p.id && matches([o.reference]))
          .map((o) => o.id),
      );
      const assets = (available ?? []).filter(
        (a) =>
          a.plan_id === p.id &&
          (!place ||
            (place === "none"
              ? a.location === null
              : "at:" + a.location === place)) &&
          (!state || a.state === state) &&
          (planMatch ||
            (!!a.order_id && orderIds.has(a.order_id)) ||
            matches([
              a.id,
              a.serial,
              a.model,
              a.location,
              a.device_id,
              a.gateway_id,
              assetLink(data, a).room?.name,
              assetLink(data, a).room?.pet,
            ])),
      );
      if (
        !assets.length &&
        (scoped || place || state || (!planMatch && !orderIds.size))
      )
        return [];
      return [{ p, assets, due: assets.filter((a) => a.maintenance_due_now) }];
    }) ?? [];
  const select = (key: Filter) =>
    base.filter(({ p, due }) =>
      key === "待维护" ? due.length > 0 : filters[key](p),
    );
  const rows = select(filter);
  const { kits, showKits } = desk;
  const [simple, setSimple] = useState(!desk.focus);
  return (
    <div className="support equipment stack">
      {notice && (
        <p className="note" role="status">
          {notice}
        </p>
      )}
      <Result source={source}>
        {data && (
          <>
            {!focus && (
              <div className="flow">
                {desk.role === "admin" && (
                  <button
                    type="button"
                    className="major"
                    onClick={() => showKits(!kits)}
                  >
                    {kits ? "返回实物台账" : "饲养单元与硬件套装"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    showKits(false);
                    setSimple(!simple);
                  }}
                >
                  {simple ? "盘点、入库与设备维护" : "返回硬件台账"}
                </button>
              </div>
            )}
            {kits && !focus && desk.role === "admin" ? (
              <KitDesk
                desk={desk}
                stock={data}
                selected={selectedKit}
                select={selectKit}
                reload={source.again}
                inspect={(asset) =>
                  change({
                    kind: "inventory",
                    asset,
                    plan: data.plans.find((p) => p.id === asset.plan_id)!,
                  })
                }
              />
            ) : simple && !focus ? (
              <Inventory
                data={data}
                edit={
                  desk.role === "admin"
                    ? (asset) =>
                        change({
                          kind: "inventory",
                          asset,
                          plan: data.plans.find((x) => x.id === asset.plan_id)!,
                        })
                    : undefined
                }
              />
            ) : (
              <>
                {focus && (
                  <section className="eq-context" aria-label="台账范围">
                    <div className="stack tight">
                      <small>
                        {choosing
                          ? "待绑定现场"
                          : scoped
                            ? "现场关联"
                            : "工作概览"}
                      </small>
                      <h3>{title}</h3>
                      {choosing ? (
                        <p>
                          已展开全部计划。选择实物后使用“安装与绑定”。尚无编号时，先核对在手数，再点“已有实物编号”。保存编号不会自动绑定。
                        </p>
                      ) : (
                        scoped &&
                        (linked.length ? (
                          <p>
                            已关联 {linked.length} 件实物
                            {filter === "待维护" &&
                              " · 其中待维护 " +
                                linked.filter((a) => a.maintenance_due_now)
                                  .length +
                                " 件"}
                            。操作记录仅列相关实物。
                          </p>
                        ) : (
                          <p role="status">
                            {target?.conflict
                              ? "现场关联已变化，暂时无法定位。"
                              : focus.assetId
                                ? "未找到符合现场条件的实物编号。"
                                : "暂未绑定实物。"}
                            不能根据名称、区域或安装位置推断关联。
                          </p>
                        ))
                      )}
                    </div>
                    <div className="flow eq-buttons">
                      {scoped &&
                        !linked.length &&
                        !target?.conflict &&
                        !focus.assetId &&
                        desk.role === "admin" && (
                          <button
                            className="major"
                            onClick={() => {
                              reset();
                              setView("choose");
                            }}
                          >
                            选择已有实物
                          </button>
                        )}
                      {choosing && (
                        <button
                          onClick={() => {
                            reset(initial);
                            setView("scope");
                          }}
                        >
                          返回关联结果
                        </button>
                      )}
                      {target?.habitatId && desk.onLocate && (
                        <button
                          onClick={() =>
                            desk.onLocate?.(
                              target.habitatId!,
                              target.device?.id,
                            )
                          }
                        >
                          回到现场
                        </button>
                      )}
                      <button onClick={leave}>清除范围</button>
                    </div>
                  </section>
                )}
                {scoped &&
                  !linked.length &&
                  !target?.conflict &&
                  !focus?.assetId &&
                  desk.role === "admin" && (
                    <section className="eq-setup" aria-label="实物登记与绑定">
                      <h3>给现场设备关联实物</h3>
                      <ol>
                        <li>
                          <b>核对库存</b>
                          <small>从计划中找到手上的设备，核对在手数。</small>
                        </li>
                        <li>
                          <b>登记资产号</b>
                          <small>已盘点的实物可直接补编号，不增加库存。</small>
                        </li>
                        <li>
                          <b>安装与绑定</b>
                          <small>核对现场位置和设备，再单独做校准验收。</small>
                        </li>
                      </ol>
                      <div className="eq-setup-title">
                        <b>已盘点、待编号的计划</b>
                        <small>列出全部未暂缓项，请按实物核对。</small>
                      </div>
                      {unnumbered.map((p) => (
                        <div className="eq-setup-row" key={p.id}>
                          <small>{p.id}</small>
                          <strong>{p.name}</strong>
                          <span>{p.zone}</span>
                          <span>
                            待编号 {(p.on_hand ?? 0) - p.registered} {p.unit}
                          </span>
                          <button
                            onClick={() => {
                              reset();
                              setView("choose");
                              set(p.id);
                              search(p.id);
                              change({ kind: "register", plan: p });
                            }}
                          >
                            登记编号
                          </button>
                        </div>
                      ))}
                      {!unnumbered.length && (
                        <p>
                          没有待编号的在手实物。可选择已有实物，或先核对库存。
                        </p>
                      )}
                    </section>
                  )}
                {!scoped && (
                  <div className="eq-bar">
                    <div className="stack tight">
                      <small>已知净实付 · 人民币</small>
                      <h2>{yuan(data.summary.paid_minor)}</h2>
                      <small>已扣退款，未计预估与缺失金额</small>
                    </div>
                    <dl>
                      {[
                        ["待购数量", data.summary.gap],
                        ["待入库数量", data.summary.in_transit],
                        ["在手已编号", data.summary.registered],
                        ["待维护", data.summary.maintenance_due],
                      ].map(([label, value]) => (
                        <div key={label}>
                          <dt>{label}</dt>
                          <dd>{value}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
                {(!scoped || !!linked.length) && (
                  <>
                    {(!scoped || linked.length > 1) && (
                      <>
                        <div className="eq-search">
                          <label>
                            查找物品或资产
                            <input
                              type="search"
                              placeholder="名称、资产号、序列号或采购单号"
                              value={query}
                              onChange={(e) => search(e.target.value)}
                            />
                          </label>
                          <label>
                            所属区域
                            <select
                              value={zone}
                              onChange={(e) => setZone(e.target.value)}
                            >
                              <option value="">全部区域</option>
                              {[...new Set(data.plans.map((p) => p.zone))].map(
                                (v) => (
                                  <option key={v}>{v}</option>
                                ),
                              )}
                            </select>
                          </label>
                          <label>
                            安装位置
                            <select
                              value={place}
                              onChange={(e) => setPlace(e.target.value)}
                            >
                              <option value="">全部位置</option>
                              <option value="none">未记录位置</option>
                              {place.startsWith("at:") &&
                                !locations.includes(place.slice(3)) && (
                                  <option value={place}>
                                    {place.slice(3)}（已变更）
                                  </option>
                                )}
                              {locations.map((v) => (
                                <option key={v} value={"at:" + v}>
                                  {v}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            资产状态
                            <select
                              value={state}
                              onChange={(e) => setState(e.target.value)}
                            >
                              <option value="">全部状态</option>
                              {Object.entries(states).map(([k, v]) => (
                                <option key={k} value={k}>
                                  {v}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div
                          className="eq-tabs"
                          role="group"
                          aria-label="台账筛选"
                        >
                          {(Object.keys(filters) as Filter[]).map((k) => (
                            <button
                              key={k}
                              aria-label={k}
                              aria-pressed={filter === k}
                              onClick={() => setFilter(k)}
                            >
                              {k}
                              <b>{select(k).length}</b>
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                    {(state || place || zone || query || filter !== "全部") && (
                      <div className="flow between">
                        <small>
                          匹配{" "}
                          {rows.reduce(
                            (n, r) =>
                              n +
                              (filter === "待维护" ? r.due : r.assets).length,
                            0,
                          )}{" "}
                          件资产。
                          {scoped
                            ? ""
                            : "停用、退役和退货按最后安装位置筛选，计划数量和流水保留整项口径。"}
                        </small>
                        <button className="flat" onClick={() => reset()}>
                          清除筛选
                        </button>
                      </div>
                    )}
                    <small>
                      {scoped
                        ? "下方计划数量按整项统计，实物仅显示当前范围。"
                        : "筛选数字按计划项统计。未盘点和暂缓项不计入待购数量。"}
                      {desk.role === "finance"
                        ? "财务只读。"
                        : "请按现场实际情况登记，采购和控制均须另行执行。"}
                    </small>
                    <div className="eq-index">
                      {!rows.length && (
                        <p className="eq-empty">没有匹配的需求或资产。</p>
                      )}
                      {rows.map(({ p, assets, due }) => {
                        const open =
                          p.id ===
                          (selected ??
                            (scoped || filter === "待维护"
                              ? rows[0]?.p.id
                              : undefined));
                        return (
                          <article aria-label={p.id} key={p.id}>
                            <div className="eq-line" data-active={open}>
                              <div className="stack tight">
                                <h3>{p.name}</h3>
                                <small>
                                  {p.id} · {p.zone} · 单位 {p.unit}
                                </small>
                                <Status p={p} due={due.length} />
                              </div>
                              <dl className="eq-nums">
                                {(
                                  [
                                    ["计划", p.planned],
                                    ["在手", p.on_hand],
                                    ["待入库", p.in_transit],
                                    ["待购", p.gap],
                                  ] as const
                                ).map(([label, n]) => (
                                  <div key={label}>
                                    <dt>{label}</dt>
                                    <dd
                                      className={n == null ? "eq-unknown" : ""}
                                    >
                                      {n ?? "未知"}
                                    </dd>
                                  </div>
                                ))}
                              </dl>
                              <button
                                aria-expanded={open}
                                aria-controls={open ? "eq-" + p.id : undefined}
                                onClick={() => {
                                  set(open ? "" : p.id);
                                  notify("");
                                }}
                              >
                                {open ? "收起" : "查看"}
                              </button>
                            </div>
                            {open && (
                              <div id={"eq-" + p.id}>
                                <Detail
                                  p={p}
                                  data={data}
                                  assets={filter === "待维护" ? due : assets}
                                  scoped={scoped}
                                  onLocate={desk.onLocate}
                                  start={
                                    desk.role === "admin"
                                      ? (kind, order, asset) =>
                                          change({
                                            plan: p,
                                            kind,
                                            order,
                                            asset,
                                            target:
                                              choosing && kind === "install"
                                                ? focus
                                                : undefined,
                                          })
                                      : undefined
                                  }
                                />
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  </>
                )}
              </>
            )}
            {edit && desk.role === "admin" && (
              <ChangeForm
                edit={edit}
                desk={desk}
                data={data}
                close={() => change(undefined)}
                saved={(ids) => {
                  notify(
                    edit.plan.name +
                      " · " +
                      labels[edit.kind] +
                      "已保存" +
                      (ids.length
                        ? " · " +
                          (ids.length > 4
                            ? ids.length + " 件资产"
                            : ids.join("、"))
                        : ""),
                  );
                  if (choosing && edit.kind === "install") {
                    reset();
                    setView("scope");
                  } else if (choosing && edit.kind === "register" && ids[0]) {
                    reset();
                    search(ids[0]);
                    set(edit.plan.id);
                  }
                  change(undefined);
                  source.again();
                }}
              />
            )}
          </>
        )}
      </Result>
    </div>
  );
}
