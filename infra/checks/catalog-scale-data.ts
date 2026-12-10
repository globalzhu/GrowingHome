// Synthetic catalogue for the isolated PC/mobile acceptance run. Sort ties are intentional.
import type { SQL } from "../../services/api/db";

export async function seedScaleCatalog(
  sql: SQL,
  clip: string,
  poster: string,
  now: number,
) {
  await sql(
    `insert into gh_trial_pets(id,species,sort_order,published,content)
    select 'scale-'||lpad(n::text,4,'0'), '东部锦龟', 100+(n/12), n%6<>0,
    jsonb_build_object('name','锦龟'||lpad(n::text,4,'0'),'title','成长手记'||n,
      'intro','隔离数据库中的饲养记录','format','album','clip','','binding','none',
      'liveNote','暂无直播','pages',jsonb_build_array(jsonb_build_object('image',$1::text,'text','池边的早晨')))
    from generate_series(1,360) n`,
    [poster],
  );
  await sql(
    `insert into gh_trial_videos(id,pet_id,title,intro,clip,poster,published,created_ms)
    select '00000000-0000-4000-8000-'||lpad(n::text,12,'0'),
      case when n%5=0 then 'razor' else 'scale-'||lpad((1+(n-1)%360)::text,4,'0') end,
      '饲养视频'||lpad(n::text,6,'0'), '单元每日影像，模拟运营素材',
      $1,$2,n%7 not in (0,1),$3::bigint+(n/35) from generate_series(1,6000) n`,
    [clip, poster, now],
  );
  // Include historical invalidations whose creation date is unknown.
  await sql(
    `insert into gh_trial_invites(digest,expires_ms,remaining,code_id,suffix,created_ms,used_ms,disabled_ms)
    select md5('scale-'||n),$1::bigint+case when n%4=1 then -60000 else 60000 end,
      case when n%4<2 then 1 else 0 end,'scale-invite-'||lpad(n::text,5,'0'),lpad(n::text,6,'0'),
      case when n%90=0 then null else $1::bigint+n/25 end,
      case when n%4=2 then $1::bigint-1000 end, case when n%4=3 then $1::bigint-2000 end
      from generate_series(1,3200) n`,
    [now],
  );
  await sql(
    `insert into gh_unit_kits(id,revision,data)
    select id,1,jsonb_build_object('id',id,'revision',1,'updated',$1::bigint+n/20,
      'unit',jsonb_build_object('name','饲养单元'||lpad(n::text,4,'0'),'species','东部锦龟',
        'age','成年','count',3,'container','scale-tank-'||n,'length',120,'width',60,'height',60,
        'habitat','water','purpose',case when n%4=0 then 'bench' else 'occupied' end),
      'phase','draft','profile','water','parts','[]'::jsonb,'needs','[]'::jsonb,'pending','[]'::jsonb,
      'issued','[]'::jsonb,'advice','[]'::jsonb,'blocks','[]'::jsonb)
    from (select n,'10000000-0000-4000-8000-'||lpad(n::text,12,'0') id from generate_series(1,240) n) units`,
    [now],
  );
}

export async function seedScaleInventory(sql: SQL, now: number) {
  await sql(`insert into equipment_orders(id,plan_id,data)
    select id,'GH-006',jsonb_build_object('id',id,'plan_id','GH-006','quantity',3,'ordered_day','2026-01-01',
      'estimated_minor',null,'reference','规模夹具采购'||n,'received',1,'cancelled',0,'in_transit',2,'paid_minor',1000)
    from (select n,'20000000-0000-4000-8000-'||lpad(n::text,12,'0') as id from generate_series(1,1800) n) orders`);
  await sql(`insert into equipment_assets(id,plan_id,data)
    select id,plan,jsonb_build_object('id',id,'plan_id',plan,'order_id',case when n between 241 and 2040
        then '20000000-0000-4000-8000-'||lpad((n-240)::text,12,'0') else null end,
      'model','实物'||lpad(n::text,5,'0'),'serial',null,'warranty_until',null,'purchased_day','2026-01-01','received_day','2026-01-02',
      'paid_minor',1000,'refund_minor',0,'state',case when n%11=0 then 'retired' when n%19=0 then 'disabled'
          when n%17=0 then 'maintenance' else 'received' end,
      'location',null,'tank_id',null,'gateway_id',null,'device_id',null,'calibration_due',null,'maintenance_due',null,'reference',null)
      || case when n%13=0 then '{}'::jsonb else jsonb_build_object('inventory',
         jsonb_build_object('in_stock',n%5<>0,'condition',case when n%9=0 then 'unchecked' else 'normal' end,'treatment','linear36','start_day',null)) end
    from (select n,case when n<=240 then 'scale-tank-'||n else 'scale-asset-'||lpad(n::text,5,'0') end id,
      case when n<=240 then 'GH-002' else 'GH-006' end plan from generate_series(1,3000) n) assets`);
  await sql(`update gh_unit_kits set data=jsonb_set(data,'{pending}',jsonb_build_array(
    '20000000-0000-4000-8000-'||lpad(right(id,12),12,'0'))) where id like '10000000-%'`);
  await sql(
    `insert into equipment_history(id,plan_id,revision,actor,at_ms,kind,reason,request_id,fingerprint,data,asset_ids)
    select id,'GH-006',n,'admin',$1::bigint+n,'register','规模测试登记',id,md5(id),
      jsonb_build_object('kind','register','request_id',id,'plan_id','GH-006','revision',n-1,'reason','规模测试登记','model','夹具设备'),
      jsonb_build_array('scale-asset-'||lpad((241+n%2760)::text,5,'0'))
    from (select n,'30000000-0000-4000-8000-'||lpad(n::text,12,'0') id from generate_series(1,10000) n) events`,
    [now],
  );
}
