import sqlite3
from adapter import execute
from schedule import pack, run_offline
from fleet import process
NOW=1796659200000
KEY="development-test"
def packet(cid="first",expiry=NOW+5000,cap="treat.toss"):
    return pack({"command_id":cid,"pet":"moss","capability":cap,"params":{"units":1},"expires_at":expiry},KEY)
def test_signature_expiry_and_hard_limits(tmp_path):
    j=tmp_path/"journal"
    assert execute(packet(), "wrong", j, "none", NOW)["cause"]=="signature"
    assert execute(packet(expiry=NOW),KEY,j,"none",NOW)["cause"]=="expiry"
    for fault in ["leak","offline"]:
        assert execute(packet(),KEY,j,fault,NOW)["cause"]=="local-safety"
    for i in range(5):
        assert execute(packet(str(i)),KEY,j,"none",NOW)["status"]=="served"
    assert execute(packet("overflow"),KEY,j,"none",NOW)["cause"]=="local-safety"
def test_unknown_physical_outcome_is_durable(tmp_path):
    j=tmp_path/"journal"
    assert execute(packet(),KEY,j,"jam",NOW)["status"]=="uncertain"
    assert execute(packet(),KEY,j,"none",NOW+1000)["status"]=="uncertain"
    with sqlite3.connect(j) as db:assert db.execute("select count(*) from actions").fetchone()[0]==1
def test_offline_plan_and_cloud_use_same_id(tmp_path):
    journal = tmp_path / "journal"
    cid = "moss-2026-12-07-meal"
    base = {"site_id": "demo", "gateway_id": "gw-pond", "version": 1,
            "issued_ms": NOW - 50, "expires_ms": NOW + 86400000}
    config = {**base, "topic": "gh/demo/gw-pond/config", "habitat_id": "pond",
              "pet": "moss", "maintenance": False, "streams": [],
              "devices": [{"id": "feeder", "type": "feeder", "capabilities": ["feed.dispense"]}]}
    plan = {**base, "topic": "gh/demo/gw-pond/schedule",
            "meals": [{"id": cid, "pet": "moss", "day": "2026-12-07", "due_ms": NOW,
                       "device_id": "feeder", "preparation": "automatic"}]}
    request = {"config": pack(config, KEY), "plan": pack(plan, KEY), "fault": "none",
               "capacity_g": 1000, "remaining_g": 500}
    assert process(request, KEY, journal, "demo", "gw-pond", NOW)["messages"]
    assert run_offline(journal, KEY, "demo", "gw-pond", "none", NOW)[0][1]["status"] == "served"
    assert execute(packet(cid, cap="feed.dispense"), KEY, journal, "none", NOW)["status"] == "served"
    assert run_offline(journal, KEY, "demo", "gw-pond", "none", NOW + 86400000) == []
    with sqlite3.connect(journal) as db:
        assert db.execute("select count(*) from actions").fetchone()[0] == 1
    oversized = pack({**plan, "expires_ms": NOW + 3 * 86400000}, KEY)
    assert process({**request, "plan": oversized}, KEY, journal, "demo", "gw-pond", NOW)["messages"] == []


def test_speaker_volume_journal_and_rolling_budget(tmp_path):
    import base64
    j=tmp_path/"journal"
    def audio(cid="v",level=20,pcm=b"\xff\x7f",now=NOW):
        return pack({"command_id":cid,"pet":"pip","capability":"speaker.play",
                     "params":{"pcm16le":base64.b64encode(pcm).decode(),"volume_percent":level},
                     "expires_at":now+15000},KEY)
    for v in (0,26,True):
        assert execute(audio(level=v),KEY,j,"none",NOW)["cause"]=="speaker-limits"
    for payload in (b"",b"a",bytes(320002)):
        assert execute(audio(pcm=payload),KEY,j,"none",NOW)["status"]=="rejected"
    for fault in ("offline","absent","leak","stream_down","jam"):
        assert execute(audio(),KEY,j,fault,NOW)["status"]=="rejected"
    assert execute(audio(),"invalid",j,"none",NOW)["cause"]=="signature"
    assert execute(audio(),KEY,j,"none",NOW+16000)["status"]=="rejected"
    ack=execute(audio(),KEY,j,"none",NOW)
    assert (ack["status"],ack["output_peak"],ack["frames"])==("played",6553,1)
    assert execute(audio(),KEY,j,"none",NOW+20000)==ack
    assert execute(audio(pcm=b"ab"),KEY,j,"none",NOW)["cause"]=="id-conflict"
    for i in range(5):assert execute(audio(str(i)),KEY,j,"none",NOW)["status"]=="played"
    assert execute(audio("over"),KEY,j,"none",NOW)["cause"]=="speaker-hourly-limit"
    later=NOW+3600000
    assert execute(audio("next",now=later),KEY,j,"none",later)["status"]=="played"

def test_toy_steps_have_bounded_leases_persistent_position_and_local_vetoes(tmp_path):
    j=tmp_path/"toy"
    def cmd(cid,mode="left",seq=1,seat="A",when=NOW,start=NOW,deadline=NOW+60000):
        return pack({"command_id":cid,"pet":"pip","capability":"toy.play","expires_at":min(when+2000,deadline),
                     "params":{"mode":mode,"lease":seq,"seat":seat,"started_ms":start,"deadline_ms":deadline}},KEY)
    left=cmd("first")
    assert execute(left,"invalid",j,"none",NOW)["cause"]=="signature"
    for f in ("absent","jam","leak","offline"):assert execute(left,KEY,j,f,NOW)["cause"]=="DEVICE_VETO"
    assert execute(left,KEY,j,"none",NOW)["position"]==38
    assert execute(left,KEY,j,"none",NOW+5000)["position"]==38
    assert execute(cmd("first",mode="right"),KEY,j,"none",NOW)["cause"]=="IDEMPOTENCY_CONFLICT"
    assert execute(cmd("too-fast"),KEY,j,"none",NOW+100)["cause"]=="COMMAND_COOLDOWN"
    assert execute(cmd("expired"),KEY,j,"none",NOW+3000)["cause"]=="LEASE_EXPIRED"
    assert execute(cmd("long",deadline=NOW+60001),KEY,j,"none",NOW)["cause"]=="LEASE_EXPIRED"
    assert execute(cmd("second","right",2,"B",NOW+1000),KEY,j,"none",NOW+1000)["position"]==50
    assert execute(cmd("late",when=NOW+2000),KEY,j,"none",NOW+2000)["cause"]=="STALE_LEASE"
    assert execute(cmd("pause","pause",2,"B",NOW+2000),KEY,j,"none",NOW+2000)["position"]==50
