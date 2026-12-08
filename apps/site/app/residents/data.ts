import { z } from "zod";
import { publicResidentProfile } from "../../../../packages/contracts/residents";
import { publicHealthItem } from "../../../../packages/contracts/vet-health";
import { publicWelfare } from "../../../../packages/contracts/welfare";

export const residentId = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const item = z.object({
  id: residentId,
  name: z.string().min(1),
  species: z.string().min(1),
  health: z.enum(["active", "resting", "maintenance", "away", "departed"]),
  available: z.boolean(),
});
const profile = item.extend({
  ...publicResidentProfile.shape,
  photo_id: z.uuid().nullable(),
  health_records: z.array(publicHealthItem),
  welfare: publicWelfare,
});
export type Profile = z.infer<typeof profile>;
export type Resident = z.infer<typeof item>;

async function read<T>(path: string, schema: z.ZodType<T>) {
  try {
    const url = new URL(
      "/api/v1/" + path,
      process.env.GH_API_ORIGIN ?? "http://127.0.0.1:4100",
    );
    const r = await fetch(url, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (r.status === 404) return null;
    if (!r.ok) return undefined;
    return schema.parse(await r.json());
  } catch {
    return undefined;
  }
}
export const residents = () => read("pets", z.object({ items: z.array(item) }));
export const resident = (id: string) =>
  read("pets/" + encodeURIComponent(id), profile);
export function displayName(r: Resident) {
  if (r.id === "moss" && r.name === "Moss") return "苔苔 · Moss";
  if (r.id === "clover" && r.name === "Clover") return "三叶 · Clover";
  return r.name;
}
const labels = new Map([
  ["turtle", "龟"],
  ["rabbit", "兔"],
  ["dog", "狗"],
  ["cat", "猫"],
  ["fish", "鱼"],
  ["bird", "鸟"],
]);
export const species = (r: Resident) => labels.get(r.species) ?? r.species;
export const status = {
  active: "在园",
  resting: "休养中",
  away: "外出中",
  maintenance: "小屋维护中",
  departed: "已离园",
};
