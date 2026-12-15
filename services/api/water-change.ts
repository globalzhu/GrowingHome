import type { Express } from "express";
import {
  waterReport,
  type WaterSettings,
  type WaterState,
  type WaterRun,
} from "../../packages/contracts/water-change";
import {
  DAY,
  day,
  Failure,
  deny,
  equal,
  log,
  nonce,
  ok,
  sha,
  uuid,
  type Context,
  type Runtime,
} from "./base";
import type { SQL, Store } from "./db";
import { unitWater } from "./unit-live";

// A queue entry is not permission to pump. The controller makes the last
// decision from live inputs. A lost reply costs one cycle; never resend it.
const freshMs = 7000,
  cooldown = 15 * 60000;
const defaults: WaterSettings = {
  commissioned: false,
  scheduled: false,
  days: 2,
  time: "10:00",
  drainSec: 60,
  fillSec: 60,
};
type Controller = {
  kit_id: string;
  asset: string;
  revision: number;
  key_hash: string;
  settings: WaterSettings;
  next_ms: number | null;
  observed_ms: number;
  enabled: boolean;
  state: WaterState | null;
  stop_pending: boolean;
  installed: boolean;
  last_sent: number | null;
};
type Pending = WaterRun & {
  boot: string;
  revision: number;
  sent: number | null;
};

const selectUnit = `select w.*, w.observed_ms::float8 observed_ms, w.next_ms::float8 next_ms,
  (select max(sent_ms)::float8 from gh_water_runs where kit_id=w.kit_id) last_sent
  from gh_water_change w where w.kit_id=$1 and w.asset is not null`;
const runFields = `id,source,status,reason,elapsed_ms as "elapsedMs",
  created_ms::float8 as at, updated_ms::float8 as updated`;
const running = (s: WaterState) =>
  ["drain", "settle", "fill"].includes(s.phase);
const locked = (s: WaterState) => s.phase === "locked" || s.phase === "fault";
function hazardous(s: WaterState) {
  return (
    s.tankHigh ||
    s.freshLow ||
    s.wasteHigh ||
    s.leak1 ||
    s.leak2 ||
    (s.highWet && !s.lowWet) ||
    !!s.fault
  );
}
function online(unit: Controller, now: number) {
  return (
    !!unit.state &&
    unit.observed_ms <= now + 1500 &&
    unit.observed_ms > now - freshMs
  );
}
function permitted(u: Controller) {
  return u.settings.commissioned && u.installed && u.enabled && !u.stop_pending;
}
function ready(u: Controller, now: number) {
  const s = u.state;
  return (
    permitted(u) &&
    online(u, now) &&
    !!s &&
    (s.phase === "idle" || s.phase === "done") &&
    s.ready &&
    s.lowWet &&
    s.highWet &&
    !hazardous(s) &&
    !s.drain &&
    !s.fill &&
    (u.last_sent === null || now - u.last_sent >= cooldown)
  );
}
// Match the current kit, not an asset label cached at pairing time.
async function eligible(sql: SQL, kit: string, now: number) {
  const [k] = await sql("select data from gh_unit_kits where id=$1", [kit]);
  if (!k) deny(404, "UNIT");
  const used = k.data.parts
    .filter((p: { role: string }) => p.role === "use")
    .map((p: { asset: string }) => p.asset);
  const rows = await sql(
    `select id,data from equipment_assets where plan_id='GH-003'
    and id=any($1::text[]) and data#>>'{inventory,in_stock}'='true'
    and data#>>'{inventory,condition}'='normal'
    and data->>'state' not in ('disabled','retired','returned','maintenance')
    and not exists (select 1 from gh_keeper_rechecks r where r.asset_id=equipment_assets.id)
    order by id`,
    [used],
  );
  const active =
    k.data.phase === "active" &&
    ["water", "aquatic", "fish"].includes(k.data.profile);
  return {
    assets: rows.map((r) => String(r.id)),
    installed: (asset: string) =>
      active &&
      rows.some(
        (a) =>
          a.id === asset &&
          a.data.state === "installed" &&
          ![a.data.calibration_due, a.data.maintenance_due].some(
            (d) => d && d <= day(now),
          ),
      ),
  };
}
async function currentRun(sql: SQL, kit: string) {
  const [run] = await sql<Pending>(
    `select ${runFields},boot,revision,sent_ms::float8 sent
    from gh_water_runs where kit_id=$1 and status in ('queued','sent','running')`,
    [kit],
  );
  return run;
}
function nextTime(now: number, time: string) {
  const [hour, minute] = time.split(":").map(Number);
  const today = Math.floor((now + 8 * 3600000) / DAY) * DAY;
  const candidate = today + ((hour - 8) * 60 + minute) * 60000;
  return candidate > now ? candidate : candidate + DAY;
}
async function save(sql: SQL, u: Controller) {
  await sql(
    `update gh_water_change set state=$2,observed_ms=$3,enabled=$4,settings=$5,
      revision=$6,next_ms=$7,stop_pending=$8 where kit_id=$1`,
    [
      u.kit_id,
      u.state && JSON.stringify(u.state),
      u.observed_ms,
      u.enabled,
      JSON.stringify(u.settings),
      u.revision,
      u.next_ms,
      u.stop_pending,
    ],
  );
}
function suspend(u: Controller) {
  if (u.settings.scheduled || u.settings.commissioned) {
    u.settings = { ...u.settings, scheduled: false, commissioned: false };
    u.next_ms = null;
    u.revision++;
  }
}
async function record(
  sql: SQL,
  u: Controller,
  now: number,
  id: string,
  source: WaterRun["source"],
  reason: string | null = null,
) {
  await sql(
    `insert into gh_water_runs(id,kit_id,source,boot,revision,created_ms,updated_ms,status,reason)
    values($1,$2,$3,$4,$5,$6,$6,$7,$8)`,
    [
      id,
      u.kit_id,
      source,
      u.state!.boot,
      u.revision,
      now,
      reason ? "skipped" : "queued",
      reason,
    ],
  );
}
async function result(
  sql: SQL,
  id: string,
  now: number,
  status: WaterRun["status"],
  reason: string | null,
  elapsed?: number,
) {
  await sql(
    `update gh_water_runs set updated_ms=$2,status=$3,reason=$4,
    elapsed_ms=coalesce($5,elapsed_ms),sent_ms=case when $3='sent' then $2 else sent_ms end
    where id=$1`,
    [id, now, status, reason, elapsed ?? null],
  );
}
function display(r: WaterRun, u: Controller, now: number): WaterRun {
  if (r.status === "queued" && now - r.at >= freshMs)
    return { ...r, status: "cancelled", reason: "expired" };
  if (
    ["sent", "running"].includes(r.status) &&
    (!online(u, now) || now - r.updated >= freshMs)
  )
    return { ...r, status: "unknown", reason: "offline" };
  return r;
}

