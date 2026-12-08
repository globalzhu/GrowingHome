import React, { useState } from "react";
import { Modal, stamp } from "./SupportCommon";
import { parseUTC, useChange } from "./ResidentCommon";
import {
  actions,
  stages,
  directions,
  ruleFor,
  type Event,
  type Direction,
  type Stage,
  expenses,
  modes,
  states,
  yuan,
  type Action,
  type Animal,
  type Batch,
  type Category,
  type FarmProps,
  type Snapshot,
} from "./FarmData";

const issues = {
  FARM_TIME:
    "请核对时间。实际发生时间须在建档至离场之间，离场不能早于已有记录。死亡处置费须在死亡后登记。",
  FARM_DUPLICATE: "已有同名批次、相同标记或成年记录，请刷新核对。",
  FARM_INACTIVE: "个体已离场或关联住户已离园，不能继续登记。",
  FARM_ADULT_REQUIRED: "留种须先确认成年并完成人工评级。",
  FARM_STAGE: "请核对物种允许的阶段，成长阶段只能向前更新。",
  FARM_CORRECTION: "原记录已被更正，或类型不匹配。请刷新后重新选择。",
  FARM_SALE_STAGE: "物种规则不允许在此阶段销售。",
  FARM_NOT_FOR_SALE: "个体尚未通过待售审核，请先调整去向。",
  FARM_PREMIUM_REQUIRED: "只有当前阶段人工确认为精品的个体才能保留精品。",
  FARM_BREEDING_RELEASE: "请先从留种转为继续养，重新核对后再办理待售。",
  FARM_AI_EVIDENCE: "AI 建议须填写模型版本及原始影像或材料编号。",
  FARM_SCALE_REQUIRED: "请同时填写背甲长度、标尺长度和原始影像编号。",
  AQUATIC_STOP_REQUIRED: "须先撤销相关养护授权并确认现场停用。",
  FARM_STANDARD_VERSION: "请核对评级标准版本。",
  OFFLINE_PLAN_ACTIVE:
    "该个体仍有可执行的离线餐表。先将小屋设为维护并等待网关确认停用，再登记成交。",
  FARM_GRADE_REQUIRED: "请先按当前阶段和标准完成人工评级。",
  FARM_DEVICE_UNAVAILABLE:
    "原读数已过期或设备与小屋不匹配，请刷新后重选或改为人工观察。",
  FARM_TARGETS: "请选择同一批次的 1 至 500 只个体。",
  FARM_LOSS_COST: "仅可对已死亡个体单独登记额外处置费，请核对时间和分摊对象。",
  FARM_PET_UNAVAILABLE:
    "关联住户不可用，可能已经绑定、离园或仍有照护任务。请先核实。",
  STILL_AWAY: "关联住户仍在外出，请先核对归还情况。",
};
type Props = {
  desk: FarmProps;
  data: Snapshot;
  batch?: Batch;
  animal?: Animal;
  previous?: Event;
  action: Action;
  close: () => void;
  done: (id: string) => void;
};
const inputTime = (ms: number) => new Date(ms).toISOString().slice(0, 19);
export function FarmForm({
  desk,
  data,
  batch,
  animal,
  previous,
  action,
  close,
  done,
}: Props) {
  const { save, feedback } = useChange(desk, (r) => done(r.id), issues);
  const initial = inputTime(previous?.at_ms ?? data.as_of_ms);
  const rule = ruleFor(data, batch?.species ?? "");
  const reviewable =
    action === "grade" || action === "growth" || action === "observation";
  const [classification, classify] = useState(
    previous?.classification ?? "fact",
  );
  const ai = classification === "ai";
  const [carapace, shell] = useState(String(previous?.carapace_mm ?? ""));
  const [scale, ruler] = useState(String(previous?.scale_mm ?? ""));
  const measured = action === "growth" && Boolean(carapace || scale);
  const [direction, redirect] = useState<Direction | "">("");
  const options = Object.keys(stages) as Stage[];
  function why(value: Direction) {
    if (!animal) return "";
    if (animal.disposition === value) return "当前去向";
    if (value === "growing") return "";
    if (animal.disposition === "breeding") return "须先转继续养";
    if (value === "for_sale" && !rule.sale_stages.includes(animal.stage))
      return "物种规则未开放";
    if (value === "breeding" && animal.stage !== "adult") return "成年后开放";
    if (!animal.grade) return "须人工评级";
    if (
      animal.events.find((e) => e.id === animal.grade_event_id)
        ?.standard_version !== rule.standard_version
    )
      return "须按新标准评级";
    if (value === "premium_hold" && animal.grade !== "premium")
      return "须评为精品";
    return "";
  }
  const [when, time] = useState(initial),
    [category, choose] = useState<Category>("stock"),
    [basis, plan] = useState("actual"),
    [amount, price] = useState(""),
    [ids, select] = useState<string[]>([]);
  const cost = action === "cost",
    sale = action === "sale",
    exit = sale || action === "loss",
    opening = action === "batch" || action === "animal";
  const at =
    previous?.at_ms ?? (when === initial ? data.as_of_ms : parseUTC(when));
  const loss = category === "loss" && Number(amount) > 0;
  const candidates = data.animals.filter((a) => a.batch_id === batch?.id);
  const available = candidates.filter(
    (a) => !loss || basis === "budget" || a.state === "lost",
  );
  const targets = available.filter((a) => ids.includes(a.id));
  const pet = data.pets.find((p) => p.id === animal?.pet);
  const devices =
    pet?.devices.filter(
      (d) =>
        d.last_seen_ms != null &&
        d.observation_token != null &&
        d.last_seen_ms >= animal!.started_ms &&
        d.last_seen_ms <= at,
    ) ?? [];
  const total = Math.round(Number(amount) * 100);
  const submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget),
      field = (k: string) => String(form.get(k) ?? "").trim();
    const source = field("source");
    if (action === "batch")
      return save(
        "createFarmBatch",
        {
          name: field("name"),
          species: field("species"),
          source,
          started_ms: at,
          mode: data.mode,
        },
        undefined,
        true,
      );
    if (action === "animal")
      return save(
        "createFarmAnimal",
        {
          tag: field("tag"),
          pet: field("pet") || undefined,
          source,
          started_ms: at,
        },
        batch!.id,
        true,
      );
    if (cost)
      return save(
        "recordFarmCost",
        {
          category,
          basis,
          amount_minor: total,
          source,
          at_ms: at,
          minutes: category === "labor" ? Number(field("minutes")) : undefined,
          rule: targets.length === 1 ? "direct" : "equal",
          animal_ids: targets.map((a) => a.id),
          loss_type: loss ? "incremental" : undefined,
        },
        batch!.id,
        true,
      );
    const common = {
      kind: action,
      at_ms: at,
      source,
      note: field("note"),
      evidence_ref: field("evidence") || undefined,
    };
    if (exit)
      return save(
        "recordFarmExit",
        {
          ...common,
          ...(sale
            ? { amount_minor: total, buyer: field("buyer") || undefined }
            : {}),
        },
        animal!.id,
        true,
      );
    save(
      "recordFarmGrowth",
      {
        ...common,
        classification: reviewable ? classification : undefined,
        corrects: previous?.id,
        model_version: ai ? field("model") : undefined,
        stage: field("stage") || undefined,
        disposition: direction || undefined,
        grade: field("grade") || undefined,
        device_id: field("device") || undefined,
        observation_token:
          devices.find((d) => d.id === field("device"))?.observation_token ??
          undefined,
        weight_g: field("weight") ? Number(field("weight")) : undefined,
        carapace_mm: measured ? Number(carapace) : undefined,
        scale_mm: measured ? Number(scale) : undefined,
      },
      animal!.id,
      true,
    );
  };
  return (
    <Modal
      title={previous ? "更正记录" : actions[action]}
      close={close}
      busy={desk.busy}
    >
      <form className="stack" onSubmit={submit} autoComplete="off">
        <div className="note">
          {[modes[data.mode], action !== "batch" && batch?.name, animal?.tag]
            .filter(Boolean)
            .join(" · ")}
        </div>
        {animal && (
          <small>
            {stages[previous?.stage ?? animal.stage]} ·{" "}
            {previous ? "原记录" : "当前阶段"}
            {action === "grade" &&
              " · 评级标准 v" +
                (previous?.standard_version ?? rule.standard_version)}
          </small>
        )}
        {previous && (
          <div className="note attn">
            <strong>
              更正{actions[previous.kind]} · {stamp(previous.at_ms)}
            </strong>
            <p>{previous.note}</p>
            <small>
              原记录号 {previous.id}
              。保留原始材料和更正链，发生时间沿用原记录。请在说明中填写更正原因。
            </small>
          </div>
        )}
        {reviewable && (
          <>
            <label>
              记录性质
              <select
                value={classification}
                onChange={(e) => classify(e.target.value as "fact" | "ai")}
                disabled={!!previous}
              >
                <option value="fact">
                  {action === "grade" ? "人工确认" : "人工记录"}
                </option>
                <option value="ai">AI 建议</option>
              </select>
            </label>
            {ai ? (
              <>
                <label>
                  模型版本
                  <input
                    required
                    name="model"
                    maxLength={80}
                    defaultValue={previous?.model_version ?? ""}
                  />
                </label>
                <small>
                  仅保存建议和依据，不计入精品率，不变更去向，也不会自动执行。
                </small>
              </>
            ) : action === "grade" ? (
              <small>
                按本阶段实际情况评定。新的有效人工评级可能需要重新审核待售或保留精品，留种须另行解除。
              </small>
            ) : null}
          </>
        )}
        {action === "stage" && animal && (
          <>
            <label>
              新成长阶段
              <select name="stage" required defaultValue="">
                <option value="">选择后续阶段</option>
                {options
                  .filter(
                    (id) =>
                      rule.stages.includes(id) &&
                      options.indexOf(id) > options.indexOf(animal.stage),
                  )
                  .map((id) => (
                    <option key={id} value={id}>
                      {stages[id]}
                    </option>
                  ))}
              </select>
            </label>
            <p className="note attn">
              确认后进入新阶段并继续养。旧评级保留在历史阶段，新阶段需重新人工评级。阶段不能回退。
            </p>
          </>
        )}
        {action === "disposition" && animal && (
          <>
            <p>
              当前去向 · {animal.disposition && directions[animal.disposition]}
              　{animal.grade ? "当前阶段已人工评级" : "当前阶段尚未评级"}
            </p>
            <label>
              新经营去向
              <select
                required
                value={direction}
                onChange={(e) => redirect(e.target.value as Direction | "")}
              >
                <option value="">选择去向</option>
                {(Object.keys(directions) as Direction[]).map((id) => (
                  <option disabled={!!why(id)} key={id} value={id}>
                    {directions[id]}
                    {why(id) ? " · " + why(id) : ""}
                  </option>
                ))}
              </select>
            </label>
            <p className="note">
              {direction === "breeding"
                ? "留种期间持续照护和记账，不离场、不产生收入。转待售前先解除留种。"
                : direction === "for_sale"
                  ? "审核通过后可登记成交。待售期间仍在养，未发生实际成交不计收入。"
                  : animal.disposition === "breeding"
                    ? "确认解除留种后回到继续养。"
                    : "变更经营去向不影响在养状态，费用继续累计。"}
            </p>
          </>
        )}
        {sale && animal && (
          <p className="note attn">
            已核对待售 · {stages[animal.stage]} ·{" "}
            {animal.grade === "premium" ? "精品" : "普通"}
            。仅在实际成交后录入金额和凭据。
          </p>
        )}
        {action === "batch" && (
          <div className="split">
            <label>
              批次名称
              <input name="name" required maxLength={80} />
            </label>
            <label>
              物种
              <input name="species" required maxLength={80} />
            </label>
          </div>
        )}
        {action === "animal" && (
          <>
            <label>
              个体标记
              <input name="tag" required maxLength={80} />
            </label>
            {data.pets.length > 0 ? (
              <label>
                关联住户（选填）
                <select defaultValue="" name="pet">
                  <option value="">暂不关联</option>
                  {data.pets
                    .filter((p) => !data.animals.some((a) => a.pet === p.id))
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} · {p.species} · {p.habitat}
                      </option>
                    ))}
                </select>
              </label>
            ) : (
              <small>
                当前没有可关联的住户。真实经营仅限已核实来源的现场住户。
              </small>
            )}
          </>
        )}
        {cost && (
          <div className="split">
            <label>
              费用类别
              <select
                value={category}
                onChange={(e) => choose(e.target.value as Category)}
              >
                {Object.entries(expenses).map(([value, name]) => (
                  <option key={value} value={value}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              记账口径
              <select value={basis} onChange={(e) => plan(e.target.value)}>
                <option value="actual">实际发生</option>
                <option value="budget">预算</option>
              </select>
            </label>
          </div>
        )}
        {(cost || sale) && (
          <div className="split">
            <label>
              {sale
                ? data.mode === "simulation"
                  ? "实际成交价（元，限本次模拟）"
                  : "实际成交价（元）"
                : "总金额（元）"}
              <input
                value={amount}
                onChange={(e) => price(e.target.value)}
                required
                type="number"
                step="0.01"
                min={sale ? "0.01" : "0"}
                max="21474836.47"
                inputMode="decimal"
              />
            </label>
            {category === "labor" && (
              <label>
                人工总分钟
                <input
                  name="minutes"
                  required
                  type="number"
                  step="1"
                  min="0"
                  max="2147483647"
                  inputMode="numeric"
                />
              </label>
            )}
            {sale && (
              <label>
                买家代号（选填）
                <input
                  name="buyer"
                  maxLength={160}
                  placeholder="仅限内部核对"
                />
              </label>
            )}
          </div>
        )}
        {cost && (
          <>
            <small>
              {basis === "actual"
                ? "没有发生费用时可明确录入 0，尚未核实请暂缓登记。"
                : "预算单列，不计入实际成本和已实现利润。"}{" "}
              金额与分钟均填本笔合计。
            </small>
            {category === "loss" && (
              <p className="note attn">
                只记额外处置支出。死亡个体的苗种、饲料等已有投入会自动扣除一次。
              </p>
            )}
            <fieldset className="farm-targets">
              <legend>分摊对象 · {targets.length} 只</legend>
              {available.length > 0 ? (
                <>
                  <label className="tick">
                    <input
                      type="checkbox"
                      checked={targets.length === available.length}
                      disabled={available.length > 500}
                      onChange={(e) =>
                        select(
                          e.target.checked ? available.map((a) => a.id) : [],
                        )
                      }
                    />
                    全选可分摊个体
                  </label>
                  {available.map((a) => (
                    <label key={a.id} className="tick">
                      <input
                        type="checkbox"
                        checked={ids.includes(a.id)}
                        onChange={(e) =>
                          select(
                            e.target.checked
                              ? [...ids, a.id]
                              : ids.filter((x) => x !== a.id),
                          )
                        }
                      />
                      {a.tag} · {states[a.state]}
                      {a.ended_ms != null && " · " + stamp(a.ended_ms)}
                    </label>
                  ))}
                </>
              ) : (
                <p>本批次没有可登记处置费的死亡个体。</p>
              )}
            </fieldset>
            <small>
              {targets.length === 1
                ? "单只直接计入"
                : targets.length > 1
                  ? "按个体等分，余分与余分钟按固定编号依次分配。"
                  : "请选择 1 至 500 只个体。"}
              {amount !== "" &&
                targets.length > 0 &&
                " 本笔合计 " + yuan(total)}
            </small>
            {loss && (
              <label className="tick">
                <input required type="checkbox" />
                确认仅记新增处置费，未重复计入已有投入
              </label>
            )}
          </>
        )}
        {action === "growth" && (
          <>
            <label>
              体重（克，选填）
              <input
                name="weight"
                defaultValue={previous?.weight_g ?? ""}
                type="number"
                inputMode="numeric"
                min="1"
                max="1000000"
                step="1"
              />
            </label>
            <div className="split">
              <label>
                龟背甲长（毫米）
                <input
                  type="number"
                  name="carapace"
                  required={measured}
                  min={1}
                  max={10000}
                  inputMode="numeric"
                  value={carapace}
                  onChange={(e) => shell(e.target.value)}
                />
              </label>
              <label>
                影像标尺长度（毫米）
                <input
                  type="number"
                  name="scale"
                  required={measured}
                  min={1}
                  max={10000}
                  inputMode="numeric"
                  value={scale}
                  onChange={(e) => ruler(e.target.value)}
                />
              </label>
            </div>
            <small>
              背甲测量选填。记录时请同时填写两项长度，并附上带标尺的原始影像编号。
            </small>
          </>
        )}
        {action === "grade" && (
          <label>
            {ai ? "AI 建议品级" : "人工确认品级"}
            <select name="grade" required defaultValue={previous?.grade ?? ""}>
              <option value="">请选择</option>
              <option value="premium">精品</option>
              <option value="standard">普通</option>
            </select>
          </label>
        )}
        <label>
          {opening ? "建档时间" : cost ? "费用时间" : "发生时间"}（UTC）
          <input
            required
            type="datetime-local"
            step="1"
            max={cost && basis === "budget" ? undefined : initial}
            readOnly={!!previous}
            value={when}
            onChange={(e) => time(e.target.value)}
          />
        </label>
        {action === "observation" && (
          <>
            <label>
              观测设备
              <select name="device" defaultValue="">
                <option value="">仅人工观察</option>
                {data.mode === "simulation" &&
                  devices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.id} ·{" "}
                      {new Date(d.last_seen_ms!)
                        .toISOString()
                        .replace("T", " ")
                        .replace("Z", " UTC")}
                    </option>
                  ))}
              </select>
            </label>
            <small>
              {pet && data.mode === "simulation"
                ? "仅列出建档后、观察时刻前的本屋读数。保存所选时刻的样本，凭据在列表加载后 30 分钟内有效。"
                : "未关联可用的观测设备，请记录现场事实。"}
            </small>
          </>
        )}
        <label>
          记录来源
          <input
            name="source"
            maxLength={160}
            required
            placeholder={
              cost || sale ? "凭据编号或台账出处" : "现场记录或档案编号"
            }
          />
        </label>
        {!cost && !opening && (
          <label>
            影像或材料编号{ai || measured ? "（必填）" : "（选填）"}
            <input
              name="evidence"
              required={ai || measured}
              maxLength={180}
              placeholder="内部证据编号，请勿粘贴私密链接"
              defaultValue={previous?.evidence_ref ?? ""}
            />
          </label>
        )}
        {!cost && !opening && (
          <label>
            记录说明
            <textarea
              name="note"
              required
              maxLength={500}
              placeholder={
                previous
                  ? "说明原记录错误及复核依据。"
                  : ai
                    ? "填写建议和不确定性，不得替代人工判断。"
                    : "请写明事实和依据，避免录入联系方式或私人资料。"
              }
            />
          </label>
        )}
        {exit && (
          <label className="tick">
            <input type="checkbox" required />
            已核对个体和离场事实。提交后将结束在养状态
            {animal?.pet ? "，同时关闭关联住户的陪伴互动" : ""}。
          </label>
        )}
        {feedback}
        <button
          className={exit ? "danger" : "major"}
          disabled={
            desk.busy || (cost && (!targets.length || targets.length > 500))
          }
          type="submit"
        >
          {exit ? "确认并离场" : "保存记录"}
        </button>
      </form>
    </Modal>
  );
}
