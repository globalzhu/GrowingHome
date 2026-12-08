import { catalogue } from "./catalogue";
import { shipping } from "./shipping";
import { cart, cartID } from "./cart";
import { expireRetail, releaseRetail, retailColumns } from "./retail";
import { advanceWish } from "./care-wishes";
import { Context, one, deny, ok } from "./base";
import type { Op } from "../../packages/contracts/registry";
export async function market(op: Op, c: Context) {
  const {
    sql,
    user: u,
    body: b,
    now,
    params: { id },
  } = c;
  const group =
    (await cart(op, c)) ?? (await catalogue(op, c)) ?? (await shipping(op, c));
  if (group !== undefined) return group;
  if (["cancelRetail", "retailOrders", "stockDesk"].includes(op))
    await expireRetail(sql, now);
  switch (op) {
    case "cancelRetail": {
      const r = await one(
        sql,
        "select state from retail where id=$1 and owner_id=$2 for update",
        [id, u!.id],
      );
      if (await cartID(sql, id)) deny(409, "CART_ORDER_REQUIRED");
      if (r.state !== "cancelled" && r.state !== "pending")
        deny(409, "ORDER_NOT_PENDING");
      await releaseRetail(sql, id, now, "member-cancel");
      return { id, state: "cancelled" };
    }
    case "retailOrders":
      return {
        items: await sql(
          `select ${retailColumns},case when $2::boolean then null else r.tracking end tracking,cl.cart_id,
            (select t.id from tickets t where t.retail_id=r.id and t.user_id=r.owner_id and t.erased_ms is null
               order by (t.state<>'resolved') desc,t.updated_ms desc,t.id desc limit 1) ticket_id,
            (select rr.amount_minor from refund_requests rr where rr.retail_id=r.id and rr.state='pending') pending_refund_minor,
            coalesce(v.state='approved' and r.state='served',false) as video_available
           from retail r join retail_snapshots s on s.retail_id=r.id
           left join cart_lines cl on cl.retail_id=r.id
           left join wish_deliveries d on d.good=r.good left join wish_video_reviews v on v.evidence=d.evidence
           where r.owner_id=$1 order by r.ts desc,r.id`,
          [u!.id, u!.deletion_ms != null],
        ),
      };
    case "stockDesk":
      return {
        items: await sql(
          `select ${retailColumns},
           case when $1::boolean and u.deletion_ms is null and not u.guest then r.tracking end tracking
           from retail r join retail_snapshots s on r.id=s.retail_id join users u on u.id=r.owner_id
           order by r.ts desc,r.id limit 100`,
          [["operations", "admin"].includes(c.staff!.actor)],
        ),
      };
    case "fulfilWish":
      return advanceWish(c);
    case "unsubscribe":
      await one(
        sql,
        "update cards set state='cancelled' where id=$1 and owner_id=$2 returning id",
        [id, u!.id],
      );
      return ok;
  }
}