export async function waterAdmin(op: string, c: Context, origin?: string) {
  if (!op.startsWith("unitWater")) return;
  if (c.staff?.actor !== "admin") deny(403, "FORBIDDEN");
  const { sql, now, body } = c,
    kit = c.params.id;
  const [u] = await sql<Controller>(selectUnit, [kit]);
  const check = await eligible(sql, kit, now);
  if (u) u.installed = check.installed(u.asset);
  if (op === "unitWaterRead") {
    if (!u) return { assets: check.assets, unit: null };
    const history = await sql<WaterRun>(
      `select ${runFields} from gh_water_runs
        where kit_id=$1 order by created_ms desc, id desc limit 20`,
      [kit],
    );
    return {
      assets: check.assets,
      unit: {
        asset: u.asset,
        revision: u.revision,
        installed: u.installed,
        observed: u.observed_ms,
        enabled: u.enabled,
        state: u.state,
        water: await unitWater(sql, kit, now),
        online: online(u, now),
        stopPending: u.stop_pending,
        canStart: ready(u, now) && !(await currentRun(sql, kit)),
        settings: u.settings,
        nextAt: u.next_ms,
        history: history.map((r) => display(r, u, now)),
      },
    };
  }
  if (op === "unitWaterPair") {
    if (body.revision !== (u?.revision ?? 0)) deny(409, "WATER_STALE");
    if (!check.assets.includes(body.asset)) deny(409, "WATER_INSTALLATION");
    if (
      (
        await sql(
          "select 1 from gh_water_change where asset=$1 and kit_id<>$2",
          [body.asset, kit],
        )
      ).length
    )
      deny(409, "WATER_CONFLICT");
    const run = u && (await currentRun(sql, kit));
    if (u && online(u, now) && (run || (u.state && running(u.state))))
      deny(409, "WATER_BUSY");
    if (run)
      await result(
        sql,
        run.id,
        now,
        run.sent === null ? "cancelled" : "unknown",
        "repaired",
      );
    const key = nonce();
    const [paired] = await sql(
      `insert into gh_water_change(kit_id,asset,revision,key_hash,settings)
      values($1,$2,$3,$4,$5) on conflict(kit_id) do update set
      asset=excluded.asset,revision=gh_water_change.revision+1,key_hash=excluded.key_hash,
      settings=excluded.settings,observed_ms=0,state=null,next_ms=null,enabled=false,stop_pending=false
      returning revision`,
      [kit, body.asset, body.revision + 1, sha(key), JSON.stringify(defaults)],
    );
    return {
      key,
      revision: paired.revision,
      endpoint: (origin ?? "") + "/app/v1/water-change/" + kit,
    };
  }
  if (!u) deny(409, "WATER_INSTALLATION");
  const run = await currentRun(sql, kit);
  if (op === "unitWaterUnpair") {
    if (body.revision !== u.revision) deny(409, "WATER_STALE");
    if (
      online(u, now) &&
      (run || !u.state || !locked(u.state) || u.state.drain || u.state.fill)
    )
      deny(409, "WATER_BUSY");
    if (run)
      await result(
        sql,
        run.id,
        now,
        run.sent === null ? "cancelled" : "unknown",
        "unpaired",
      );
    // Keep the last version and the run ledger so that stale browser tabs
    // cannot apply pre-transfer settings after the next pairing.
    await sql(
      `update gh_water_change set asset=null, key_hash='', revision=revision+1,
      settings=$2, next_ms=null, observed_ms=0, state=null, enabled=false, stop_pending=false
      where kit_id=$1`,
      [kit, JSON.stringify(defaults)],
    );
    return ok;
  }
  if (op === "unitWaterStop") {
    if (run?.status === "queued")
      await result(sql, run.id, now, "cancelled", "stopped");
    // Keep the stop latched until an actual off/locked report arrives.
    u.stop_pending = true;
    u.settings = { ...u.settings, scheduled: false, commissioned: false };
    u.next_ms = null;
    u.revision++;
    await save(sql, u);
    return ok;
  }
  if (op === "unitWaterStart") {
    const [prior] = await sql(
      "select kit_id,boot,revision,source from gh_water_runs where id=$1",
      [body.request],
    );
    if (prior) {
      if (
        prior.kit_id !== kit ||
        prior.boot !== body.boot ||
        prior.revision !== body.revision ||
        prior.source !== "manual"
      )
        deny(409, "WATER_CONFLICT");
      return ok;
    }
  }
  if (body.revision !== u.revision) deny(409, "WATER_STALE");
  if (run || (u.state && running(u.state))) deny(409, "WATER_BUSY");
  if (op === "unitWaterSave") {
    const settings: WaterSettings = body.settings;
    if (settings.commissioned && !u.installed) deny(409, "WATER_INSTALLATION");
    if (
      settings.commissioned &&
      (u.stop_pending ||
        !online(u, now) ||
        !u.enabled ||
        !u.state ||
        hazardous(u.state) ||
        locked(u.state))
    )
      deny(409, "WATER_NOT_READY");
    if (settings.scheduled && !settings.commissioned)
      deny(409, "WATER_UNVERIFIED");
    const keepNext =
      u.settings.scheduled &&
      settings.time === u.settings.time &&
      settings.days === u.settings.days;
    u.next_ms = settings.scheduled
      ? keepNext
        ? u.next_ms
        : nextTime(now, settings.time)
      : null;
    u.settings = settings;
    u.revision++;
    await save(sql, u);
    return ok;
  }
  if (op === "unitWaterStart") {
    if (!u.installed) deny(409, "WATER_INSTALLATION");
    if (!u.settings.commissioned) deny(409, "WATER_UNVERIFIED");
    if (!online(u, now) || u.state?.boot !== body.boot)
      deny(409, "WATER_STALE");
    if (!ready(u, now)) deny(409, "WATER_NOT_READY");
    await record(sql, u, now, body.request, "manual");
    return ok;
  }
}

