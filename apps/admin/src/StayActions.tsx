import React, { useEffect, useState } from "react";
import {
  Modal,
  Result,
  useRead,
  stamp,
  money,
  type Desk,
} from "./SupportCommon";
import { useChange, species, labels } from "./ResidentCommon";
export type Fees = {
  transport_minor: number;
  insurance_minor: number;
  food_minor: number;
  deposit_minor: number;
  total_minor: number;
};
export type Access = {
  enabled: boolean;
  agreement: boolean;
  transport: boolean;
  accident: boolean;
  liability: boolean;
  rabbit_cases: boolean;
  hotline: string;
};
export type Pet = {
  id: string;
  name: string;
  species: string;
  health: string;
  approved: boolean;
  monthly_limit: number;
  adult: boolean;
  stable: boolean;
  individual: boolean;
};
export type Stay = {
  id: string;
  name: string;
  pet: string;
  state:
    | "submitted"
    | "approved"
    | "ready"
    | "away"
    | "returned"
    | "completed"
    | "declined";
  created_ms: number;
  starts_ms: number | null;
  ends_ms: number | null;
  departure_ms: number | null;
  returned_ms: number | null;
  reviewed_ms: number | null;
  nights: number;
  fees: Fees;
  paid_minor: number;
  refunded_minor: number;
  agreement_version: string;
  accepted_ms: number | null;
  questionnaire: {
    home: "house" | "apartment" | "other";
    other_pets: boolean;
    children: boolean;
    secure: boolean;
    separate: boolean;
    supervision: boolean;
  } | null;
  household: boolean;
  video: boolean;
  accident: boolean;
  liability: boolean;
  reason: string | null;
  hotline: string | null;
  collar: "online" | "offline" | "unknown";
  collar_ms: number | null;
  overdue: boolean;
  missing_checkin: boolean;
  checkin_due_ms: number | null;
  can_depart: boolean;
  legacy: boolean;
  checkins: {
    id: string;
    day: string;
    created_ms: number;
    body: string;
    has_photo: boolean;
  }[];
};
export type Action =
  | { kind: "access"; access: Access }
  | { kind: "identity" }
  | { kind: "vet"; pet: Pet }
  | { kind: "contact" | "photo"; id: string }
  | {
      kind:
        "approve" | "decline" | "away" | "returned" | "completed" | "collar";
      stay: Stay;
    };
