import React, { useEffect, useRef, useState } from "react";
import { type Row, type Desk, Modal, Fields } from "./SupportCommon";
import { type HomeDesk, Residence, species, useChange } from "./ResidentCommon";

const errors: Record<string, string> = {
  DUPLICATE_RESIDENT_TAG: "性格标签重复，请合并大小写或全角、半角相同的标签。",
  RESIDENT_CONFLICT: "档案已更新或编号重复，请关闭并刷新后重试。",
  RESIDENT_LOCKED: "住户已离园，档案不能修改。",
  RESIDENT_HABITAT_LOCKED: "该小屋目前无法迁入，请核对住户绑定和设备状态。",
  RESIDENT_SPECIES_MISMATCH: "小屋类型与住户物种不一致。",
  INVALID_RESIDENT_ID: "请使用以小写字母开头的 2 至 32 位编号。",
  INVALID_RESIDENT_DATE: "请核对出生、入园日期和今天的先后顺序。",
  RESIDENT_ARRIVAL_LOCKED: "入园日期已登记，不能覆盖。",
  UNSAFE_PUBLIC_TEXT: "公开档案中请勿填写联系方式、地址或隐私信息。",
  INVALID_PHOTO: "照片未通过校验，请检查尺寸和文件格式。",
};
const sexLabels: Record<string, string> = {
  unknown: "未确定",
  male: "雄性",
  female: "雌性",
};
function age(r: Row) {
  if (r.age_months == null) return "年龄待确认";
  const years = Math.floor(r.age_months / 12),
    months = r.age_months % 12;
  return (
    (r.age_estimated ? "约 " : "") +
    (years ? years + " 岁 " : "") +
    (months ? months + " 个月" : years ? "" : "未满一个月")
  );
}
function Avatar({ desk, row: r }: { desk: Desk; row: Row }) {
  const [src, show] = useState(""),
    [failure, fail] = useState(false);
  useEffect(() => {
    let live = true;
    if (r.photo_id && r.health !== "departed")
      void desk
        .api("residentAvatar", undefined, r.photo_id)
        .then((value) => {
          if (live) show("data:image/jpeg;base64," + value.image_base64);
        })
        .catch(() => {
          if (live) fail(true);
        });
    return () => {
      live = false;
    };
  }, [r.photo_id]);
  return src ? (
    <img className="res-avatar" src={src} alt={r.name + " 的头像"} />
  ) : (
    <div
      aria-label={failure ? "头像暂不可用" : "暂无头像"}
      className="res-avatar res-initial"
    >
      {r.name.slice(0, 1).toUpperCase()}
    </div>
  );
}

