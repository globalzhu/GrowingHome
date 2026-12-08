import { DAY } from "./base";
import { mealWindow } from "./care-meals";
import type { SQL } from "./db";

// This is an internal projection of authenticated receiveFleet writes. The
// caller supplies its independent field-gateway allowlist, never a device's
// own claim of origin. Do not infer execution from a clip or from membership.
export async function recordFieldExecutions(
  sql: SQL,
  now: number,
  trustedGateways: readonly string[],
): Promise<void> {
  if (!trustedGateways.length || !Number.isSafeInteger(now) || now < 0) return;
  await sql(
    `insert into meal_execution_provenance(job,source,execution_ref,recorded_ms)
  select j.id,'field',c.id,$1
    from device_commands c
    join jobs j on j.id=c.source_id and j.id=c.id and j.state='served'
    join slots s on s.id=j.slot and s.id=j.id and s.pet=j.pet and s.kind='meal'
    join pets p on p.id=j.pet
    join farm_verified_residents v on v.pet=p.id and v.habitat_id=p.habitat and v.verified_ms<=j.served_ms
    join farm_animals a on a.pet=p.id and a.recorded_ms<=j.served_ms and a.started_ms<=j.served_ms
    join farm_batches b on b.id=a.batch_id and b.mode='real' and b.recorded_ms<=j.served_ms
    join gateways g on g.id=c.gateway_id and g.habitat_id=v.habitat_id
    join devices d on d.id=c.device_id and d.gateway_id=g.id and d.habitat_id=g.habitat_id and d.type='feeder'
    join ledger l on l.job=j.id and l.kind='served' and l.units=1 and l.ts=j.served_ms
    join hopper_dispenses h on h.job=j.id and h.pet=j.pet and h.ts=j.served_ms and h.grams=s.grams
    join fleet_offsets f on f.gateway_id=g.id and f.seq>0 and f.ts_ms>=c.ack_ms
      and f.topic='gh/'||g.site_id||'/'||g.id||'/'||d.id||
        case when c.result @> '{"offline":true}' then '/event' else '/ack' end
   where c.gateway_id=any($2::text[]) and c.source='job' and c.capability='feed.dispense'
     and d.capabilities ? 'feed.dispense' and c.status='served' and c.version between 1 and g.ack_version
     and c.ack_ms<= $1 and j.served_ms<=$1 and j.served_ms>=s.due_ms and not s.retired
     and s.grams between 1 and 200 and s.day=to_char(to_timestamp(j.served_ms/1000.0) at time zone 'UTC','YYYY-MM-DD')
     and (a.ended_ms is null or j.served_ms<a.ended_ms)
     and (p.health<>'departed' or exists(select 1 from resident_departures x where x.pet=p.id and x.departed_ms>j.served_ms))
     and not exists(select 1 from meal_execution_provenance x where x.job=j.id)
     and not exists(select 1 from receipt_provenance x where x.job=j.id and x.source='simulator')
     and not exists(select 1 from manual_proofs x where x.job=j.id)
     and not exists(select 1 from meal_preparations x where x.slot=s.id)
     and not exists(select 1 from care_verifications x where x.job=j.id and x.result is not null)
     and not exists(select 1 from jobs x where x.slot=s.id and x.id<>j.id and x.state='served')
     and (
       (c.result=jsonb_build_object('units',1,'grams',s.grams)
        and coalesce(j.cause,'') not in ('manual-evidence','offline-meal')
        and coalesce(j.cause,'') not like 'planned-%'
        and j.created_ms<=j.served_ms and j.due_ms<=j.served_ms
        and c.created_ms between j.served_ms and j.served_ms+60000
        and c.ack_ms>=c.created_ms and c.ack_ms<c.expires_ms and c.expires_ms<=c.created_ms+15000
        and not exists(select 1 from offline_meal_reports r where r.command_id=c.id and r.reason='served'))
       or
       (c.result=jsonb_build_object('units',1,'grams',s.grams,'offline',true)
        and j.cause='offline-meal' and j.served_ms<s.due_ms+$3
        and exists(select 1 from offline_meal_reports r where r.command_id=c.id and r.device_id=d.id
          and r.reason='served' and r.served_ms=j.served_ms and r.received_ms between j.served_ms and $1
          and r.received_ms-j.served_ms<$4 and c.ack_ms between greatest(j.served_ms,r.received_ms-60000) and r.received_ms+2000)
        and exists(select 1 from offline_meal_plans m where m.slot=s.id and m.device_id=d.id and m.gateway_id=g.id
          and m.version between 1 and c.version and m.grams=s.grams and m.issued_ms<=s.due_ms
          -- Renewals coalesce into one interval around the same due time.
          -- Each signed lease is at most 48h, not their combined envelope.
          and m.expires_ms>j.served_ms and s.due_ms-m.issued_ms<$5
          and m.expires_ms-s.due_ms<=$5))
     )
  on conflict do nothing`,
    [now, [...trustedGateways], mealWindow, 3 * DAY, 2 * DAY],
  );
}
