import React, { useState, useRef } from "react";
import { Result, useRead, stamp, type Row } from "./SupportCommon";
import {
  modes,
  states,
  yuan,
  type Mode,
  type FarmProps,
  type Snapshot,
} from "./FarmData";
import "./farm.css";
import "./production.css";
const issues: Record<string, string> = {
  BROOD_PARENT: "请核对同一物种、留种资格与繁殖开始日期。亲本不能是同一个体。",
  BROOD_TAG: "同批子代的标识不能重复。",
  FARM_DUPLICATE: "批次名称、种源编号或个体标识已登记。",
  BROOD_DUPLICATE_COST: "这张凭据已计入同一账本，请勿在亲本和子代重复分摊。",
  FARM_TIME: "请核对发生日期、出生日期和离场时间。",
  FARM_PET_UNAVAILABLE: "可绑定的小屋或住户已改变，请刷新确认。",
};
const date = (ms: number) => new Date(ms).toISOString().slice(0, 16);
const at = (v: string) => Date.parse(v + ":00Z");
const childTags = (v: string) =>
  v
    .split(/[\n,，]+/)
    .map((tag) => tag.trim())
    .filter(Boolean);
const validTags = (tags: string[]) =>
  tags.length > 0 &&
  tags.length <= 200 &&
  tags.every((v) => v.length <= 80) &&
  new Set(tags.map((v) => v.toLowerCase())).size === tags.length;

function ChildBindings({
  desk,
  mode,
  tags,
  species,
}: {
  desk: FarmProps;
  mode: Mode;
  tags: string[];
  species: string;
}) {
  const source = useRead(desk, "farmingDesk", { mode });
  const data = source.data as Snapshot | undefined;
  const bound = new Set(data?.animals.map((a) => a.pet));
  const pets = data?.pets.filter((p) => !bound.has(p.id)) ?? [];
  return (
    <Result source={source}>
      {data &&
        (pets.length ? (
          <Assignments
            key={JSON.stringify([species, tags])}
            pets={pets}
            tags={tags}
          />
        ) : (
          <small>当前账本暂无可关联的观察个体。可先独立登记子代。</small>
        ))}
    </Result>
  );
}