type Done = (message: string, id?: string) => void;
type FormProps = { desk: Desk; row: Row; done: Done; close: () => void };
function Photo({ desk, row: r, done, close }: FormProps) {
  const [photo, set] = useState(""),
    [busy, read] = useState(false),
    [error, fail] = useState(""),
    [remove, withdraw] = useState(r.health === "departed"),
    [checked, review] = useState(false);
  const active = useRef(0);
  const { save, feedback } = useChange(
    desk,
    () => done(remove ? "已撤回公开头像。" : "已更新公开头像。", r.id),
    errors,
  );
  async function load(file?: File) {
    const attempt = ++active.current;
    set("");
    fail("");
    review(false);
    read(false);
    if (!file) return;
    if (
      !["image/jpeg", "image/png"].includes(file.type) ||
      file.size > 20 * 1024 * 1024
    ) {
      fail("请选择不超过 20 MB 的 JPEG 或 PNG 照片。");
      return;
    }
    read(true);
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (active.current !== attempt) return;
      const w = img.naturalWidth,
        h = img.naturalHeight;
      if (Math.min(w, h) < 128 || Math.max(w, h) > 4096) {
        fail("照片的宽和高都须为 128 至 4096 像素。");
        return;
      }
      const canvas = document.createElement("canvas"),
        size = Math.min(w, h);
      canvas.width = canvas.height = Math.min(size, 1024);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw Error();
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(
        img,
        (w - size) / 2,
        (h - size) / 2,
        size,
        size,
        0,
        0,
        canvas.width,
        canvas.height,
      );
      const jpg = canvas.toDataURL("image/jpeg", 0.88).split(",")[1];
      if (!jpg || jpg.length > 2800000) throw Error();
      set(jpg);
    } catch {
      if (active.current === attempt)
        fail("无法处理照片，请更换清晰的 JPEG 或 PNG 后重试。");
    } finally {
      if (active.current === attempt) read(false);
      URL.revokeObjectURL(url);
    }
  }
  return (
    <Modal title="管理头像" close={close} busy={desk.busy}>
      <div className="flow">
        <Avatar desk={desk} row={r} />
        <h3>{r.name}</h3>
      </div>
      {r.photo_id && r.health !== "departed" && (
        <label className="tick">
          <input
            type="checkbox"
            disabled={busy}
            checked={remove}
            onChange={(e) => {
              withdraw(e.target.checked);
              review(false);
              set("");
              fail("");
            }}
          />
          撤回现有头像
        </label>
      )}
      {!remove && (
        <>
          <label>
            选择头像照片
            <input
              type="file"
              disabled={desk.busy}
              accept="image/jpeg,image/png"
              onChange={(e) => void load(e.target.files?.[0])}
            />
          </label>
          <small>
            JPEG 或 PNG，宽和高均为 128 至 4096
            像素。将居中裁为正方形并移除原始拍摄信息。
          </small>
          {busy && <p role="status">正在处理照片…</p>}
          {error && (
            <p role="alert" className="note bad">
              {error}
            </p>
          )}
          {photo && (
            <img
              className="res-preview"
              src={"data:image/jpeg;base64," + photo}
              alt="待公开头像预览"
            />
          )}
        </>
      )}
      <label className="tick">
        <input
          type="checkbox"
          checked={checked}
          disabled={!photo && !remove}
          onChange={(e) => review(e.target.checked)}
        />
        {remove ? "确认撤回公开头像" : "已核对画面，未出现人员、地点和隐私信息"}
      </label>
      {feedback}
      <button
        className={remove ? "danger" : "major"}
        disabled={busy || desk.busy || !checked || (!photo && !remove)}
        onClick={() =>
          save(
            "residentPhoto",
            {
              revision: r.revision,
              photo_base64: remove ? null : photo,
              reviewed: true,
            },
            r.id,
          )
        }
      >
        {remove ? "确认撤回" : "发布头像"}
      </button>
    </Modal>
  );
}

