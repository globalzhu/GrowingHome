import type { Row, SQL } from "./db";

export async function environmentLocked(
  sql: SQL,
  habitat: string,
): Promise<boolean> {
  const [active] = await sql(
    "select 1 from environment_locks where habitat_id=$1 and (leak or low_water or interlock) limit 1",
    [habitat],
  );
  return !!active;
}

export async function environmentLocks(sql: SQL, habitat: string) {
  return sql(
    `select device_id,gateway_id,habitat_id,at_ms::float8,leak,low_water,interlock
     from environment_locks where habitat_id=$1 and (leak or low_water or interlock)
     order by gateway_id,device_id`,
    [habitat],
  );
}

// Called after signature, version, schema and per-topic replay checks. Alarms
// may assert any individual veto. Only a strictly newer, complete online sample
// from the *same* bound sensor may clear it. A tie always favours the alarm.
export async function observeEnvironment(
  sql: SQL,
  gateway: string,
  habitat: string,
  device: string,
  at: number,
  flags: Row,
  complete: boolean,
) {
  if (
    complete &&
    ![flags.leak, flags.low_water, flags.interlock].every(
      (x) => typeof x === "boolean",
    )
  )
    return;
  const values = [
    flags.leak === true,
    flags.low_water === true,
    flags.interlock === true,
  ];
  if (!complete && !values.includes(true)) return;
  await sql(
    `insert into environment_locks as old(habitat_id,gateway_id,device_id,at_ms,leak,low_water,interlock)
    select d.habitat_id,d.gateway_id,d.id,$4,$5,$6,$7 from devices d
      join gateways g on g.id=d.gateway_id and g.habitat_id=d.habitat_id
    where d.gateway_id=$1 and d.habitat_id=$2 and d.id=$3 and d.type='sensor' and d.capabilities ? 'env.read'
    on conflict(habitat_id,gateway_id,device_id) do update set at_ms=excluded.at_ms,
      leak=excluded.leak or (old.leak and (not $8 or excluded.at_ms=old.at_ms)),
      low_water=excluded.low_water or (old.low_water and (not $8 or excluded.at_ms=old.at_ms)),
      interlock=excluded.interlock or (old.interlock and (not $8 or excluded.at_ms=old.at_ms))
    where excluded.at_ms>=old.at_ms`,
    [gateway, habitat, device, at, ...values, complete],
  );
}
