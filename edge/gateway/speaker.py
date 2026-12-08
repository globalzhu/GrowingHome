"""Consume bounded PCM in a silent sink. No OS audio device is opened."""
import base64
import binascii
import hashlib
import json
import sqlite3
import struct

def play(cmd, fault, journal, now):
    params = cmd["params"]
    try:
        pcm = base64.b64decode(params["pcm16le"], validate=True)
        volume = params["volume_percent"]
    except (KeyError, TypeError, ValueError, binascii.Error):
        return {"status":"rejected","cause":"invalid-audio"}
    if not (0 < len(pcm) <= 320000 and len(pcm)%2 == 0 and type(volume) is int and 1 <= volume <= 25):
        return {"status":"rejected","cause":"speaker-limits"}
    cid, pet = cmd["command_id"], cmd["pet"]
    fingerprint = hashlib.sha256(pcm).hexdigest()
    db = sqlite3.connect(journal,isolation_level=None)
    try:
        db.execute("create table if not exists speaker_actions(id text primary key,pet text,ts integer,digest text,result text)")
        db.execute("begin immediate")
        old = db.execute("select pet,digest,result from speaker_actions where id=?",(cid,)).fetchone()
        if old:
            return json.loads(old[2]) if old[:2]==(pet,fingerprint) else {"status":"rejected","cause":"id-conflict"}
        # Only the dog habitat in the local fixture has a speaker installed.
        if pet != "pip":
            return {"status":"rejected","cause":"no-speaker-installed"}
        if not now < cmd["expires_at"] <= now+60000 or fault!="none":
            return {"status":"rejected","cause":"speaker-unavailable"}
        count=db.execute("select count(*) from speaker_actions where pet=? and ts>?",(pet,now-3600000)).fetchone()[0]
        if count>=6:
            return {"status":"rejected","cause":"speaker-hourly-limit"}
        peak=0
        for sample, in struct.iter_unpack("<h",pcm):
            peak=max(peak, abs(int(sample*volume/100)))
        result={"status":"played","mode":"silent-simulation","frames":len(pcm)//2,"volume_percent":volume,"output_peak":peak}
        db.execute("insert into speaker_actions values(?,?,?,?,?)",(cid,pet,now,fingerprint,json.dumps(result)))
        db.commit()
        return result
    finally:
        db.close()
