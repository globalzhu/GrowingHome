from datetime import datetime

from growinghome.policy import default_plan, needs_approval, validate_plan
from growinghome.scheduler import due_feedings, heater_decision, in_window, minutes, plan_targets
from growinghome.species import load_all

ALL = load_all()
P = ALL["red_eared_slider"]
D = "2026-12-04"


def test_all_species_default_plans_validate_cleanly():
    for sid, prof in ALL.items():
        for stage in ("juvenile", "adult"):
            plan = default_plan(prof, stage, D)
            out, adj, big = validate_plan(plan, prof, stage, D)
            assert adj == [], (sid, stage, adj)
            assert out["lights"] == plan["lights"]


def test_clamps_out_of_range_llm_output():
    raw = {
        "lights": {"basking_on": "04:00", "basking_off": "23:30", "uvb_on": "03:00", "uvb_off": "23:59"},
        "water_temp_day": 31, "water_temp_night": 10,
        "feedings": [{"time": "06:00", "food": "pizza", "units": 20},
                     {"time": "07:00", "food": "pellet", "units": 1},
                     {"time": "15:00", "food": "greens", "units": 2},
                     {"time": "17:00", "food": "protein", "units": 2}],
        "filter_pause_min": 90,
    }
    plan, adj, _ = validate_plan(raw, P, "juvenile", D)
    on, off = minutes(plan["lights"]["basking_on"]), minutes(plan["lights"]["basking_off"])
    assert on >= 5 * 60 and (off - on) <= P["photoperiod_h"]["max"] * 60
    assert minutes(plan["lights"]["uvb_on"]) >= on and minutes(plan["lights"]["uvb_off"]) <= off
    assert plan["water_temp_day"] == P["water_temp"]["juvenile"]["max"]
    assert plan["water_temp_night"] >= P["water_temp"]["night_min"]
    assert len(plan["feedings"]) <= P["feeding"]["max_feeds_per_day"]
    assert all(f["units"] <= P["feeding"]["juvenile"]["max_units"] for f in plan["feedings"])
    assert all(f["food"] in P["feeding"]["foods"] for f in plan["feedings"])
    assert plan["filter_pause_min"] == 30
    assert len(adj) >= 5


def test_garbage_input_falls_back_to_default():
    plan, adj, _ = validate_plan({"lights": "abc", "water_temp_day": "hot", "feedings": "lots"}, P, "adult", D)
    assert plan["lights"] == default_plan(P, "adult", D)["lights"]


def test_big_change_and_approval():
    prev = default_plan(P, "juvenile", D)
    raw = dict(prev, water_temp_day=prev["water_temp_day"] - 1.5)
    _, _, big = validate_plan(raw, P, "adult", D, prev_plan=prev)
    assert big
    assert needs_approval("confirm_big", True) and not needs_approval("auto", True) and needs_approval("manual", False)


def test_scheduler_targets_and_heater_hysteresis():
    plan = default_plan(P, "juvenile", D)
    t = plan_targets(plan, datetime(2026, 12, 4, 12, 0))
    assert t["basking_lamp"] and t["uvb_lamp"] and t["water_target"] == plan["water_temp_day"]
    n = plan_targets(plan, datetime(2026, 12, 4, 23, 0))
    assert not n["basking_lamp"] and n["water_target"] == plan["water_temp_night"]
    assert in_window(datetime(2026, 1, 1, 1, 0), "22:00", "06:00")
    assert heater_decision(False, 25.0, 26.0, 0.3, 0.2, 0, 1000, 120) is True
    assert heater_decision(True, 26.5, 26.0, 0.3, 0.2, 0, 1000, 120) is False
    assert heater_decision(True, 26.1, 26.0, 0.3, 0.2, 0, 1000, 120) is True  # 死区内保持
    assert heater_decision(False, 25.0, 26.0, 0.3, 0.2, 950, 1000, 120) is False  # 切换太频繁


def test_due_and_missed_feedings():
    plan = {"date": D, "feedings": [{"time": "10:00", "units": 2}, {"time": "15:00", "units": 1}]}
    due, missed = due_feedings(plan, datetime(2026, 12, 4, 10, 5), set())
    assert [f["time"] for f in due] == ["10:00"] and missed == []
    due, missed = due_feedings(plan, datetime(2026, 12, 4, 12, 0), set())
    assert due == [] and [f["time"] for f in missed] == ["10:00"]
