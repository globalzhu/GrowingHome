import { processFieldReceipts } from "./field-receipts";
import { stayTick } from "../api/stay-data";
import { handleSnackWait } from "../api/feeding-wait";
import { expireRetail } from "../api/retail";
import { refreshWeight } from "../api/welfare-admin";
import { financeTick } from "../api/finance";
import { dispatchFleet } from "./fleet";
import { canDispense, recordDispense } from "../api/hopper";
import { dispatchAnniversaries } from "../api/anniversaries";
import { dispatchPolls } from "../api/polls";
import { dispatchNotifications } from "../api/notifications";
import { recordGrowth } from "../api/growth";
import { publishDiaries } from "../api/family";
import { advance } from "../api/interactions";
import { expireAccounts } from "../api/auth";
import { DAY, Runtime, day, one, notice, uuid, log } from "../api/base";
import { createJob, refund } from "../api/orders";
import type { SQL, Store, Row } from "../api/db";
import { decision, seed } from "../api/welfare";
import type { Dispatch } from "./gateway";
export type Clip = (
  id: string,
  sponsors: string[],
  pet: string,
  source?: string,
) => Promise<{ kind: string; media: Record<string, string> }>;
export class Worker {
  private running = false;
  private collecting = false;
  private seeded = "";
  constructor(
    private db: Store,
    private env: Runtime,
    private dispatch: Dispatch,
    private clip: Clip,
  ) {}
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const now = await this.db.tx(async (sql) => {
        const now = this.env.now();
        await expireAccounts(sql, now);
        await stayTick(sql, now);
        for (const p of await sql(
          "select * from pets where id in (select pet from controls where state in ('active','queued'))",
        ))
          await advance(sql, p, now, !!this.env.fleet);
        if (this.seeded !== day(now)) {
          await seed(sql, now);
          for (const row of await sql(
            "select id from pets where health<>'departed' and policy->>'weight_min_g' is not null",
          ))
            await refreshWeight(sql, row.id, now);
        }
        await financeTick(sql, this.env, now);
        await sql(
          "update orders set state='cancelled',cancel_reason='expired' where state='pending' and created_ms<=$1",
          [now - 900000],
        );
        await expireRetail(sql, now);
        await sql("update cards set state='cancelled' where state='active'");
        const due = await sql(
          `select s.*,m.preparation from slots s join feeding_slot_access a on a.id=s.id and a.can_dispatch left join meal_preparations m on s.id=m.slot
           where s.kind='meal' and s.pet not in(select id from pets where health='departed')
           and (s.due_ms >= $1 or exists(select 1 from orders o where o.slot=s.id and o.state='paid'))
           and s.due_ms <= case when m.slot is null then $2::bigint else $3::bigint end
           and not exists(select 1 from jobs where jobs.slot=s.id)`,
          [now - 1800000, now + 120000, now + 1800000],
        );
        for (const s of due) {
          const os = await sql(
            "select * from orders where slot=$1 and state='paid'",
            [s.id],
          );
          const job = await createJob(sql, s, Number(s.due_ms), now, os);
          if (s.preparation || Number(s.due_ms) < now - 1800000)
            await sql(
              "update jobs set state='manual',cause=$2 where id=$1 and state='scheduled'",
              [
                job,
                s.preparation ? "planned-" + s.preparation : "missed-window",
              ],
            );
        }
        return now;
      });
      this.seeded = day(now);
      // Serialize the short simulated device action with emergency stops and refunds.
      // Durable command IDs let a retry recover a committed edge acknowledgement.
      await this.db.tx(async (sql) => {
        const jobs = await sql(
          `select j.* from jobs j join slots s on s.id=j.slot
           where (j.state in ('scheduled','retrying','waiting_pet','queued') and j.due_ms<=$1)
              or (j.state='manual' and (case when s.kind='meal' then s.due_ms else greatest(j.created_ms,s.due_ms,coalesce(j.deferred_until_ms,0)) end)<=$2)
           order by j.due_ms,j.id limit 16`,
          [now, now - DAY],
        );
        for (const j of jobs) {
          // One gateway response can reconcile several cached meals. Never
          // evaluate an already settled row from the initial list a second time.
          if (
            this.env.fleet &&
            (await one(sql, "select state from jobs where id=$1", [j.id]))
              .state !== j.state
          )
            continue;
          const p = await one(sql, "select * from pets where id=$1", [j.pet]),
            s = await one(sql, "select * from slots where id=$1", [j.slot]);
          const os = await sql(
            "select o.* from job_orders jo join orders o on o.id=jo.order_id where jo.job=$1 and o.state='paid'",
            [j.id],
          );
          const finish = async (reason: string) => {
            for (const o of os) await refund(sql, o, now, reason);
            await sql("update jobs set state='refunded',cause=$1 where id=$2", [
              reason,
              j.id,
            ]);
          };
          const age =
            now -
            (s.kind === "meal"
              ? Number(s.due_ms)
              : Math.max(
                  Number(j.created_ms),
                  Number(s.due_ms),
                  Number(j.deferred_until_ms ?? 0),
                ));
          if (age >= DAY) {
            await finish(
              j.state === "manual" ? "manual-timeout" : "fulfilment-timeout",
            );
            continue;
          }
          if (j.state === "manual") continue;
          // A retry from a previous day must not consume the next service day’s budget.
          if (s.kind === "meal" && s.day < day(now)) {
            await finish("meal-day-expired");
            continue;
          }
          const reason = await decision(sql, p, s, now, "worker", "dispatch");
          if (await handleSnackWait(sql, now, j, p, s, os, reason)) continue;
          if (
            reason === "PET_UNAVAILABLE" ||
            reason === "MEAL_SLOT_FULL" ||
            reason === "PRODUCT_RESTRICTED"
          ) {
            await finish(reason);
            continue;
          }
          if (reason === "WAITING_PET" && age >= 1800000) {
            await finish(reason);
            continue;
          }
          if (
            reason === "HABITAT_MAINTENANCE" ||
            reason === "COOLDOWN" ||
            reason === "QUIET_HOURS" ||
            reason === "WAITING_PET" ||
            reason === "STREAM_OFFLINE"
          ) {
            await sql(
              "update jobs set state=$1,due_ms=$2,cause=$3 where id=$4",
              [
                reason === "WAITING_PET" ? "waiting_pet" : "queued",
                now + 2000,
                reason,
                j.id,
              ],
            );
            continue;
          }
          if (!reason && !(await canDispense(sql, j.id, now))) {
            await sql(
              "update jobs set state='manual',cause='hopper-empty' where id=$1",
              [j.id],
            );
            continue;
          }
          let ack: {
            status: string;
            cause?: string;
            units?: number;
            grams?: number;
          } = {
            status: "rejected",
            cause: reason ?? undefined,
          };
          if (!reason) {
            await sql(
              "insert into event_outbox(channel,kind,detail,ts) values($1,'feeding.started',$2,$3)",
              [
                "habitat:" + p.habitat,
                JSON.stringify({ pet: p.id, kind: s.kind }),
                now,
              ],
            );
            try {
              ack = this.env.fleet
                ? await dispatchFleet(sql, this.env, j, p, s)
                : (await sql("select from aquatic_guarded where habitat_id=$1", [p.habitat])).length
                  ? {status:"uncertain",cause:"aquatic-gateway-required"}
                  : await this.dispatch(j, p, s, now);
            } catch {
              ack = { status: "retry", cause: "transport-timeout" };
            }
          }
          // A reconnect may carry the original offline meal in the same batch as this ACK.
          if (
            this.env.fleet &&
            (await one(sql, "select state from jobs where id=$1", [j.id]))
              .state === "served"
          )
            continue;
          if (
            ack.status === "served" &&
            (ack.units !== 1 || (s.grams != null && ack.grams !== s.grams))
          ) {
            // An ambiguous acknowledgement is never an instruction to dispense again.
            ack = { status: "uncertain", cause: "verification" };
          }
          if (ack.status === "served" && ack.units === 1) {
            await sql(
              "insert into event_outbox(channel,kind,detail,ts) values($1,'feeding.finished',$2,$3)",
              [
                "habitat:" + p.habitat,
                JSON.stringify({ pet: p.id, kind: s.kind }),
                now,
              ],
            );
            await sql(
              "update jobs set state='served',served_ms=$1 where id=$2",
              [now, j.id],
            );
            await sql("insert into ledger values($1,$2,'served',1,$3)", [
              uuid(),
              j.id,
              now,
            ]);
            await recordDispense(sql, j.id, now);
            for (const o of os) {
              await sql("update orders set state='served' where id=$1", [o.id]);
            }
          } else {
            const manual =
              ack.status === "uncertain" ||
              ack.cause === "transport-timeout" ||
              j.attempts >= 2;
            if (
              manual &&
              s.kind === "meal" &&
              (ack.status === "uncertain" ||
                ack.cause === "transport-timeout" ||
                (
                  await sql(
                    "select 1 from offline_meal_plans where slot=$1 and expires_ms>=$2",
                    [s.id, Number(s.due_ms) - 2000],
                  )
                ).length)
            )
              await sql(
                "insert into care_verifications(job,opened_ms,reason) values($1,$2,$3) on conflict do nothing",
                [j.id, now, ack.cause ?? "verification"],
              );
            await sql(
              "update jobs set state=$1,due_ms=$2,attempts=attempts+1,cause=$3 where id=$4",
              [
                manual ? "manual" : "retrying",
                now + 3000,
                ack.cause ?? "verification",
                j.id,
              ],
            );
          }
        }
      });
      // A verified portion earns credit even if rendering is interrupted.
      // Replaying a receipt or importing past orders cannot create credit.
      await this.db.tx(async (sql) => {
        if (this.env.local)
          await sql(`insert into meal_execution_provenance(job,source,execution_ref,recorded_ms)
          select j.id,'simulator',j.id,j.served_ms from jobs j join ledger l on l.job=j.id and l.units=1 and l.kind='served'
          where j.state='served' and j.served_ms is not null and not exists(select 1 from farm_verified_residents v where v.pet=j.pet) and not exists(select 1 from receipts r where r.job=j.id)
          on conflict do nothing`);
        for (const w of await sql(
          `select j.id,j.pet,j.served_ms,w.user_id from meal_witnesses w join users u on u.id=w.user_id
          join jobs j on j.slot=w.slot and j.state='served' join ledger l on l.job=j.id and l.kind='served' and l.units=1
          join slots s on s.id=j.slot and s.pet=j.pet and s.kind='meal'
          where w.joined_ms<=j.served_ms and j.served_ms<=$1 and l.ts<=$1 and u.deletion_ms is null
          and not exists(select 1 from customer_bans b where b.user_id=u.id)
          and not exists(select 1 from bond_events e where e.user_id=w.user_id and e.kind='treat' and e.ref=j.id)
          and not exists(select 1 from job_orders jo join bond_events old on old.kind='treat' and old.ref=jo.order_id and old.user_id=w.user_id where jo.job=j.id)
          and not exists(select 1 from job_orders jo join celebrations c on c.order_id=jo.order_id and c.user_id=w.user_id where jo.job=j.id)
          order by j.served_ms,j.id,w.user_id limit 200`,
          [now],
        ))
          await recordGrowth(sql, w.user_id, w.pet, "treat", now, w.id);
      });
      // Field decoding has its own queue. A slow camera must not delay care.
      if (!this.env.local && this.env.fieldReceipts && !this.collecting) {
        this.collecting = true;
        void processFieldReceipts(this.db, this.env)
          .catch(() => console.error("Field receipt intake unavailable"))
          .finally(() => {
            this.collecting = false;
          });
      }
      const clipJobs = !this.env.local
        ? []
        : await this.db.tx((sql) =>
            sql(
              "select j.*,exists(select 1 from manual_proofs mp where mp.job=j.id) private_proof from jobs j where state='served' and not exists(select 1 from farm_verified_residents v where v.pet=j.pet) and exists(select 1 from ledger l where l.job=j.id and l.units=1 and l.kind='served') and not exists(select 1 from receipts r where r.job=j.id) order by served_ms limit 4",
            ),
          );
      for (const j of clipJobs) {
        let clip;
        try {
          // A private on-site verification recording never goes to the public encoder.
          clip = j.private_proof
            ? {
                kind: "snapshot",
                media: { image: "poster-" + j.pet + ".png" } as Record<
                  string,
                  string
                >,
              }
            : await this.clip(j.id, ["GrowingHome"], j.pet);
        } catch {
          await this.db.tx((sql) =>
            sql("update jobs set clip_attempts=clip_attempts+1 where id=$1", [
              j.id,
            ]),
          );
          if (j.clip_attempts < 3) continue;
          clip = {
            kind: "snapshot",
            media: { image: "poster-" + j.pet + ".png" },
          };
        }
        await this.db.tx(async (sql) => {
          const r = await sql(
            "insert into receipts values($1,$2,$3,$4,$5) on conflict(job) do nothing returning id",
            [
              uuid(),
              j.id,
              clip.kind,
              JSON.stringify(clip.media),
              JSON.stringify(["GrowingHome"]),
            ],
          );
          if (
            r.length &&
            this.env.local &&
            clip.kind === "video" &&
            clip.media.landscape
          )
            await sql(
              "insert into receipt_provenance(receipt,job,source,media_ref,recorded_ms) values($1,$2,'simulator',$3,$4) on conflict do nothing",
              [r[0].id, j.id, clip.media.landscape, now],
            );
          if (r.length)
            for (const u of await sql(
              `select u.id from users u join meal_witnesses w on w.user_id=u.id
              where u.deletion_ms is null and w.slot=$1 and w.joined_ms<=$2
              and not exists(select 1 from customer_bans b where b.user_id=u.id)`,
              [j.slot, j.served_ms],
            ))
              await notice(sql, u.id, "receipt.ready", r[0].id, now, j.pet);
        });
      }
      await publishDiaries(this.db, this.env, this.env.now());
      await this.db.tx((sql) => dispatchAnniversaries(sql, this.env.now()));
      await this.db.tx((sql) => dispatchPolls(sql, this.env.now()));
      await this.db.tx((sql) => dispatchNotifications(sql, this.env.now()));
    } finally {
      this.running = false;
    }
  }
}