function Edit({ desk, row: r, data, done, close }: FormProps & { data: Row }) {
  const fresh = !r.id;
  const [id] = useState(
    () =>
      r.id ||
      "pet-" +
        crypto
          .randomUUID()
          .replace(/-/g, "")
          .slice(0, 12)
          .replace(/\d/g, (d) => String.fromCharCode(103 + Number(d))),
  );
  const [draft, edit] = useState<Row>(() => ({
    name: r.name ?? "",
    sex: r.sex ?? "unknown",
    breed: r.breed ?? "",
    habitat: r.habitat ?? "",
    origin: r.origin ?? "",
    tags: r.tags?.join("、") ?? "",
    intro: r.intro ?? "",
    birthday_est: r.birthday_est ?? "",
    arrival: r.arrival ?? "",
  }));
  const update = (key: string, value: string) =>
    edit((x) => ({ ...x, [key]: value }));
  const options = data.habitats.filter(
    (h: Row) =>
      h.id === r.habitat ||
      (h.available && !h.occupied && (fresh || h.kind === r.species)),
  );
  const target = data.habitats.find((h: Row) => h.id === draft.habitat);
  const tags = Array.from(
    new Set<string>(
      draft.tags
        .split(/[、，,]/)
        .map((x: string) => x.trim())
        .filter(Boolean),
    ),
  );
  const labelsOK = tags.length <= 6 && !tags.some((t) => t.length > 16);
  const { save, feedback } = useChange(
    desk,
    () =>
      done(
        fresh
          ? "已新建住户档案。初始为休养状态，请兽医先在福利管理中审核并保存策略，再恢复在园。"
          : "已更新住户档案。",
        id,
      ),
    errors,
  );
  const ok = target && draft.name.trim() && labelsOK;
  return (
    <Modal
      title={fresh ? "新增住户" : "编辑档案"}
      close={close}
      busy={desk.busy}
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ok) return;
          save(
            "saveResident",
            {
              revision: r.revision ?? 0,
              name: draft.name.trim(),
              habitat: draft.habitat,
              sex: draft.sex,
              breed: draft.breed.trim(),
              species: fresh ? target.kind : r.species,
              tags,
              origin: draft.origin.trim(),
              intro: draft.intro.trim(),
              birthday_est: r.birthday ? null : draft.birthday_est || null,
              arrival: draft.arrival || null,
            },
            id,
          );
        }}
      >
        <p className="note attn">
          公开档案中请勿填写联系方式、具体地点或隐私信息。编号 {id}
        </p>
        <label>
          住户名字
          <input
            required
            value={draft.name}
            maxLength={30}
            onChange={(e) => update("name", e.target.value)}
          />
        </label>
        <label>
          所属小屋
          <select
            required
            disabled={!fresh && !r.can_relocate}
            value={draft.habitat}
            onChange={(e) => update("habitat", e.target.value)}
          >
            <option value="">请选择可用小屋</option>
            {options.map((h: Row) => (
              <option key={h.id} value={h.id}>
                {h.name} · {species(h.kind)}
              </option>
            ))}
          </select>
        </label>
        {fresh && !options.length ? (
          <p className="note attn">
            还没有可用的空房。请管理员先在「小屋与设备」中建好适合物种的小屋。
          </p>
        ) : (
          <small>
            物种随所属小屋确定。
            {!fresh && !r.can_relocate
              ? "当前住户不可迁移。"
              : "只可选择物种匹配的可用空房。"}
          </small>
        )}
        <div className="split">
          <label>
            品种
            <input
              maxLength={48}
              value={draft.breed}
              onChange={(e) => update("breed", e.target.value)}
            />
          </label>
          <label>
            性别
            <select
              value={draft.sex}
              onChange={(e) => update("sex", e.target.value)}
            >
              {Object.entries(sexLabels).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="split">
          {r.birthday ? (
            <p>
              已确认生日
              <br />
              {r.birthday}
            </p>
          ) : (
            <label>
              估计出生日期
              <input
                type="date"
                max={draft.arrival || data.today}
                value={draft.birthday_est}
                onChange={(e) => update("birthday_est", e.target.value)}
              />
            </label>
          )}
          <label>
            入园日期
            <input
              type="date"
              min="1970-01-01"
              disabled={!!r.arrival}
              max={data.today}
              value={draft.arrival}
              onChange={(e) => update("arrival", e.target.value)}
            />
          </label>
        </div>
        <small>日期按 UTC 登记。入园日期保存后不可修改，无法确认请留空。</small>
        <label>
          来源（仅内部）
          <input
            value={draft.origin}
            maxLength={240}
            onChange={(e) => update("origin", e.target.value)}
          />
        </label>
        <label>
          性格标签
          <input
            value={draft.tags}
            maxLength={120}
            placeholder="最多 6 个，用顿号或逗号分隔"
            onChange={(e) => update("tags", e.target.value)}
          />
        </label>
        {!labelsOK && <p role="alert">最多 6 个标签，每个限 16 字。</p>}
        <label>
          公开介绍
          <textarea
            maxLength={400}
            value={draft.intro}
            onChange={(e) => update("intro", e.target.value)}
          />
        </label>
        {feedback}
        <button className="major" disabled={desk.busy || !ok}>
          {fresh ? "创建档案" : "保存档案"}
        </button>
      </form>
    </Modal>
  );
}

