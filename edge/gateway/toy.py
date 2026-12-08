"""Signed, short single-step commands for a virtual toy rail. No motors are opened."""
import json
import sqlite3

def execute(cmd, fault, journal, now):
    p=cmd.get("params",{})
    cid,pet=cmd.get("command_id"),cmd.get("pet")
    if pet!="pip" or p.get("mode") not in ("left","right","pause"):
        return {"status":"rejected","cause":"CAPABILITY_UNAVAILABLE"}
    start,deadline,seq=p.get("started_ms"),p.get("deadline_ms"),p.get("lease")
    if not all(type(v) is int for v in (start,deadline,seq)) or not isinstance(p.get("seat"),str):
        return {"status":"rejected","cause":"INVALID_LEASE"}
    db=sqlite3.connect(journal,isolation_level=None)
    try:
        db.execute("create table if not exists toy_steps(id text primary key,pet text,seat text,lease integer,mode text,ts integer,result text)")
        db.execute("begin immediate")
        prior=db.execute("select pet,seat,mode,result from toy_steps where id=?",(cid,)).fetchone()
        if prior:
            return json.loads(prior[3]) if prior[:3]==(pet,p["seat"],p["mode"]) else {"status":"rejected","cause":"IDEMPOTENCY_CONFLICT"}
        if fault!="none":return {"status":"rejected","cause":"DEVICE_VETO"}
        if not (start<=now<cmd.get("expires_at",0)<=min(deadline,now+3000) and 0<deadline-start<=60000):
            return {"status":"rejected","cause":"LEASE_EXPIRED"}
        last=db.execute("select lease,seat,ts,result from toy_steps where pet=? order by rowid desc limit 1",(pet,)).fetchone()
        if last and (seq<last[0] or (seq==last[0] and p["seat"]!=last[1])):
            return {"status":"rejected","cause":"STALE_LEASE"}
        if last and now-last[2]<1000:return {"status":"rejected","cause":"COMMAND_COOLDOWN"}
        used=db.execute("select count(*) from toy_steps where pet=? and ts>=? and mode!='pause'",(pet,now-now%86400000)).fetchone()[0]
        if used>=1200 and p["mode"]!="pause":return {"status":"rejected","cause":"INTERACTION_LIMIT"}
        pos=json.loads(last[3])["position"] if last else 50
        delta={"left":-12,"right":12,"pause":0}[p["mode"]]
        result={"status":"applied","mode":p["mode"],"position":min(100,max(0,pos+delta))}
        db.execute("insert into toy_steps values(?,?,?,?,?,?,?)",(cid,pet,p["seat"],seq,p["mode"],now,json.dumps(result)))
        db.commit()
        return result
    finally:
        db.close()