// A scheduled attempt belongs to its slot. The first fresh report in the
// current slot decides whether to send it or skip it. Never backfill a gap.
async function due(
  sql: SQL,
  u: Controller,
  now: number,
  continuous: boolean,
  busy: boolean,
) {
  if (!u.settings.scheduled || !u.next_ms || u.next_ms > now) return;
  const at = u.next_ms,
    interval = u.settings.days * DAY;
  u.next_ms = at + (1 + Math.floor((now - at) / interval)) * interval;
  const reason =
    !continuous || now - at >= freshMs
      ? "offline"
      : busy
        ? "busy"
        : !ready(u, now)
          ? "not_ready"
          : null;
  await record(sql, u, now, uuid(), "schedule", reason);
}

async function reconcile(
  sql: SQL,
  u: Controller,
  r: Pending,
  now: number,
  continuous: boolean,
) {
  const s = u.state!;
  if (r.status === "queued") {
    if (
      !continuous ||
      now - r.at >= freshMs ||
      r.boot !== s.boot ||
      r.revision !== u.revision ||
      !ready(u, now)
    )
      await result(sql, r.id, now, "cancelled", "expired");
    return;
  }
  const matches = s.boot === r.boot && s.run === r.id;
  if (matches && !s.drain && !s.fill && (s.phase === "done" || locked(s))) {
    const status =
      s.phase === "done" && !hazardous(s) && s.lowWet && s.highWet
        ? "done"
        : s.fault === "stopped"
          ? "stopped"
          : s.phase === "fault"
            ? "fault"
            : "unknown";
    await result(
      sql,
      r.id,
      now,
      status,
      s.fault ?? (status === "done" ? null : "interrupted"),
      s.elapsedMs,
    );
    if (status !== "done") suspend(u);
    return;
  }
  // An accepted start must be visible in subsequent heartbeats. A late
  // acknowledgement cannot authorize a retry, even if another boot is healthy.
  if (!matches || !running(s)) {
    if (
      r.status === "sent" &&
      continuous &&
      !u.stop_pending &&
      !locked(s) &&
      !running(s) &&
      now - r.updated < freshMs
    )
      return;
    await result(sql, r.id, now, "unknown", "unconfirmed");
    u.stop_pending = true;
    suspend(u);
    return;
  }
  const limit = (u.settings.drainSec + u.settings.fillSec + 8) * 1000;
  if (
    !continuous ||
    !permitted(u) ||
    hazardous(s) ||
    s.elapsedMs > limit ||
    now - r.sent! > limit ||
    s.elapsedMs < r.elapsedMs
  ) {
    u.stop_pending = true;
    suspend(u);
  }
  await result(
    sql,
    r.id,
    now,
    "running",
    u.stop_pending ? "stopping" : null,
    s.elapsedMs,
  );
}

