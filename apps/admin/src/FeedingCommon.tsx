import React, { useState } from "react";
import { type Desk, type Row, Modal } from "./SupportCommon";
import { type HomeDesk, species, useChange } from "./ResidentCommon";
export type FeedData = {
  today: string;
  earliest_day: string;
  products: Row[];
  templates: Row[];
  pets: Row[];
  grants: Row[];
  bindings: Row[];
};
export type Panel = { desk: HomeDesk; data: FeedData };
export type DialogProps = {
  desk: Desk;
  close: () => void;
  done: (message: string, id?: string) => void;
};
export const preparations: Record<string, string> = {
  automatic: "设备主粮",
  wet: "湿粮 · 人工",
  fresh: "鲜食 · 人工",
};
export const historical = (template: Row) =>
  template.legacy === true || (template.snacks?.length ?? 0) > 0;
export const errors: Record<string, string> = {
  INVALID_FEED_NAME: "请核对名称，不要填入联系方式、网址或隐私信息。",
  INVALID_FEED_ID:
    "编号须以小写字母开头，仅限小写字母、数字和短横线，共 2 至 48 位。",
  INVALID_TEMPLATE: "请核对饲料、克数和时间，每餐时间不能重复。",
  FEED_VERSION_CONFLICT:
    "编号已使用或记录已更新，请核对编号，或关闭后刷新再操作。",
  FEED_IDENTITY_IMMUTABLE: "饲料适用物种创建后不可修改。",
  TEMPLATE_EXISTS: "这个编号已用于另一份模板，请更换编号。",
  FEED_SPECIES_MISMATCH: "仅可使用适合该住户物种的饲料和模板。",
  FEED_RETIRED: "这条历史记录不再用于排期，请选择当前可用的饲料和模板。",
  FEED_NOT_AUTHORIZED: "请先为这只住户授权模板中的全部饲料。",
  FEED_NOT_LISTED: "模板中有暂不可排期的饲料，请先核对饲料状态。",
  INVALID_EFFECTIVE_DAY:
    "请在允许的日期内选择生效日，须晚于这只住户上一次排期。",
  FEED_PLAN_CONFLICT:
    "该时段已有其他饲料。请改用其他时间，或选今天起第 8 天及以后的未排期日期。",
  FEED_SLOT_COMMITTED:
    "已有执行记录、人工备餐或离线计划，无法覆盖。请选择更晚的日期。",
  INVALID_INPUT: "请检查必填项、时间和数值范围。",
  IDEMPOTENCY_CONFLICT: "请求已变化，请刷新后核对已保存的内容。",
};
export const availableSpecies = (data: FeedData) =>
  [
    ...new Set<string>(
      [
        ...data.pets,
        ...data.products.filter((p) => p.kind === "meal"),
        ...data.templates.filter((t) => !historical(t)),
      ].map((x) => x.species),
    ),
  ].sort();
export const codeOK = (code: string) =>
  !code || /^[a-z][a-z0-9-]{1,47}$/.test(code);
export function Code({
  code,
  set,
  generated,
}: {
  code: string;
  set: (s: string) => void;
  generated: string;
}) {
  return (
    <>
      <details>
        <summary>自定义编号（选填）</summary>
        <label>
          自定义编号
          <input
            type="text"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={48}
            value={code}
            placeholder={generated}
            onChange={(e) => set(e.target.value)}
          />
        </label>
        <small>留空自动生成。编号创建后不能修改。</small>
      </details>
      {!codeOK(code) && (
        <p role="alert">
          请输入 2 至 48 位小写字母、数字或短横线，首位须为字母。
        </p>
      )}
    </>
  );
}
export const sortMeals = (entries: Row[]) =>
  [...entries].sort((a, b) => a.time.localeCompare(b.time));
export const grantFor = (data: FeedData, pet: string, product: string) =>
  data.grants.find((g) => g.pet === pet && g.product_id === product);
export function Breakdown({
  template: r,
  data,
}: {
  template: Row;
  data: FeedData;
}) {
  return (
    <div className="stack tight feed-breakdown">
      {historical(r) && (
        <span className="pill attn">仅历史 · 不可重新排期</span>
      )}
      {sortMeals(r.meals).map((line: Row, i: number) => {
        const product = data.products.find((p) => p.id === line.product_id);
        return (
          <div key={i} className="feed-line">
            <strong>{line.time}</strong>
            <div className="stack tight">
              <span>{product?.name ?? line.product_id}</span>
              <small>
                整餐 {line.grams} 克 ·{" "}
                {preparations[line.preparation ?? "automatic"]}
              </small>
            </div>
          </div>
        );
      })}
    </div>
  );
}
export function ProductEditor({
  desk,
  data,
  close,
  done,
  row: r,
}: { data: FeedData; row?: Row } & DialogProps) {
  const [auto] = useState(() => "feed-" + crypto.randomUUID().slice(0, 12));
  const [code, set] = useState(""),
    [petType, select] = useState<string>(r?.species ?? ""),
    [name, rename] = useState<string>(r?.name ?? ""),
    [listed, list] = useState<boolean>(r?.listed ?? false);
  const changed = !r || r.name !== name.trim() || r.listed !== listed;
  const valid =
    (!r || r.kind === "meal") &&
    name.trim() &&
    petType &&
    codeOK(code) &&
    changed;
  const id = r?.id ?? (code || auto);
  const { save, feedback } = useChange(
    desk,
    () => done(name.trim() + " 已保存。", id),
    errors,
  );
  return (
    <Modal title={r ? "编辑饲料" : "新增饲料"} close={close} busy={desk.busy}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          save(
            "saveFeedProduct",
            {
              version: r?.version ?? 0,
              name: name.trim(),
              species: petType,
              kind: "meal",
              listed,
            },
            id,
            true,
          );
        }}
      >
        {r ? (
          <small>
            {species(r.species)} · 编号 {r.id}
          </small>
        ) : (
          <label>
            适用物种
            <select
              required
              value={petType}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">选择物种</option>
              {availableSpecies(data).map((s) => (
                <option key={s} value={s}>
                  {species(s)} · {s}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          饲料名称
          <input
            required
            value={name}
            maxLength={80}
            onChange={(e) => rename(e.target.value)}
          />
        </label>
        {!r && <Code code={code} set={set} generated={auto} />}
        <label className="tick">
          <input
            type="checkbox"
            checked={listed}
            onChange={(e) => list(e.target.checked)}
          />
          可供排期
        </label>
        <p className="note">
          启用后，兽医需逐只核对饮食限制并授权。关闭只限制新排期，若要停止使用，请到养护餐表撤销该住户的授权。
        </p>
        {feedback}
        <button className="major" disabled={!valid || desk.busy}>
          {r ? "保存修改" : "创建饲料"}
        </button>
      </form>
    </Modal>
  );
}
