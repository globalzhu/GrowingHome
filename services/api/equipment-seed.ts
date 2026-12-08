import { readFileSync } from "node:fs";
import { equipmentSeed } from "../../packages/contracts/equipment";
import type { SQL } from "./db";
// This is a bootstrap, not a file synchronization job. Once initialized,
// even removal of the template cannot affect the operating ledger.
export async function initializeEquipment(sql: SQL) {
  if (
    (await sql("select 1 from equipment_initialization where version=1")).length
  )
    return;
  const items = equipmentSeed
    .array()
    .length(43)
    .parse(
      JSON.parse(
        readFileSync(
          new URL("../../docs/equipment-plan.json", import.meta.url),
          "utf8",
        ),
      ),
    );
  if (new Set(items.map((p) => p.id)).size !== items.length)
    throw Error("Duplicate equipment plan ID");
  await sql(
    `insert into equipment_plans(id,revision,data) select x->>'id',0,x from jsonb_array_elements($1::jsonb) x on conflict(id) do nothing`,
    [JSON.stringify(items)],
  );
  await sql("insert into equipment_initialization values(1,$1,$2)", [
    Date.now(),
    items.length,
  ]);
}