function Assignments({
  pets,
  tags,
}: {
  pets: Snapshot["pets"];
  tags: string[];
}) {
  const [pairs, set] = useState(new Map<string, string>());
  const [checked, confirm] = useState(false);
  const used = new Set(pairs.values());
  function choose(tag: string, id: string) {
    const next = new Map(pairs);
    if (id) next.set(tag, id);
    else next.delete(tag);
    set(next);
    confirm(false);
  }
  return (
    <>
      <small>
        请按观察编号和小屋核对。每只只能关联一次，修改物种、子代标识或顺序会清空选择。
      </small>
      <div className="prod-grid">
        {tags.map((tag) => (
          <label key={tag}>
            {tag} · 观察个体
            <select
              name={"pet:" + tag}
              value={pairs.get(tag) ?? ""}
              onChange={(e) => choose(tag, e.target.value)}
            >
              <option value="">暂不关联</option>
              {pets.map((p) => (
                <option
                  key={p.id}
                  value={p.id}
                  disabled={used.has(p.id) && pairs.get(tag) !== p.id}
                >
                  {p.name} · {p.species} · {p.id} · 小屋 {p.habitat}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      {pairs.size > 0 && (
        <div className="stack tight">
          {tags.map((tag) => {
            const resident = pets.find((p) => p.id === pairs.get(tag));
            return (
              resident && (
                <small key={tag}>
                  {tag} → {resident.name} · {resident.species} · {resident.id} ·
                  小屋 {resident.habitat}
                </small>
              )
            );
          })}
          <label>
            <input
              type="checkbox"
              name="confirmed_pairs"
              required
              checked={checked}
              onChange={(e) => confirm(e.target.checked)}
            />
            已逐只核对 {pairs.size} 项关联，确认物种和身份一致
          </label>
        </div>
      )}
    </>
  );
}

function Offspring({
  desk,
  mode,
  species,
}: {
  desk: FarmProps;
  mode: Mode;
  species: string;
}) {
  const [tags, update] = useState<string[]>([]);
  const [link, toggle] = useState(false);
  const valid = validTags(tags);
  return (
    <>
      <label>
        子代标识，每行一只
        <textarea
          name="tags"
          required
          rows={3}
          placeholder="每次可登记 1 至 200 只"
          onChange={(e) => update(childTags(e.target.value))}
        />
      </label>
      {tags.length > 0 && !valid && (
        <small role="alert">
          请填写 1 至 200 个不同的标识，每个不超过 80 个字符。
        </small>
      )}
      <label>
        <input
          type="checkbox"
          name="link_children"
          checked={link}
          onChange={(e) => toggle(e.target.checked)}
        />
        为子代关联已有观察个体（选填）
      </label>
      {link &&
        (valid ? (
          <ChildBindings
            desk={desk}
            mode={mode}
            tags={tags}
            species={species}
          />
        ) : (
          <small>填写子代标识后可逐只选择。</small>
        ))}
    </>
  );
}

function Cohorts({
  desk,
  mode,
  parent,
}: {
  desk: FarmProps;
  mode: Mode;
  parent: string;
}) {
  const source = useRead(desk, "broodDesk", { mode }),
    data = source.data;
  const [species, setSpecies] = useState<string>(),
    [pending, wait] = useState(false),
    [note, tell] = useState(""),
    [error, fail] = useState("");
  const retry = useRef({ key: "", request_id: "" });
  const candidates: Row[] = data?.candidates ?? [],
    initial = candidates.find((r) => r.id === parent),
    kind = species ?? initial?.species ?? "";
  async function submit(ev: React.FormEvent<HTMLFormElement>, row?: Row) {
    ev.preventDefault();
    const form = ev.currentTarget,
      values = new FormData(form),
      v = (key: string) => String(values.get(key) ?? "").trim();
    const identity = (key: string) =>
      v(key) ? { animal_id: v(key) } : { unknown: v(key + "_unknown") };
    const amount = v("amount").split(".");
    const tags = childTags(v("tags"));
    if (!row && !validTags(tags))
      return fail("请填写 1 至 200 个不同的标识，每个不超过 80 个字符。");
    if (!row && v("link_children") && !v("confirmed_pairs"))
      return fail("请先选择并核对观察个体，或取消勾选后独立登记子代。");
    const body = row
      ? {
          voucher: v("voucher"),
          basis: v("basis"),
          at_ms: at(v("when")),
          amount_minor:
            Number(amount[0]) * 100 + Number((amount[1] ?? "").padEnd(2, "0")),
        }
      : {
          mode,
          name: v("name"),
          species: v("species"),
          source: v("source"),
          started_ms: at(v("started")),
          hatched_ms: at(v("hatched")),
          dam: identity("dam"),
          sire: identity("sire"),
          offspring: tags.map((tag) => {
            const pet =
              v("link_children") && v("confirmed_pairs") && v("pet:" + tag);
            return pet ? { tag, pet } : { tag };
          }),
        };
    const key = JSON.stringify([row?.id, body]);
    if (retry.current.key !== key)
      retry.current = { key, request_id: crypto.randomUUID() };
    wait(true);
    fail("");
    tell("");
    try {
      await desk.api(
        row ? "allocateBroodCost" : "createBrood",
        { ...body, request_id: retry.current.request_id },
        row?.id,
      );
      retry.current.key = "";
      form.reset();
      if (!row) setSpecies(undefined);
      tell(
        row ? "已计入子代的其他运营费用。" : "已建档。可在养殖经营中查看子代。",
      );
      source.again();
    } catch (e) {
      const message = (e as Error).message;
      fail(issues[message] ?? message);
    } finally {
      wait(false);
    }
  }
  const label = (s: string) => (s === "dam" ? "母本" : "父本");
  return (
    <Result
      source={source}
      empty="暂无繁殖记录。成年个体经人工分级并确认留种后，可作为已知亲本登记。"
    >
      {data && (
        <>
          <section className="farm-banner">
            <div className="stack tight">
              <small>{modes[mode]} · 种源与繁殖</small>
              <h2>繁殖记录</h2>
              <small>留种期间仍在养。只归集有凭据的繁殖投入。</small>
            </div>
            <dl>
              <div>
                <dt>可选亲本</dt>
                <dd>{candidates.length}</dd>
              </div>
              <div>
                <dt>繁殖批次</dt>
                <dd>{data.items.length}</dd>
              </div>
              <div>
                <dt>独立子代</dt>
                <dd>
                  {data.items.reduce(
                    (n: number, r: Row) => n + r.children.length,
                    0,
                  )}
                </dd>
              </div>
            </dl>
          </section>
          {note && (
            <p className="note" role="status">
              {note}
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {desk.role === "admin" && (
            <details className="pane" open={Boolean(initial)}>
              <summary>登记繁殖批次</summary>
              <form className="stack" onSubmit={(e) => submit(e)}>
                {initial && (
                  <small>
                    从 {initial.batch} / {initial.tag}{" "}
                    进入。请按原始记录手动选择母本或父本。
                  </small>
                )}
                <div className="prod-grid">
                  <label>
                    子代批次名称
                    <input required name="name" maxLength={80} />
                  </label>
                  <label>
                    物种
                    <input
                      required
                      name="species"
                      maxLength={80}
                      defaultValue={initial?.species}
                      onChange={(e) => setSpecies(e.target.value.trim())}
                    />
                  </label>
                  <label>
                    种源记录编号
                    <input required name="source" maxLength={160} />
                  </label>
                  <label>
                    繁殖开始时间（UTC）
                    <input
                      required
                      type="datetime-local"
                      name="started"
                      max={date(data.as_of_ms)}
                    />
                  </label>
                  <label>
                    子代出生时间（UTC）
                    <input
                      required
                      type="datetime-local"
                      name="hatched"
                      max={date(data.as_of_ms)}
                    />
                  </label>
                </div>
                <div className="prod-grid">
                  {["dam", "sire"].map((k) => (
                    <Parent
                      key={k + kind}
                      k={k}
                      name={label(k)}
                      candidates={candidates.filter((p) => p.species === kind)}
                    />
                  ))}
                </div>
                <small>
                  请按原始记录选择同物种亲本。未知时分别填写原因，不能用同一个体代替。
                </small>
                <Offspring desk={desk} mode={mode} species={kind} />
                <button disabled={pending}>
                  确认建立{mode === "simulation" ? "模拟" : "实际"}批次
                </button>
              </form>
            </details>
          )}
          <div className="farm-list">
            {data.items.map((r: Row) => (
              <article key={r.id} className="pane stack">
                <small>
                  {r.species} · {r.source}
                </small>
                <h3>{r.name}</h3>
                <small>
                  开始 {stamp(r.started_ms)}
                  <br />
                  子代出生 {stamp(r.hatched_ms)}
                </small>
                {["dam", "sire"].map((k) => (
                  <div key={k}>
                    {label(k)} ·{" "}
                    {r[k] ? (
                      <button
                        className="flat"
                        onClick={() =>
                          desk.go("养殖经营", mode + ":" + r[k].id)
                        }
                      >
                        {r[k].batch} / {r[k].tag}
                        {r[k].corrected ? " · 原评级已更正" : ""}
                      </button>
                    ) : (
                      "未知 · " + r[k + "_unknown"]
                    )}
                  </div>
                ))}
                <div className="flow">
                  {r.children.map((a: Row) => (
                    <button
                      className="flat"
                      key={a.id}
                      onClick={() => desk.go("养殖经营", mode + ":" + a.id)}
                    >
                      {a.tag} · {states[a.state as keyof typeof states]}
                      {a.pet ? " · 观察编号 " + a.pet : ""}
                    </button>
                  ))}
                </div>
                {r.costs && (
                  <details>
                    <summary>繁殖投入 · {r.costs.length} 笔</summary>
                    {r.costs.map((x: Row) => (
                      <div className="rule" key={x.id}>
                        <b>
                          {x.basis === "budget" ? "预算" : "已发生"} ·{" "}
                          {yuan(x.amount_minor)}
                        </b>
                        <p>
                          {x.voucher} · {stamp(x.incurred_ms)}
                        </p>
                        {x.allocations.map((a: Row) => (
                          <small key={a.animal_id}>
                            {
                              r.children.find((v: Row) => v.id === a.animal_id)
                                ?.tag
                            }{" "}
                            {yuan(a.amount_minor)}　
                          </small>
                        ))}
                      </div>
                    ))}
                    {desk.role === "admin" && (
                      <form className="stack" onSubmit={(e) => submit(e, r)}>
                        <label>
                          凭据行号
                          <input required name="voucher" maxLength={160} />
                        </label>
                        <label>
                          发生时间（UTC）
                          <input required name="when" type="datetime-local" />
                        </label>
                        <label>
                          口径
                          <select name="basis">
                            <option value="actual">已发生</option>
                            <option value="budget">预算</option>
                          </select>
                        </label>
                        <label>
                          金额（元）
                          <input
                            name="amount"
                            required
                            inputMode="decimal"
                            pattern="[0-9]+([.][0-9]{1,2})?"
                          />
                        </label>
                        <small>
                          按本次登记的 {r.children.length}{" "}
                          只子代均摊，尾差按固定编号分配。出生前的支出在出生时归集。已记入亲本的成本请勿重复填写。
                        </small>
                        <button disabled={pending}>保存并分摊</button>
                      </form>
                    )}
                  </details>
                )}
              </article>
            ))}
          </div>
        </>
      )}
    </Result>
  );
}
function Parent({
  k,
  name,
  candidates,
}: {
  k: string;
  name: string;
  candidates: Row[];
}) {
  const [id, set] = useState("");
  return (
    <div className="stack tight">
      <label>
        {name}
        <select name={k} value={id} onChange={(e) => set(e.target.value)}>
          <option value="">未知</option>
          {candidates.map((p) => (
            <option key={p.id} value={p.id}>
              {p.batch} / {p.tag}
            </option>
          ))}
        </select>
      </label>
      {!id && (
        <label>
          {name}未知原因
          <input required name={k + "_unknown"} maxLength={160} />
        </label>
      )}
    </div>
  );
}
export function BroodDesk(desk: FarmProps) {
  const [prefix, parent] = desk.selectedId?.split(":") ?? [];
  const [mode, set] = useState<Mode>(prefix === "real" ? "real" : "simulation");
  return (
    <div className="support farm-root stack production">
      <div className="flow farm-switch">
        {(["simulation", "real"] as const).map((k) => (
          <button
            key={k}
            aria-pressed={mode === k}
            className={mode === k ? "" : "flat"}
            onClick={() => set(k)}
          >
            {modes[k]}
          </button>
        ))}
      </div>
      <Cohorts key={mode} desk={desk} parent={parent} mode={mode} />
    </div>
  );
}