export async function waterPoll(
  sql: SQL,
  kit: string,
  authorization: string | undefined,
  body: unknown,
  now: number,
) {
  const token = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(authorization ?? "")?.[1];
  if (!token) deny(401, "UNAUTHORIZED");
  const [u] = await sql<Controller>(selectUnit, [kit]);
  if (!u || !equal(u.key_hash, sha(token))) deny(401, "UNAUTHORIZED");
  const parsed = waterReport.safeParse(body);
  if (!parsed.success) deny(422, "INVALID_INPUT");
  const { at, enabled, state: s } = parsed.data;
  if (
    at <= u.observed_ms ||
    at < now - 4000 ||
    at > now + 1500 ||
    (u.state?.boot === s.boot && s.seq <= u.state.seq)
  )
    deny(409, "WATER_STALE");
  const continuous = online(u, now) && u.state?.boot === s.boot;
  const prev = u.state;
  u.installed = (await eligible(sql, kit, now)).installed(u.asset);
  u.state = s;
  u.observed_ms = at;
  u.enabled = enabled;
  const pending = await currentRun(sql, kit);
  const off = !s.drain && !s.fill;
  const incoherent =
    (s.drain && s.phase !== "drain") ||
    (s.fill && s.phase !== "fill") ||
    (running(s) &&
      (!s.run || !pending || pending.sent === null || pending.id !== s.run));
  if (incoherent || (running(s) && (hazardous(s) || !permitted(u))))
    u.stop_pending = true;

  await due(sql, u, now, continuous, !!pending);
  if (
    (!continuous && prev) ||
    !enabled ||
    !u.installed ||
    locked(s) ||
    hazardous(s) ||
    u.stop_pending
  )
    suspend(u);
  if (pending) await reconcile(sql, u, pending, now, continuous);
  if (locked(s) && off) u.stop_pending = false;
  if (prev?.fault !== s.fault && s.fault)
    await log(
      sql,
      "controller",
      "water_fault",
      kit,
      { fault: s.fault, run: s.run },
      now,
    );
  await save(sql, u);

  const echo = { boot: s.boot, seq: s.seq };
  if (u.stop_pending) return { ...echo, op: "stop" };
  const queued = await currentRun(sql, kit);
  if (queued?.status === "queued") {
    if (
      !continuous ||
      !ready(u, now) ||
      queued.boot !== s.boot ||
      queued.revision !== u.revision
    ) {
      await result(sql, queued.id, now, "cancelled", "not_ready");
    } else {
      await result(sql, queued.id, now, "sent", null);
      return {
        ...echo,
        op: "start",
        run: queued.id,
        drainSec: u.settings.drainSec,
        fillSec: u.settings.fillSec,
      };
    }
  }
  return { ...echo, op: "heartbeat" };
}

export function mountWaterChange(app: Express, db: Store, env: Runtime) {
  app.put("/app/v1/water-change/:id", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      if (req.headersDistinct.authorization?.length !== 1)
        deny(401, "UNAUTHORIZED");
      const reply = await db.tx((sql) =>
        waterPoll(
          sql,
          req.params.id,
          req.headers.authorization,
          req.body,
          env.now(),
        ),
      );
      res.json(reply);
    } catch (e) {
      const failure = e instanceof Failure ? e : new Failure(500, "INTERNAL");
      res.status(failure.status).json({ error: { code: failure.code } });
    }
  });
}
