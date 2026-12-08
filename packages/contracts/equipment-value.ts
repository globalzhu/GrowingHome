import type { EquipmentSnapshot } from "./equipment";
type Asset = EquipmentSnapshot["assets"][number];
// Internal management value only. No financial postings or execution permissions.
export function inventoryValue(
  a: Pick<Asset, "paid_minor" | "inventory">,
  asOf: string,
) {
  const cost = a.paid_minor,
    policy = a.inventory,
    start = policy?.start_day;
  if (cost == null) return { expense: null, net: null, months: 0 };
  if (!start || start > asOf) return { expense: 0, net: cost, months: 0 };
  if (policy.treatment === "consume")
    return { expense: cost, net: 0, months: 0 };
  const month = (date: string) =>
    Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
  const months = Math.min(36, month(asOf) - month(start));
  const expense = Math.round((cost * months) / 36);
  return { expense, net: cost - expense, months };
}
