import type { KeeperSchedule } from "../../packages/contracts/keeper-plan";
import { DAY, sha } from "./base";
import type { Row, SQL } from "./db";
import { unitFacts } from "./keeper-routine";
import { smartFeeder } from "./unit-feeder";
import { outletReadings } from "./unit-power";

// Individual observations follow the pet account, including corrections and
// departures. They have no kit_id of their own. Check every current resident.
export async function feedingHold(sql: SQL, kit: string, now: number) {
  const rows = await sql(
    `select 1 from gh_trial_pet_units u join gh_keeper_current m on m.pet_id=u.pet_id
      where u.kit_id=$1 and m.kind='individual' and m.detail->>'meal'='观察到拒食'
        and m.observed_ms between $2 and $3 limit 1`,
    [kit, now - 2 * DAY, now],
  );
  return !!rows.length;
}

export function feedingDays(days: number[]) {
  return days.length === 7
    ? "每天"
    : "每周" + days.map((d) => "一二三四五六日"[d - 1]).join("、");
}

// A husbandry starting point for an active, non-brumating group, never an
// estimate of grams from a relay duration or of age from a camera image.
export function paintedRoutine(data: Row, hold: boolean, split = false) {
  const { young, adult } = unitFacts(data);
  return {
    recommended: {
      lightOn: "08:00",
      lightOff: "20:00",
      oxygenAt: "06:00",
      mealAt: split ? "10:00" : "11:00",
      note: "",
      smart: {
        baskOn: "09:00",
        baskOff: "19:00",
        weekdays: split || young ? [1, 2, 3, 4, 5, 6, 7] : [1, 3, 5],
        extraTimes: split ? ["12:00", "14:00", "16:00"] : [],
        feed: !hold && (young || adult),
        devices: { light: true, bask: true, oxygen: true },
      },
    } satisfies KeeperSchedule,
    lightReason:
      "东锦白天活动。建议每天照明 12 小时，夜间关灯，让它们有连续的黑暗时段休息。",
    baskReason:
      "东锦会上岸晒背调节体温。白天提供能完全离水的干晒台和阴凉退路，实测台温，另核对灯具是否提供 UVB。",
    oxygenReason:
      "氧气泵帮助水体换气。自动模式下，清晨读取开关状态，关闭时才开启。没有溶氧读数，夜间不自动停泵。",
    feedReason:
      (hold
        ? "近两天同缸有拒食记录，暂缓自动投喂，请逐只复核。"
        : split
          ? "成龟同缸分食，建议把全缸日粮分成白天四小份。每次 0.5 秒，全日共 2 秒。先称量四份合计出粮，避免当作四顿足量正餐。"
          : young
            ? "健康幼龟通常每天进食，建议每天一次。"
            : adult
              ? "成龟通常每隔两三天进食，建议周一、三、五各一次。"
              : "成长阶段未确认，默认关闭自动投喂。") +
      "白天升温后更适合进食，仅适用于正常摄食、未冬眠的龟。",
  };
}

export async function paintedPlan(
  sql: SQL,
  r: Row,
  fingerprint: string,
  now: number,
  ready: boolean,
  canEdit: boolean,
) {
  if (!unitFacts(r.kit_data).painted || !canEdit) return;
  const hold = await feedingHold(sql, r.id, now);
  const feeder = await smartFeeder(sql, r.id, now);
  // This group's 500 ms dispenser delivers small portions. Do not transfer
  // its four-pulse preset to a longer pulse or a more restrictive device.
  const split =
    unitFacts(r.kit_data).adult &&
    r.kit_data.unit.count > 1 &&
    feeder?.seconds === 0.5 &&
    feeder.dailyLimit >= 4 &&
    feeder.minGapMinutes <= 120;
  const baskReady =
    ready &&
    (await outletReadings(sql, r, true)).some(
      (o) => o.outlet === 4 && o.on !== null,
    );
  // Bind proposals to the same physical devices and feeder configuration
  // that were shown at confirmation. Live samples do not invalidate a draft.
  const token = sha(
    JSON.stringify([
      fingerprint,
      r.basking_asset,
      r.bask_hardware,
      r.feeder_identity,
      feeder?.revision,
    ]),
  );
  return {
    ...paintedRoutine(r.kit_data, hold, split),
    canEdit,
    token,
    feeder,
    hold,
    baskReady,
  };
}
