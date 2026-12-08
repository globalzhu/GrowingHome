import { recordGrowth } from "./growth";
import { videoGrant } from "./play-media";
import {
  Context,
  day,
  DAY,
  deny,
  Failure,
  log,
  notice,
  one,
  uuid,
  ok,
} from "./base";
import type { SQL, Row } from "./db";
import type { Op } from "../../packages/contracts/registry";
import { safety } from "./welfare";
import { accessory, accessoryCommand } from "./accessory";

export async function playPet(sql: SQL, p: Row, fleet: boolean): Promise<Row> {
  return fleet
    ? { ...p, toyDevice: await accessory(sql, p.habitat, "toy.play") }
    : p;
}

export function playVeto(p: Row, now: number) {
  const danger = safety(p);
  if (danger) return danger;
  if (p.fault === "absent") return "PET_WALKED_AWAY";
  if (p.fault !== "none") return "ENVIRONMENT_UNSAFE";
  if (Number(p.interaction_pause_until) > now) return "STRESS_PAUSE";
  if (!["cat", "dog"].includes(p.species) || p.toyDevice === null)
    return "CAPABILITY_UNAVAILABLE";
  const h = new Date(now).getUTCHours(),
    { quiet_start: a, quiet_end: b } = p.policy;
  return a !== b && (a < b ? h >= a && h < b : h >= a || h < b)
    ? "QUIET_HOURS"
    : null;
}
async function budget(sql: SQL, p: Row, now: number) {
  const start = Date.parse(day(now) + "T00:00:00Z"),
    limit = Math.min(1200, p.policy.play_daily_seconds ?? 1200) * 1000;
  const [{ used }] = await sql(
    "select coalesce(sum(greatest(0,least(coalesce(ended_ms,$2),deadline_ms,$2)-greatest(started_ms,$3))),0) used from controls where pet=$1 and started_ms is not null and deadline_ms>$3",
    [p.id, now, start],
  );
  return {
    remaining: Math.max(0, limit - Number(used)),
    limit,
    midnight: start + DAY,
  };
}
async function changed(sql: SQL, p: Row, now: number) {
  await sql(
    "insert into event_outbox(channel,kind,detail,ts) values($1,'control.queue',$2,$3)",
    ["habitat:" + p.habitat, JSON.stringify({ pet: p.id }), now],
  );
}
async function end(sql: SQL, n: Row, reason: string, now: number) {
  const at = n.deadline_ms ? Math.min(Number(n.deadline_ms), now) : now;
  await sql(
    "update controls set state='ended',ended_ms=$2,end_reason=$3 where id=$1",
    [n.id, at, reason],
  );
  await notice(sql, n.user_id, "control.ended", n.id, now);
}
export async function endPlay(sql: SQL, p: Row, reason: string, now: number) {
  const seats = await sql(
    "select * from controls where pet=$1 and state in ('queued','active')",
    [p.id],
  );
  for (const s of seats) await end(sql, s, reason, now);
  if (seats.length) await changed(sql, p, now);
}
export async function advance(sql: SQL, p: Row, now: number, fleet = false) {
  if (fleet) p = await playPet(sql, p, true);
  const withdrawn = await sql(
    "select c.* from controls c join users u on u.id=c.user_id where c.pet=$1 and c.state in ('active','queued') and u.deletion_ms is not null",
    [p.id],
  );
  for (const n of withdrawn) await end(sql, n, "ACCOUNT_WITHDRAWN", now);
  if (withdrawn.length) await changed(sql, p, now);
  const veto = playVeto(p, now);
  if (veto) {
    await endPlay(sql, p, veto, now);
    return;
  }
  const [active] = await sql(
    "select * from controls where pet=$1 and state='active'",
    [p.id],
  );
  const b = await budget(sql, p, now);
  if (active) {
    if (now < Number(active.deadline_ms) && b.remaining > 0) {
      const cap = Math.min(
        Number(active.deadline_ms),
        now + b.remaining,
        Number(active.started_ms) + (p.policy.play_seat_seconds ?? 60) * 1000,
      );
      if (cap > now) {
        if (cap < Number(active.deadline_ms)) {
          await sql("update controls set deadline_ms=$2 where id=$1", [
            active.id,
            cap,
          ]);
          await changed(sql, p, now);
        }
        return;
      }
    }
    await end(
      sql,
      active,
      b.remaining === 0 ? "INTERACTION_LIMIT" : "TIME_UP",
      now,
    );
    await changed(sql, p, now);
  }
  const [q] = await sql(
    "select * from controls where pet=$1 and state='queued' order by queue_seq limit 1",
    [p.id],
  );
  if (!q) return;
  if (!b.remaining) {
    await endPlay(sql, p, "INTERACTION_LIMIT", now);
    return;
  }
  const deadline = Math.min(
    b.midnight,
    now + b.remaining,
    now + Math.min(60, p.policy.play_seat_seconds ?? 60) * 1000,
  );
  await sql(
    "update controls set state='active',started_ms=$2,deadline_ms=$3 where id=$1",
    [q.id, now, deadline],
  );
  await notice(sql, q.user_id, "control.turn", q.id, now);
  await changed(sql, p, now);
}
async function inspect(sql: SQL, p: Row, user: string, now: number) {
  const [latest] = await sql(
    "select * from controls where user_id=$1 and pet=$2 order by queue_seq desc limit 1",
    [user, p.id],
  );
  const [active] = await sql(
    "select deadline_ms from controls where pet=$1 and state='active'",
    [p.id],
  );
  const b = await budget(sql, p, now),
    unreserved = Math.max(
      0,
      b.remaining - Math.max(0, Number(active?.deadline_ms ?? now) - now),
    );
  const cool =
    Number(latest?.ended_ms ?? 0) +
    (p.policy.play_cooldown_seconds ?? 300) * 1000;
  const reason =
    playVeto(p, now) ??
    (!unreserved
      ? "INTERACTION_LIMIT"
      : latest?.state === "ended" && latest.started_ms != null && cool > now
        ? "SEAT_COOLDOWN"
        : null);
  let ahead = 0;
  if (latest?.state === "queued")
    ahead = (
      await sql(
        "select count(*)::int n from controls where pet=$1 and (state='active' or (state='queued' and queue_seq<$2))",
        [p.id, latest.queue_seq],
      )
    )[0].n;
  return {
    id: latest?.id ?? null,
    state: latest?.state ?? "idle",
    started_ms: latest?.started_ms == null ? null : Number(latest.started_ms),
    deadline_ms:
      latest?.deadline_ms == null ? null : Number(latest.deadline_ms),
    end_reason: latest?.end_reason ?? null,
    server_ms: now,
    ahead,
    available: !reason,
    unavailable_reason: reason,
    remaining_ms: b.remaining,
    daily_limit_ms: b.limit,
    retry_at:
      reason === "STRESS_PAUSE"
        ? Number(p.interaction_pause_until)
        : reason === "INTERACTION_LIMIT"
          ? b.midnight
          : reason === "SEAT_COOLDOWN"
            ? cool
            : null,
    cooldown_until: reason === "SEAT_COOLDOWN" ? cool : null,
  };
}
export async function play(op: Op, c: Context) {
  if (op === "playBudget") {
    const p = await playPet(
        c.sql,
        await one(c.sql, "select * from pets where id=$1", [c.params.id]),
        !!c.env.fleet,
      ),
      b = await budget(c.sql, p, c.now);
    const active = (
      await c.sql(
        "select deadline_ms from controls where pet=$1 and state='active'",
        [p.id],
      )
    )[0];
    const reservable = Math.max(
      0,
      b.remaining - Math.max(0, Number(active?.deadline_ms ?? c.now) - c.now),
    );
    const reason =
      playVeto(p, c.now) ?? (reservable <= 0 ? "INTERACTION_LIMIT" : null);
    return {
      daily_seconds: b.limit / 1000,
      used_seconds: Math.floor((b.limit - b.remaining) / 1000),
      available: !reason,
      reason,
      server_ms: c.now,
      retry_at:
        reason === "STRESS_PAUSE"
          ? Number(p.interaction_pause_until)
          : reason === "INTERACTION_LIMIT"
            ? b.midnight
            : null,
    };
  }
  if (!["queue", "leaveQueue", "queueState", "command"].includes(op)) return;
  const {
    sql,
    now,
    params: { id },
    body: b,
    user: u,
  } = c;
  if (op === "command") {
    const oldseat = await one(
      sql,
      "select * from controls where id=$1 and user_id=$2",
      [id, u!.id],
    );
    const p = await playPet(
      sql,
      await one(sql, "select * from pets where id=$1", [oldseat.pet]),
      !!c.env.fleet,
    );
    await advance(sql, p, now);
    const seat = await one(sql, "select * from controls where id=$1", [id]);
    const reason =
      playVeto(p, now) ?? (seat.state !== "active" ? "SEAT_EXPIRED" : null);
    await log(
      sql,
      u!.id,
      "welfare.play.command",
      p.id,
      { result: reason ?? "ALLOW", seat: id },
      now,
    );
    if (reason) throw new Failure(409, reason, {}, true);
    const [prior] = await sql("select * from toy_commands where id=$1", [
      b.command_id,
    ]);
    if (prior) {
      if (prior.session_id !== id || prior.mode !== b.mode)
        deny(409, "IDEMPOTENCY_CONFLICT");
      if (prior.ack) return prior.ack;
    }
    if (seat.last_cmd != null && now - Number(seat.last_cmd) < 1000)
      deny(429, "COMMAND_COOLDOWN", { retry_after: 1 });
    if (!c.env.toy) deny(503, "TOY_OFFLINE");
    const send = () => c.env.toy!(p, seat, b.command_id, b.mode, now);
    let ack: Row;
    if (p.toyDevice) {
      // Reserve the original seat and mode before a potentially ambiguous
      // timeout. Only the same request may retry through the signed adapter.
      if (!prior)
        await sql(
          "insert into toy_commands(id,session_id,pet,mode,ts) values($1,$2,$3,$4,$5)",
          [b.command_id, id, p.id, b.mode, now],
        );
      ack = await accessoryCommand(
        sql,
        p.toyDevice,
        b.command_id,
        now,
        Math.min(Number(seat.deadline_ms), now + 2500),
        send,
      );
      if (ack.status === "timeout")
        throw new Failure(503, "TOY_UNCONFIRMED", {}, true);
    } else {
      try {
        ack = await send();
      } catch {
        deny(503, "TOY_UNCONFIRMED");
      }
    }
    if (ack.status !== "applied")
      throw new Failure(409, ack.cause ?? "DEVICE_VETO", {}, true);
    await recordGrowth(sql, u!.id, p.id, "play", now, seat.id);
    const result = {
      id: b.command_id,
      simulation: true,
      mode: b.mode,
      position: ack.position,
    };
    await sql(
      "insert into toy_commands(id,session_id,pet,mode,ts,ack) values($1,$2,$3,$4,$5,$6) on conflict(id) do update set ack=excluded.ack",
      [b.command_id, id, p.id, b.mode, now, JSON.stringify(result)],
    );
    await sql("update controls set last_cmd=$1 where id=$2", [now, id]);
    return result;
  }
  const p = await playPet(
    sql,
    await one(sql, "select * from pets where habitat=$1", [id]),
    !!c.env.fleet,
  );
  await advance(sql, p, now);
  const state = await inspect(sql, p, u!.id, now);
  if (op === "leaveQueue") {
    if (state.state === "queued" || state.state === "active") {
      await end(
        sql,
        await one(sql, "select * from controls where id=$1", [state.id]),
        "USER_LEFT",
        now,
      );
      await changed(sql, p, now);
      await advance(sql, p, now);
    }
    return ok;
  }
  if (op === "queue" && !["active", "queued"].includes(state.state)) {
    await log(
      sql,
      u!.id,
      "welfare.play.queue",
      p.id,
      { result: state.unavailable_reason ?? "ALLOW" },
      now,
    );
    if (!state.available)
      throw new Failure(409, state.unavailable_reason!, {}, true);
    await sql(
      "insert into controls(id,user_id,pet,state,created_ms) values($1,$2,$3,'queued',$4)",
      [uuid(), u!.id, p.id, now],
    );
    await changed(sql, p, now);
    await advance(sql, p, now);
    const joined = await inspect(sql, p, u!.id, now);
    return {
      ...joined,
      camera_grant:
        joined.state === "active"
          ? videoGrant(c, joined.id, joined.deadline_ms!)
          : null,
    };
  }
  return {
    ...state,
    camera_grant:
      state.state === "active"
        ? videoGrant(c, state.id, state.deadline_ms!)
        : null,
  };
}
