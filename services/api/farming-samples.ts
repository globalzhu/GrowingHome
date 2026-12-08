import { deny, equal, sign, type Context } from "./base";
import type { Row } from "./db";

// Make the resident's origin independent of the process currently opening
// the database. A moved, verified resident needs its new room verified too.
// $1 = requested ledger mode, $2 = server time, p = pets.
export const residentOrigin = `(
  ($1='simulation' and not exists(select 1 from farm_verified_residents v where v.pet=p.id))
  or ($1='real' and exists(select 1 from farm_verified_residents v
      where v.pet=p.id and v.habitat_id=p.habitat and v.verified_ms<=$2))
)`;

// The live cache changes every few seconds. Sign the exact accepted sample
// displayed in this staff session instead of silently substituting a newer
// value. Field records must also match an immutable approved packet.
const ttl = 30 * 60_000;
const mac = (c: Context, data: string) =>
  sign(
    c.env.secret,
    JSON.stringify(["farm-observation-v1", c.staff!.token, data]),
  );

export function deviceSample(c: Context, pet: Row, d: Row) {
  const last = d.last_seen_ms == null ? null : Number(d.last_seen_ms);
  let observation_token: string | null = null;
  if (
    (c.env.local ||
      (d.trusted_field === true &&
        c.env.fieldReceipts?.gateways.includes(d.gateway_id))) &&
    c.staff!.actor !== "finance" &&
    last != null &&
    last <= c.now &&
    d.readings &&
    Object.keys(d.readings).length
  ) {
    const sample = {
      pet: pet.id,
      local: c.env.local,
      habitat: pet.habitat,
      id: d.id,
      gateway_id: d.gateway_id,
      readings: d.readings,
      last_seen_ms: last,
      issued_ms: c.now,
    };
    const data = Buffer.from(JSON.stringify(sample)).toString("base64url");
    observation_token = data + "." + mac(c, data);
  }
  return { id: d.id, type: d.type, last_seen_ms: last, observation_token };
}

export async function selectedSample(c: Context, a: Row) {
  const { sql, body: b } = c;
  if (
    !b.device_id ||
    (a.mode === "simulation") !== c.env.local ||
    !a.habitat ||
    (!c.env.local && !b.observation_token)
  )
    deny(409, "FARM_DEVICE_UNAVAILABLE");
  const [d] = await sql(
    `select d.id,d.gateway_id,d.readings,d.last_seen_ms from devices d
   join gateways g on g.id=d.gateway_id and g.habitat_id=d.habitat_id
   where d.id=$1 and d.habitat_id=$2`,
    [b.device_id, a.habitat],
  );
  if (!d) deny(409, "FARM_DEVICE_UNAVAILABLE");
  let sample = d;
  if (b.observation_token !== undefined) {
    const match = /^([a-zA-Z0-9_-]+)\.([a-f0-9]{64})$/.exec(
      b.observation_token,
    );
    if (!match || !equal(match[2], mac(c, match[1])))
      deny(409, "FARM_DEVICE_UNAVAILABLE");
    sample = JSON.parse(Buffer.from(match[1], "base64url").toString());
    if (
      sample.local !== c.env.local ||
      sample.pet !== a.pet ||
      sample.habitat !== a.habitat ||
      sample.id !== d.id ||
      sample.gateway_id !== d.gateway_id ||
      sample.issued_ms > c.now ||
      c.now - sample.issued_ms >= ttl
    )
      deny(409, "FARM_DEVICE_UNAVAILABLE");
  }
  if (
    sample.last_seen_ms == null ||
    Number(sample.last_seen_ms) < Number(a.started_ms) ||
    Number(sample.last_seen_ms) > b.at_ms ||
    !Object.keys(sample.readings).length
  )
    deny(409, "FARM_DEVICE_UNAVAILABLE");
  if (
    !c.env.local &&
    (!c.env.fieldReceipts?.gateways.includes(d.gateway_id) ||
      !(
        await sql(
          `select 1 from care_telemetry_raw r join farm_verified_residents f on f.pet=r.pet
     where r.pet=$1 and r.device=$2 and r.gateway=$3 and r.at_ms=$4 and r.readings=$5::jsonb
       and f.habitat_id=$6 and r.trusted_field and r.origin='telemetry' and r.at_ms>=f.verified_ms and r.recorded_ms<=$7`,
          [
            a.pet,
            d.id,
            d.gateway_id,
            sample.last_seen_ms,
            JSON.stringify(sample.readings),
            a.habitat,
            c.now,
          ],
        )
      ).length)
  )
    deny(409, "FARM_DEVICE_UNAVAILABLE");
  return sample;
}
