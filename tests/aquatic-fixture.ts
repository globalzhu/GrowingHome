import type { SQL } from "../services/api/db";
export async function aquaticFixture(sql: SQL, now: number) {
  await sql("update pets set species='fish' where id in ('moss','clover')");
  await sql(
    "insert into fleet_dependencies(gateway_id,power,water,network,controller,equipment,revision,air) values('gw-pond','p1','w1','n1','c1','e1',1,'a')",
  );
  await sql(
    "insert into aquatic_tanks values('private','simulation','private-name','fish','pond','opaque','juvenile',9,1),('second','simulation','second-name','fish','meadow','opaque','juvenile',0,1)",
  );
  await sql(
    "insert into aquatic_groups values('original','private',8,null,null,'active'),('one','private',1,'private-tag',null,'active')",
  );
  await sql(
    `insert into aquatic_authorizations(id,tank,revision,kind,species,stage,quantity,habitat_id,zone_id,pet,gateway_id,device_id,device_revision,dependency_revision,binding_id,menu,calibration,actor,approved_ms,fingerprint)
  select 'auth-a','private',1,'fish','opaque','juvenile',9,'pond','wetland','moss','gw-pond',id,revision,1,null,'[{"time":"16:00","amount_mg":17,"manual":true}]','secret','vet',$1,'fixture' from devices where id='pond-feeder'`,
    [now],
  );
}
