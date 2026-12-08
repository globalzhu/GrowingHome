import { DAY, day, uuid } from "../services/api/base";
export const access = {
  enabled: true,
  agreement: true,
  transport: true,
  accident: true,
  liability: true,
  rabbit_cases: false,
  hotline: "DEMO-24H",
};
export const clearance = {
  approved: true,
  adult: true,
  stable: true,
  individual: false,
  monthly_limit: 2,
};
export function stayDraft(pet: string, now: number, nights = 1) {
  let start = now + 2 * DAY;
  while (new Date(start).getUTCDay() !== 5) start += DAY;
  return {
    pet,
    start_day: day(start),
    nights,
    agreement: true,
    agreement_version: "stay-local-v1",
    expected_total: 6700 + 300 * nights,
    request_id: uuid(),
    address: "Test home",
    phone: "DEMO-LINE",
    questionnaire: {
      home: "house",
      other_pets: false,
      children: false,
      secure: true,
      separate: true,
      supervision: true,
    },
  };
}