type Props = { desk: Desk; close: () => void; done: (message: string) => void };
const errors = {
  STAY_ACCESS_REQUIRED: "请先核对协议、运输、双险与全天热线。",
  VET_CLEARANCE_REQUIRED: "请先由兽医完成个体评估并核对物种开放条件。",
  STAY_CONFLICT: "住户已有时间重叠的小住，请刷新后核对。",
  STAY_COOLDOWN: "与上次小住间隔不足 14 天。",
  STAY_MONTHLY_LIMIT: "已达到该住户的小住频率上限。",
  STAY_NOT_READY: "尚未完成审核与付款，请刷新后核对。",
  STAY_NOT_AWAY: "当前住户不在小住中，请刷新后核对。",
  STAY_HANDOFF_WINDOW: "未到送达时间或已错过交接窗口。",
  GUARDIAN_REQUIRED: "申请人的认养时间或亲密度未达要求。",
  IDENTITY_REQUIRED: "需先完成实名核验。",
  ADULT_REQUIRED: "申请人需年满 18 岁。",
  PET_UNAVAILABLE: "住户当前状态不适合外出，请联系兽医。",
  FEATURE_CLOSED: "小住尚未开放，仍可跟进已外出的住户。",
  INVALID_TRANSITION: "申请状态已更新，请刷新后核对。",
  STAY_CONTACT_UNAVAILABLE: "当前无法查看接送资料，请刷新后核对申请状态。",
  STAY_IN_PROGRESS: "还有正在进行的小住，请先核对跟进状态。",
  RATE_LIMITED: "操作过于频繁，请稍后重试。",
};
const titles = {
  access: "小住开放条件",
  identity: "会员实名核验",
  vet: "兽医个体评估",
  contact: "上门接送资料",
  photo: "私密打卡照片",
  approve: "审核家庭与保险",
  decline: "拒绝小住申请",
  away: "确认上门送达",
  returned: "确认上门接回",
  completed: "核对归还并结案",
  collar: "更新定位项圈",
};
export function stayReason(reason: string) {
  const reasons: Record<string, string> = {
    ...errors,
    STAY_HANDOFF_WINDOW: "已错过预定接送时段。",
    MEMBER_CANCELLED: "会员主动取消。",
    ADOPTION_ENDED: "原认养关系已解除。",
    ACCOUNT_DELETION: "账号正在注销。",
    ACCOUNT_BANNED: "账号已停用。",
  };
  return Object.hasOwn(reasons, reason)
    ? reasons[reason]
    : /^[A-Z_]+$/.test(reason)
      ? "小住条件发生变化，申请已结束。"
      : reason;
}
function Tick({
  name,
  children,
  initial = false,
}: {
  name: string;
  children: React.ReactNode;
  initial?: boolean;
}) {
  return (
    <label className="tick">
      <input type="checkbox" name={name} defaultChecked={initial} />
      {children}
    </label>
  );
}
export function FeeFacts({ fees }: { fees: Fees }) {
  return (
    <dl className="stay-facts">
      {[
        ["上门接送", fees.transport_minor],
        ["保险", fees.insurance_minor],
        ["口粮包", fees.food_minor],
        ["可退押金", fees.deposit_minor],
      ].map(([name, fee]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{money(Number(fee))}</dd>
        </div>
      ))}
    </dl>
  );
}
function PrivateView({
  kind,
  id,
  close,
  desk,
}: { kind: "contact" | "photo"; id: string } & Pick<Props, "close" | "desk">) {
  const source = useRead(
    desk,
    kind === "contact" ? "stayContact" : "staffStayPhoto",
    {},
    id,
  );
  useEffect(() => {
    const hide = () => {
      if (document.hidden) close();
    };
    const timer = setTimeout(close, 60000);
    window.addEventListener("pagehide", close);
    document.addEventListener("visibilitychange", hide);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", close);
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);
  return (
    <>
      <p className="note attn">
        仅限本次照护使用。查看会留痕，离开页面或 60 秒后自动隐藏。
      </p>
      <Result source={source}>
        {kind === "contact" ? (
          <dl className="stack panel-part">
            <div>
              <dt>接送地址</dt>
              <dd>{source.data?.address}</dd>
            </div>
            <div>
              <dt>联系人电话</dt>
              <dd>{source.data?.phone}</dd>
            </div>
          </dl>
        ) : (
          source.data?.image && (
            <img
              className="stay-photo"
              alt="会员本次提交的打卡照片"
              draggable={false}
              src={"data:image/jpeg;base64," + source.data.image}
            />
          )
        )}
      </Result>
    </>
  );
}
function Household({ row }: { row: Stay }) {
  const q = row.questionnaire;
  return (
    <>
      {q && (
        <dl className="stay-facts">
          <div>
            <dt>住房</dt>
            <dd>
              {{ house: "独立住宅", apartment: "公寓", other: "其他" }[q.home]}
            </dd>
          </div>
          <div>
            <dt>其他宠物</dt>
            <dd>{q.other_pets ? "有" : "无"}</dd>
          </div>
          <div>
            <dt>儿童</dt>
            <dd>{q.children ? "有" : "无"}</dd>
          </div>
          <div>
            <dt>防逃措施</dt>
            <dd>{q.secure ? "已确认" : "待确认"}</dd>
          </div>
          <div>
            <dt>独立空间</dt>
            <dd>{q.separate ? "已确认" : "待确认"}</dd>
          </div>
          <div>
            <dt>全程看护</dt>
            <dd>{q.supervision ? "已确认" : "待确认"}</dd>
          </div>
        </dl>
      )}
      <small>
        协议 {row.agreement_version} · 确认于 {stamp(row.accepted_ms)}
      </small>
      <Tick name="household">已核对问卷，家庭环境适合本次小住</Tick>
      <Tick name="video">已完成视频看房并核对安全条件</Tick>
      <div className="split">
        <label>
          宠物意外险保单号
          <input name="accident_policy" required maxLength={80} />
        </label>
        <label>
          第三者责任险保单号
          <input name="liability_policy" required maxLength={80} />
        </label>
      </div>
      <small>请填写两份模拟保单的编号，勿录入真实证件号码。</small>
    </>
  );
}
type Edit = Exclude<Action, { kind: "contact" | "photo" }>;
function Form({ desk, done, action }: Props & { action: Edit }) {
  const kind = action.kind;
  const row = "stay" in action ? action.stay : null;
  const pet = "pet" in action ? action.pet : null;
  const access = "access" in action ? action.access : null;
  const [positive, allow] = useState(pet?.approved ?? true);
  const [filled, mark] = useState(false);
  const [fieldError, fail] = useState("");
  const title = titles[kind];
  const { save, feedback } = useChange(
    desk,
    () =>
      done(
        kind === "access"
          ? positive
            ? "已保存开放条件，模拟小住已开放。"
            : "已关闭新申请，请继续跟进已外出的住户。"
          : kind === "identity"
            ? positive
              ? "已登记实名核验通过。"
              : "已撤销实名核验。"
            : kind === "vet"
              ? "已保存 " + pet?.name + " 的小住评估。"
              : kind === "approve"
                ? "审核通过，等待会员在 App 内确认费用。"
                : kind === "decline"
                  ? "申请已拒绝，已付费用按原路退回。"
                  : kind === "away"
                    ? "已登记上门送达，请跟进打卡与项圈状态。"
                    : kind === "returned"
                      ? "已登记接回，请完成归还检查。"
                      : kind === "completed"
                        ? "已核对归还并结案。"
                        : "已登记项圈状态。",
      ),
    errors,
  );
  const needsCase = pet?.species === "cat" || pet?.species === "rabbit";
  function ready(form: HTMLFormElement) {
    const data = new FormData(form);
    const required: string[] =
      kind === "access"
        ? positive
          ? ["agreement", "transport", "accident", "liability", "confirm"]
          : ["confirm"]
        : kind === "vet" && positive
          ? ["adult", "stable", ...(needsCase ? ["individual"] : []), "confirm"]
          : kind === "approve"
            ? ["household", "video"]
            : kind === "away"
              ? ["home_visit", "verified", "collar_online"]
              : kind === "returned"
                ? ["home_visit", "verified"]
                : ["confirm"];
    // The native form enforces filled text fields. Always recheck confirmations
    // on submission, including a submission triggered from the keyboard.
    return required.every((k) => data.has(k));
  }
  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    if (!ready(form)) return;
    const data = new FormData(form);
    const val = (k: string) => String(data.get(k) ?? "").trim();
    const yes = (k: string) => data.has(k);
    fail("");
    if (access) {
      save("stayAccess", {
        enabled: positive,
        agreement: yes("agreement"),
        transport: yes("transport"),
        accident: yes("accident"),
        liability: yes("liability"),
        rabbit_cases: yes("rabbit_cases"),
        hotline: val("hotline"),
      });
    } else if (pet) {
      save(
        "vetStay",
        {
          approved: positive,
          adult: yes("adult"),
          stable: yes("stable"),
          individual: yes("individual"),
          monthly_limit: positive ? Number(val("limit")) : 0,
        },
        pet.id,
      );
    } else if (kind === "identity") {
      const member = val("user");
      if (
        !member ||
        member === "." ||
        member === ".." ||
        /[/?#\\]/.test(member)
      ) {
        fail("请填写会员在 App 内出示的有效用户编号。");
        return;
      }
      if (
        !positive &&
        !window.confirm(
          "确认撤销该会员的实名核验？所有尚未出发的小住申请都会取消，已付费用将全额退款。此操作无法自动恢复。",
        )
      )
        return;
      save("identityCheck", { verified: positive }, member);
    } else if (row) {
      if (kind === "approve") {
        const accident = val("accident_policy"),
          liability = val("liability_policy");
        if (!accident || !liability) {
          fail("请填写两项保障的保单编号。");
          return;
        }
        save(
          "reviewStay",
          {
            decision: "approved",
            household: true,
            video: true,
            accident_policy: accident,
            liability_policy: liability,
          },
          row.id,
        );
      } else if (kind === "decline")
        save(
          "reviewStay",
          { decision: "declined", reason: val("reason") },
          row.id,
        );
      else if (kind === "collar")
        save("stayCollar", { collar: val("collar") }, row.id);
      else if (row.legacy) save("moveApplication", { state: kind }, row.id);
      else
        save(
          "handoffStay",
          kind === "completed"
            ? { state: kind, welfare_checked: true }
            : {
                state: kind,
                home_visit: true,
                verified: true,
                ...(kind === "away" ? { collar_online: true } : {}),
              },
          row.id,
        );
    }
  }
  const setMode = (flag: boolean) => {
    allow(flag);
    mark(false);
    fail("");
  };
  const destructive =
    kind === "decline" ||
    (["identity", "access", "vet"].includes(kind) && !positive);
  return (
    <form
      className="stack"
      autoComplete="off"
      onSubmit={submit}
      onChange={(e) =>
        mark(ready(e.currentTarget) && e.currentTarget.checkValidity())
      }
    >
      {row && (
        <div className="stack tight panel-part">
          <strong>
            {row.name} · 申请尾号 {row.id.slice(-8)}
          </strong>
          <small>
            {row.legacy
              ? "旧版申请"
              : stamp(row.starts_ms) + " · " + row.nights + " 晚"}
          </small>
          {row.ends_ms && <small>预计接回 {stamp(row.ends_ms)}</small>}
        </div>
      )}
      {access && (
        <>
          <p className="note attn">
            仅在本地演示环境模拟流程。不得填写真实热线号码，演示标识无法拨打。
          </p>
          <label>
            开放状态
            <select
              value={positive ? "on" : "off"}
              onChange={(e) => setMode(e.target.value === "on")}
            >
              <option value="on">开放模拟小住</option>
              <option value="off">关闭新申请</option>
            </select>
          </label>
          <Tick name="agreement" initial={access.agreement}>
            书面协议已落实
          </Tick>
          <Tick name="transport" initial={access.transport}>
            已核对当地运输与检疫要求
          </Tick>
          <Tick name="accident" initial={access.accident}>
            宠物意外险已落实
          </Tick>
          <Tick name="liability" initial={access.liability}>
            第三者责任险已落实
          </Tick>
          <label>
            24 小时热线演示标识
            <input
              name="hotline"
              maxLength={48}
              required={positive}
              placeholder="DEMO-24H"
              defaultValue={access.hotline}
            />
          </label>
          <Tick name="rabbit_cases" initial={access.rabbit_cases}>
            允许兽医为兔单独评估小住资格
          </Tick>
          {positive && access.rabbit_cases && (
            <small>
              关闭兔个案评估会撤销兔小住资格，未出发申请将取消并退款。
            </small>
          )}
          {!positive && (
            <p className="note attn">
              关闭会取消所有未出发申请并全额退款。已出发的住户仍需接回并检查。
            </p>
          )}
          <Tick key={String(positive)} name="confirm">
            {positive
              ? "已核实以上保障，确认开放模拟小住"
              : "确认停止接受新申请"}
          </Tick>
        </>
      )}
      {pet && (
        <>
          <strong>
            {pet.name} · {species(pet.species)} ·{" "}
            {labels[pet.health] ?? "状态待核实"}
          </strong>
          <label>
            评估结论
            <select
              value={positive ? "allow" : "block"}
              onChange={(e) => setMode(e.target.value === "allow")}
            >
              <option value="block">不允许小住</option>
              <option value="allow">允许小住</option>
            </select>
          </label>
          {positive && (
            <>
              <Tick name="adult" initial={pet.adult}>
                已确认成年且健康
              </Tick>
              <Tick name="stable" initial={pet.stable}>
                性格稳定，适合短期家庭照护
              </Tick>
              {needsCase && (
                <Tick name="individual" initial={pet.individual}>
                  已完成该住户的个案评估
                </Tick>
              )}
              <label>
                每月最多次数
                <select name="limit" defaultValue={pet.monthly_limit || 1}>
                  <option value="1">1 次</option>
                  <option value="2">2 次</option>
                </select>
              </label>
              <small>
                两次小住至少间隔 14 天。可根据住户状态调低频率或停止小住。
              </small>
            </>
          )}
          {pet.approved && (
            <p className="note attn">
              停用或调低频率后，不再符合条件的未出发申请将被取消并全额退款。
            </p>
          )}
          <Tick key={String(positive)} name="confirm">
            已核对 {pet.name} 的评估结论
          </Tick>
        </>
      )}
      {kind === "identity" && (
        <>
          <p className="note">
            请当面核对会员展示的用户编号及有效身份证明。无需上传证件或填写姓名。
          </p>
          <label>
            会员用户编号
            <input
              name="user"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={180}
              required
            />
          </label>
          <label>
            核验结果
            <select
              value={positive ? "yes" : "no"}
              onChange={(e) => setMode(e.target.value === "yes")}
            >
              <option value="yes">核验通过</option>
              <option value="no">撤销核验</option>
            </select>
          </label>
          {!positive && (
            <p className="note attn">
              撤销后，该会员尚未出发的小住会被取消并全额退款。
            </p>
          )}
          <Tick name="confirm" key={String(positive)}>
            {positive
              ? "已核对本人身份与用户编号一致"
              : "已核对编号，确认撤销实名核验"}
          </Tick>
        </>
      )}
      {kind === "approve" && row && <Household row={row} />}
      {kind === "decline" && row && (
        <>
          {row.paid_minor > 0 && (
            <p className="note attn">
              将退回本次全部已付费用 {money(row.paid_minor)}，含押金。
            </p>
          )}
          <label>
            给申请人的说明
            <textarea
              name="reason"
              required
              maxLength={200}
              placeholder="简述原因，请勿包含个人信息。"
            />
          </label>
          <Tick name="confirm">确认拒绝申请并通知会员</Tick>
        </>
      )}
      {(kind === "away" || kind === "returned") && (
        <>
          <Tick name="home_visit">
            工作人员已上门{kind === "away" ? "送达" : "接回"}，未使用快递
          </Tick>
          <Tick name="verified">已核对住户、家庭与交接情况</Tick>
          {kind === "away" && (
            <Tick name="collar_online">已佩戴定位项圈并确认在线</Tick>
          )}
          {kind === "returned" && (
            <p className="note">
              接回后请核对住户状态。如需恢复互动，由兽医在福利管理中确认。
            </p>
          )}
        </>
      )}
      {kind === "completed" && (
        <Tick name="confirm">已完成归还后的健康与福利检查</Tick>
      )}
      {kind === "collar" && (
        <>
          <label>
            最新项圈状态
            <select name="collar" defaultValue="" required>
              <option disabled value="">
                请选择
              </option>
              <option value="online">在线</option>
              <option value="offline">离线</option>
            </select>
          </label>
          <Tick name="confirm">已核实设备反馈并记录最新状态</Tick>
        </>
      )}
      {fieldError && (
        <p className="note bad" role="alert">
          {fieldError}
        </p>
      )}
      {feedback}
      <button
        className={destructive ? "danger" : "major"}
        disabled={!filled || desk.busy}
      >
        {kind === "access"
          ? "保存开放条件"
          : kind === "vet"
            ? "保存评估"
            : kind === "identity"
              ? positive
                ? "保存核验结果"
                : "撤销实名核验"
              : kind === "approve"
                ? "通过审核"
                : kind === "decline"
                  ? "确认拒绝"
                  : kind === "collar"
                    ? "确认更新"
                    : title}
      </button>
    </form>
  );
}
export function StayAction({ action, ...props }: Props & { action: Action }) {
  return (
    <Modal
      title={titles[action.kind]}
      busy={props.desk.busy}
      close={props.close}
    >
      {"id" in action ? (
        <PrivateView
          kind={action.kind}
          id={action.id}
          desk={props.desk}
          close={props.close}
        />
      ) : (
        <Form {...props} action={action} />
      )}
    </Modal>
  );
}
