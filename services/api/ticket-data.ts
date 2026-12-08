import type { SQL } from "./db";

// Share a strict allowlist across the support inbox, conversations and data
// export. The order line owns the item snapshot; a later catalogue edit must
// not change it. Never select postal data, tracking or payment identifiers.
export const ticketRetail = `select r.id,r.owner_id,
   jsonb_build_object('id',r.id,'name',snap.name,'qty',r.qty,'state',r.state,
    'amount_minor',r.amount,'refunded_minor',r.refunded_minor,
    'refund_state',case when r.refunded_minor=0 then 'none'
                        when r.refunded_minor>=r.amount then 'full' else 'partial' end,
    'cart_id',cart.id) as summary
   from retail r join retail_snapshots snap on snap.retail_id=r.id and snap.kind='physical'
   left join cart_lines cl on cl.retail_id=r.id
   left join cart_orders cart on cart.id=cl.cart_id and cart.owner_id=r.owner_id
   where cl.cart_id is null or cart.id is not null`;
export const ticketRetailJoin = `left join (${ticketRetail}) physical
  on physical.id=t.retail_id and physical.owner_id=t.user_id`;

export async function exportSupport(sql: SQL, userId: string, now: number) {
  return sql(
    `select t.id,t.category,t.order_id,physical.id retail_id,physical.summary retail,
   case when t.state in ('claimed','waiting') and not exists(
     select 1 from staff_sessions s where s.token=t.claim_session and s.expires>$2 and t.claim_until_ms>$2
   ) then 'open' else t.state end as state,t.created_ms::float8,t.updated_ms::float8,
   coalesce((select json_agg(json_build_object('author',m.author,'body',m.body,'created_ms',m.created_ms) order by m.seq) from ticket_messages m where m.ticket_id=t.id),'[]') as messages,
   coalesce((select json_agg(json_build_object('amount_minor',r.amount_minor,'state',r.state,'created_ms',r.created_ms) order by r.created_ms,r.id) from refund_requests r where r.ticket_id=t.id),'[]') as refunds
   from tickets t ${ticketRetailJoin} where t.user_id=$1 and t.erased_ms is null order by t.created_ms,t.id`,
    [userId, now],
  );
}
export async function eraseSupport(sql: SQL, userId: string, now: number) {
  const own = "ticket_id in (select id from tickets where user_id=$1)";
  await sql("delete from ticket_requests where " + own, [userId]);
  await sql("delete from ticket_messages where " + own, [userId]);
  await sql(
    `update refund_requests set reason='已匿名化',note=case when note is null then null else '已匿名化' end,requester_session=null,reviewer_session=null,
      reviewed_ms=case when state='pending' then $2 else reviewed_ms end,
      state=case when state='pending' then 'superseded' else state end where ` +
      own,
    [userId, now],
  );
  await sql(
    "update tickets set state='resolved',retail_id=null,claim_session=null,claim_until_ms=null,erased_ms=$2 where user_id=$1 and erased_ms is null",
    [userId, now],
  );
}