export function Profiles({
  desk,
  data,
  selected,
  done,
}: {
  desk: HomeDesk;
  data: Row;
  selected: string;
  done: Done;
}) {
  const [form, open] = useState<{ row: Row; photo?: boolean }>(),
    [q, set] = useState("");
  const editable = desk.role !== "vet";
  const visible = (data.items as Row[])
    .filter((r) =>
      [r.name, r.id, r.habitat, r.breed, species(r.species), ...r.tags]
        .join(" ")
        .toLowerCase()
        .includes(q.trim().toLowerCase()),
    )
    .sort((a, b) => Number(b.id === selected) - Number(a.id === selected));
  const house = (r: Row) =>
    data.habitats.find((h: Row) => h.id === r.habitat)?.name ?? r.habitat;
  const close = () => open(undefined);
  return (
    <>
      <div className="pane stack">
        <div className="flow between">
          <h2>全部住户 · {data.items.length}</h2>
          {editable ? (
            <button className="major" onClick={() => open({ row: {} })}>
              新增住户
            </button>
          ) : (
            <span className="pill neutral">兽医只读</span>
          )}
        </div>
        <label>
          查找住户
          <input
            type="search"
            value={q}
            onChange={(e) => set(e.target.value)}
            placeholder="名字、编号、物种或性格标签"
          />
        </label>
        {desk.go && (
          <div className="flow res-links">
            <button onClick={() => desk.go?.("小屋与设备")}>小屋与设备</button>
            <button onClick={() => desk.go?.("离园管理")}>离园管理</button>
          </div>
        )}
      </div>
      {!visible.length && q && <p className="empty">没有匹配的住户。</p>}
      <div className="res-grid">
        {visible.map((r) => (
          <article key={r.id} className="pane stack res-profile">
            <div className="flow">
              <Avatar desk={desk} row={r} />
              <div className="stack tight stretch">
                <h2>{r.name}</h2>
                <small>
                  {species(r.species)} · {sexLabels[r.sex]} · {age(r)}
                </small>
                <Residence row={r} />
              </div>
            </div>
            <Fields
              entries={[
                ["所属小屋", house(r)],
                ["住户编号", r.id],
                ["入园日期", r.arrival ?? "待登记"],
              ]}
            />
            {desk.go && r.health !== "departed" && (
              <div className="flow res-links">
                <button onClick={() => desk.go?.("小屋与设备", "pet:" + r.id)}>
                  查看所在小屋与设备
                </button>
                {desk.role !== "operations" && r.health !== "away" && (
                  <button onClick={() => desk.go?.("今日照护", r.id)}>
                    {desk.role === "vet" ? "查看病例" : "巡检记录与填报"}
                  </button>
                )}
              </div>
            )}
            {!!r.tags.length && (
              <div className="flow">
                {r.tags.map((t: string) => (
                  <span className="pill neutral" key={t}>
                    {t}
                  </span>
                ))}
              </div>
            )}
            <details>
              <summary>档案详情</summary>
              <div className="stack">
                <Fields
                  entries={[
                    ["品种", r.breed || "待登记"],
                    ["来源", r.origin || "待登记"],
                    [
                      r.birthday ? "已确认生日" : "估计出生日期",
                      r.birthday || r.birthday_est || "待登记",
                    ],
                  ]}
                />
                <p className="copy">{r.intro || "暂未填写介绍"}</p>
              </div>
            </details>
            {editable && r.health !== "departed" && (
              <div className="flow actions">
                <button className="major" onClick={() => open({ row: r })}>
                  编辑档案
                </button>
                <button onClick={() => open({ row: r, photo: true })}>
                  管理头像
                </button>
              </div>
            )}
            {editable && r.health === "departed" && r.photo_id && (
              <button onClick={() => open({ row: r, photo: true })}>
                撤回头像
              </button>
            )}
            {desk.role !== "operations" && desk.go && (
              <div className="flow actions">
                <button onClick={() => desk.go?.("健康记录", r.id)}>
                  查看健康记录
                </button>
                <button onClick={() => desk.go?.("福利管理", r.id)}>
                  查看福利管理
                </button>
              </div>
            )}
          </article>
        ))}
      </div>
      {form &&
        (form.photo ? (
          <Photo desk={desk} row={form.row} close={close} done={done} />
        ) : (
          <Edit
            desk={desk}
            row={form.row}
            data={data}
            close={close}
            done={done}
          />
        ))}
    </>
  );
}
