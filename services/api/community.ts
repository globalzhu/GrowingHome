import { visits, cancelOpenVisits } from "./visits";
import { stays, handoff } from "./stays";
import { cancelStays, loadStay, decline } from "./stay-data";
import { placements, movePlacement } from "./placements";
import { type Context, ok, one, deny } from "./base";
import type { Op } from "../../packages/contracts/registry";
export { social } from "./square";
export async function offline(op: Op, c: Context) {
  const {
    sql,
    params: { id },
    body: b,
    now,
  } = c;
  const action =
    (await visits(op, c)) ?? (await placements(op, c)) ?? (await stays(op, c));
  if (action !== undefined) return action;
  switch (op) {
    case "flags":
      return { items: await sql("select * from flags order by name") };
    case "flag":
      if(id==="visits"&&b.enabled) deny(410,"COMPANION_COMMERCE_RETIRED");
      if (id === "real_adoption" && b.enabled)
        deny(409, "PLACEMENT_ACCESS_REQUIRED");
      if (id === "sleepovers") {
        if (b.enabled) deny(409, "STAY_ACCESS_REQUIRED");
        await cancelStays(sql, now, "FEATURE_CLOSED");
      }
      if (id === "visits" && !b.enabled)
        await cancelOpenVisits(sql, now, "feature-closed");
      await one(
        sql,
        "update flags set enabled=$1 where name=$2 returning name",
        [b.enabled, id],
      );
      return ok;
    case "applications":
      return {
        items: await sql(
          "select id,pet,kind,state,ts from applications where kind='sleepovers' order by case state when 'away' then 0 when 'returned' then 1 else 2 end,ts desc,id",
        ),
      };
    case "moveApplication": {
      const a = await one(sql, "select * from applications where id=$1", [id]);
      if (a.kind === "real_adoption") return movePlacement(c, a);
      if (a.kind === "visits") deny(409, "VISIT_PASS_REQUIRED");
      // Old records may still require a safe return. No generic transition may
      // issue a new stay, mark it paid or skip today's handoff attestations.
      const r = await loadStay(sql, id);
      if (r.application) deny(409, "STAY_HANDOFF_REQUIRED");
      if (c.staff!.actor === "vet") deny(403, "FORBIDDEN");
      if (
        b.state === "declined" &&
        ["submitted", "approved", "ready"].includes(r.state)
      ) {
        if (c.staff!.actor === "keeper") deny(403, "FORBIDDEN");
        await decline(sql, r, now, "LEGACY_STAY");
      } else if (["returned", "completed"].includes(b.state))
        await handoff(c, r, { enabled: false });
      else deny(409, "INVALID_TRANSITION");
      return ok;
    }
  }
}
