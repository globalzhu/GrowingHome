import { day } from "./base";
import type { SQL } from "./db";
import { canContinue, checkState, enabled, settings } from "./stay-data";

// Inbox history is immutable. Outside it, a queued instruction must still be
// true at delivery, including when a worker resumes after a missed deadline.
export async function stayDeliveryActive(
  sql: SQL,
  owner: string,
  kind: string,
  ref: string,
  issued: number,
  now: number,
) {
  const [r] = await sql(
    `select a.id,a.owner_id,a.pet,a.state,a.departure_ms,s.application,
       s.certificate,s.starts_ms,s.ends_ms,s.collar,
       exists(select 1 from stay_photos h where h.application=a.id and h.day=$3) checked
     from applications a join users u on u.id=a.owner_id
     left join stay_plans s on s.application=a.id
     where a.kind='sleepovers' and a.id=$1 and a.owner_id=$2
       and not u.guest and u.deletion_ms is null
       and not exists(select 1 from customer_bans b where b.user_id=a.owner_id)`,
    [ref, owner, day(now)],
  );
  if (!r || issued > now) return false;
  switch (kind) {
    // The return receipt remains valid after the follow-up welfare review.
    // Neither charge reversals nor an active handoff depend on new bookings
    // still being open or on a continuing family relationship.
    case "stay.declined":
      return r.state === "declined";
    case "stay.returned":
      return r.state === "returned" || r.state === "completed";
    case "stay.completed":
      return r.state === "completed";
    case "stay.submitted":
    case "stay.approved":
    case "stay.ready": {
      if (kind !== "stay." + r.state || !r.application) return false;
      const access = await settings(sql);
      if (!enabled(access, true)) return false;
      const handoff = r.state === "ready" && now >= Number(r.starts_ms);
      return !(await canContinue(sql, now, access, r, handoff));
    }
  }
  if (
    r.state !== "away" ||
    r.departure_ms == null ||
    issued < Number(r.departure_ms)
  )
    return false;
  const due = checkState(r, now, r.checked);
  switch (kind) {
    case "stay.away":
      return !due.overdue;
    case "stay.overdue":
      return due.overdue;
    case "stay.checkin_due":
      return day(issued) === day(now) && !due.overdue && due.missing_checkin;
    case "stay.collar":
      // A later offline transition supersedes the old one. Repeated reports
      // of the same outage update collar_ms but do not create a fresh notice.
      return (
        r.collar === "offline" &&
        !(
          await sql(
            "select 1 from notices where user_id=$1 and ref=$2 and kind='stay.collar' and ts>$3 limit 1",
            [owner, ref, issued],
          )
        ).length
      );
    default:
      return false;
  }
}
