import { z } from "zod";
import { setOutlet } from "../../packages/contracts/unit-power";
import { deny, sign, sha, log, type Context } from "./base";
import type { SQL, Row } from "./db";
import { activeProfiles } from "./trial-people";
import { publishedUnitCamera } from "./unit-live";
import { runDue, settleRuns, suspend } from "./keeper-routine";
import { adminFeeder, feederMonitor, feederStatus, pairFeeder } from "./unit-feeder";

export const labels = ["加热器", "氧气泵", "照明灯"];
const plans = ["GH-039", "GH-027", "GH-044", "GH-045"];
const freshMs = 15_000;
const units = `select p.*, k.data->'unit'->>'name' as name, k.data as kit_data
 from gh_unit_power p join gh_unit_kits k on k.id=p.kit_id`;

export async function installed(sql: SQL, p: Row, automation = false) {
  if (p.kit_data.phase === "paused") return false;
  const ids = [p.strip, ...p.assets];
  if (ids.length !== 4 || new Set(ids).size !== 4) return false;
  const assets = await sql(
    "select id,plan_id,data from equipment_assets where id=any($1::text[])",
    [ids],
  );
  // Full binding, location, installed state and fresh authenticated reports are
  // still mandatory. A missing historic inventory entry is not a device fault.
  if (automation && (await sql(
    "select 1 from gh_keeper_rechecks where asset_id=any($1::text[]) limit 1",
    [ids],
  )).length) return false;
  return ids.every((id, i) => {
    const a = assets.find((row) => row.id === id);
    const location = i
      ? ` · 排插 ${p.strip} · 插孔 ${i} · 涂鸦 ${p.device} / switch_${i}`
      : ` · 涂鸦 CT3AM · ${p.device}`;
    return (
      a?.plan_id === plans[i] &&
      a.data.state === "installed" &&
      (!automation || ["normal", "unchecked"].includes(a.data.inventory?.condition ?? "unchecked")) &&
      a.data.inventory?.in_stock !== false &&
      a.data.inventory?.condition !== "fault" &&
      a.data.location === p.name + location &&
      p.kit_data.parts.some(
        (part: Row) => part.role === "use" && part.asset === id,
      )
    );
  });
}
async function status(sql: SQL, p: Row, now: number) {
  const current =
    Number(p.observed_ms) > now - freshMs && (await installed(sql, p));
  const [latest] = await sql(
    `select id,case when expires_ms<=$2 and status in ('sent','queued')
    then 'unknown' else status end as status from gh_unit_switch_requests where kit_id=$1 order by created_ms desc limit 1`,
    [p.kit_id, now],
  );
  return {
    kit: p.kit_id,
    name: p.name,
    adopter: p.adopter,
    observed: Number(p.observed_ms),
    outlets: labels.map((label, i) => ({
      outlet: i + 1,
      label,
      on: current ? (p.states?.[i] ?? null) : null,
      canStart: Boolean(current && (i !== 0 || p.heat_ready)),
    })),
    latest: latest ?? null,
  };
}
async function enqueue(
  sql: SQL,
  p: Row,
  actor: string,
  now: number,
  input: z.infer<typeof setOutlet>,
) {
  const [old] = await sql("select * from gh_unit_switch_requests where id=$1", [
    input.request,
  ]);
  if (old) {
    if (
      old.actor !== actor ||
      old.kit_id !== p.kit_id ||
      old.outlet !== input.outlet ||
      old.desired !== input.on
    )
      deny(409, "CONFLICT");
    return {
      id: old.id,
      status:
        old.expires_ms <= now && ["queued", "sent"].includes(old.status)
          ? "unknown"
          : old.status,
    };
  }
  if (
    input.expected === input.on ||
    !(await installed(sql, p)) ||
    p.observed_ms <= now - freshMs ||
    p.states?.[input.outlet - 1] !== input.expected
  )
    deny(409, "POWER_STALE");
  if (input.outlet === 1 && input.on && !p.heat_ready)
    deny(409, "HEATER_INTERLOCK");
  if (
    (
      await sql(
        "select 1 from gh_unit_switch_requests where kit_id=$1 and status in ('queued','sent') and expires_ms>$2",
        [p.kit_id, now],
      )
    ).length
  )
    deny(409, "POWER_BUSY");
  await sql(
    `insert into gh_unit_switch_requests(id,kit_id,actor,outlet,desired,created_ms,expires_ms,status)
    values($1,$2,$3,$4,$5,$6,$7,'queued')`,
    [input.request, p.kit_id, actor, input.outlet, input.on, now, now + 12000],
  );
  return { id: input.request, status: "queued" };
}
export async function powerAdmin(op: string, c: Context) {
  if (!op.startsWith("unitPower")) return;
  if (c.staff?.actor !== "admin") deny(403, "FORBIDDEN");
  const kit = c.params.id;
  if (op === "unitPowerFeederAction") return adminFeeder(c);
  if (op === "unitPowerFeederPair") return pairFeeder(c);
  const [p] = await c.sql(units + " where p.kit_id=$1", [kit]);
  if (op === "unitPowerRead") {
    const before = z.uuid().toLowerCase().optional().safeParse(c.query.feederBefore);
    if (!before.success) deny(422, "INVALID_QUERY");
    return {
      unit: p ? await status(c.sql, p, c.now) : null,
      feeder: await feederStatus(c.sql, kit, c.now, before.data),
    };
  }
  if (op === "unitPowerPair") {
    if (
      (
        await c.sql("select 1 from gh_unit_feeder where device=$1", [
          c.body.device,
        ])
      ).length
    )
      deny(409, "ALREADY_PAIRED");
    const [k] = await c.sql("select data from gh_unit_kits where id=$1", [kit]);
    if (
      !k ||
      !(await installed(c.sql, {
        ...c.body,
        kit_data: k.data,
        name: k.data.unit.name,
      }))
    )
      deny(409, "INSTALLATION");
    const key = Buffer.from(
      sign(
        c.env.secret,
        JSON.stringify([
          "power-edge-v1",
          kit,
          c.body.strip,
          c.body.device,
          c.body.assets,
        ]),
      ),
      "hex",
    ).toString("base64url");
    if (p) {
      if (p.key_hash !== sha(key)) deny(409, "ALREADY_PAIRED");
      return { key };
    }
    await c.sql(
      "insert into gh_unit_power(kit_id,strip,device,assets,key_hash) values($1,$2,$3,$4,$5)",
      [
        kit,
        c.body.strip,
        c.body.device,
        JSON.stringify(c.body.assets),
        sha(key),
      ],
    );
    await log(
      c.sql,
      "admin",
      "unit_power_pair",
      kit,
      { strip: c.body.strip },
      c.now,
    );
    return { key };
  }
  if (!p) deny(404, "UNIT");
  if (op === "unitPowerAdopt") {
    if (p.adopter !== c.body.previous) deny(409, "CONFLICT");
    if (
      c.body.adopter &&
      !(
        await c.sql(`select id from (${activeProfiles}) m where id=$1`, [
          c.body.adopter,
        ])
      ).length
    )
      deny(422, "MEMBER_UNAVAILABLE");
    if (p.adopter !== c.body.adopter) await suspend(c.sql, kit, c.now);
    await c.sql("update gh_unit_power set adopter=$2 where kit_id=$1", [
      kit,
      c.body.adopter,
    ]);
    await c.sql(
      "update gh_unit_switch_requests set status='cancelled' where kit_id=$1 and status='queued'",
      [kit],
    );
    await log(
      c.sql,
      "admin",
      "unit_power_adopt",
      kit,
      { previous: p.adopter, adopter: c.body.adopter },
      c.now,
    );
    return { ok: true };
  }
  return enqueue(c.sql, p, "admin", c.now, setOutlet.parse(c.body));
}
const liveScope = z.strictObject({
  pet: z.string().regex(/^[a-zA-Z0-9-]{1,40}$/),
  channel: z.uuid(),
  feeder: z.literal("ms").optional(),
});
export async function memberPower(
  sql: SQL,
  uid: string,
  now: number,
  body?: unknown,
  query: Record<string, unknown> = {},
) {
  // A room may share a camera with several pets. Scope both reads and
  // commands to its current publication in addition to the operator grant.
  // Older clients have no room query and retain the account-wide endpoint.
  const room = Object.keys(query).length ? liveScope.parse(query) : null;
  const granted = units + ` join (${activeProfiles}) m on m.id=p.adopter`;
  const rows = room
    ? await sql(
        granted +
          ` join (${publishedUnitCamera}) l on l.kit_id=p.kit_id
           where m.user_id=$2 and l.channel=$3`,
        [room.pet, uid, room.channel],
      )
    : await sql(granted + " where m.user_id=$1 order by p.kit_id", [uid]);
  if (body === undefined)
    return {
      ...(room && { channel: room.channel }),
      units: await Promise.all(
        rows.map(async (p) => {
          const unit = await status(sql, p, now);
          // Only expose telemetry to the operator in this published room.
          // Never include the physical asset or Tuya identifier on mobile.
          const feeder = room && (await feederMonitor(sql, p.kit_id, now));
          // Older iPhones decode seconds as Int. Preserve the strip and
          // emergency stop while withholding a plan they cannot represent.
          if (feeder && feeder.control.plan?.seconds === 0.5 && !room?.feeder) {
            feeder.control.plan = null;
            feeder.control.canFeed = false;
            feeder.control.reason = "请更新懒阳窝以使用半秒喂食";
          }
          return {
            ...unit,
            ...(feeder && {
              feeder: { observed: feeder.observed, on: feeder.on, control: feeder.control },
            }),
          };
        }),
      ),
    };
  const { kit, ...command } = setOutlet.extend({ kit: z.uuid() }).parse(body);
  const p = rows.find((row) => row.kit_id === kit);
  if (!p) deny(403, "FORBIDDEN");
  return enqueue(sql, p, uid, now, command);
}
const poll = z.strictObject({
  device: z.string().max(64),
  at: z.int(),
  states: z.tuple([z.boolean(), z.boolean(), z.boolean()]),
  heatReady: z.boolean(),
  receipt: z
    .strictObject({
      id: z.uuid(),
      status: z.enum(["confirmed", "unknown", "blocked"]),
    })
    .optional(),
});
export async function edgePoll(
  sql: SQL,
  auth: string | undefined,
  body: unknown,
  now: number,
) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(auth ?? "")?.[1];
  if (!token) deny(401, "EDGE_KEY");
  const [p] = await sql(units + " where p.key_hash=$1", [sha(token)]);
  if (!p) deny(401, "EDGE_KEY");
  const v = poll.parse(body);
  if (v.device !== p.device || !(await installed(sql, p)))
    deny(403, "INSTALLATION");
  if (v.at <= Number(p.observed_ms) || v.at < now - 8000 || v.at > now + 2000)
    deny(409, "POWER_STALE");
  await sql(
    "update gh_unit_power set observed_ms=$2,states=$3,heat_ready=$4 where kit_id=$1",
    [p.kit_id, v.at, JSON.stringify(v.states), v.heatReady],
  );
  if (v.receipt)
    await sql(
      `update gh_unit_switch_requests set status=case when $3='confirmed'
    and desired <> ($4::jsonb->>(outlet-1))::boolean then 'unknown' else $3 end
    where kit_id=$1 and id=$2 and status='sent'`,
      [p.kit_id, v.receipt.id, v.receipt.status, JSON.stringify(v.states)],
    );
  const [cmd] = await sql(
    `select r.* from gh_unit_switch_requests r where kit_id=$1 and status='queued' and expires_ms>$2
    and (actor='admin' or exists(select 1 from (${activeProfiles}) m where m.user_id=r.actor and m.id=$3))
    order by created_ms limit 1`,
    [p.kit_id, now, p.adopter],
  );
  await settleRuns(sql, p.kit_id, now);
  const scheduled = await runDue(sql, p.kit_id, now, v.states, Boolean(cmd), () => installed(sql, p, true));
  if (!cmd) return { command: scheduled };
  const blocked =
    cmd.desired === v.states[cmd.outlet - 1] ||
    (cmd.outlet === 1 && cmd.desired && !v.heatReady);
  await sql("update gh_unit_switch_requests set status=$2 where id=$1", [
    cmd.id,
    blocked ? "blocked" : "sent",
  ]);
  return {
    command: blocked
      ? null
      : {
          id: cmd.id,
          outlet: cmd.outlet,
          on: cmd.desired,
          expires: Number(cmd.expires_ms),
        },
  };
}
