// c++ -std=c++11 -Iinclude test/water_change_test.cpp -o /tmp/awc-test && /tmp/awc-test
#include <cassert>
#include <cstdio>
#include "water_change.h"

using namespace awc;

static const Inputs full = {true, true, false, false, false, false, false};
static const Inputs mid = {true, false, false, false, false, false, false};
static const Inputs low = {};
static const Inputs conflict = {false, true, false, false, false, false, false};
static const char run1[] = "aaaaaaaa-1111-4000-8000-aaaaaaaaaaaa";
static const char run2[] = "bbbbbbbb-2222-4000-8000-bbbbbbbbbbbb";

static void off(const Controller& c) {
  assert(!c.drain() && !c.fill());
}

static void failed(const Controller& c, const char* code) {
  off(c);
  assert(c.phase() == Phase::Fault && !c.ready() && !strcmp(c.fault(), code));
}

static void begin(Controller& c, uint32_t start = 2000) {
  assert(c.command(start - 2000, full, Op::Arm));
  assert(c.command(start, full, Op::Start, run1, 8, 8));
  assert(c.phase() == Phase::Drain && c.drain() && !c.fill());
}

static void normal(uint32_t t) {
  Controller c;
  begin(c, t);
  c.sample(t + 900, mid);
  assert(c.drain() && !c.fill());
  c.sample(t + 1000, low);
  assert(c.phase() == Phase::Settle);
  off(c);
  c.sample(t + 2999, low);
  off(c);
  c.sample(t + 3000, low);
  assert(c.phase() == Phase::Fill && c.fill() && !c.drain());
  c.sample(t + 4000, mid);
  assert(c.fill() && !c.drain());
  c.sample(t + 5000, full);
  off(c);
  c.sample(t + 5999, full);
  off(c);
  assert(c.phase() == Phase::Fill);
  c.sample(t + 6000, full);
  off(c);
  assert(c.phase() == Phase::Done && !c.fault() && c.elapsedMs() == 6000);
  assert(!strcmp(c.run(), run1));
  for (uint32_t dt = 8000; dt < Controller::CooldownMs; dt += 2000) {
    assert(c.command(t + dt, full, Op::Heartbeat));
    assert(!c.ready() && c.elapsedMs() == 6000);
    off(c);
  }
  t += Controller::CooldownMs;
  c.sample(t, full);
  assert(c.ready());
  assert(!c.command(t, full, Op::Start, run1, 10, 10));
  assert(c.command(t, full, Op::Start, run2, 10, 10));
  assert(c.drain() && c.elapsedMs() == 0);
  assert(c.command(t + 10, full, Op::Stop));
  failed(c, "stopped");
  assert(!strcmp(c.run(), run2));
  assert(c.command(t + 20, full, Op::Arm));
  assert(!c.ready() && !c.run() && !c.fault());
  assert(!c.command(t + 30, full, Op::Start, run1, 10, 10));
}

static void starting() {
  Controller c;
  off(c);
  assert(!c.ready() && !c.run() && c.phase() == Phase::Locked);
  assert(!c.command(0, full, Op::Heartbeat));
  assert(!c.command(2000, full, Op::Start, run1, 3, 3));
  assert(!c.command(2001, conflict, Op::Arm));
  assert(c.command(2002, low, Op::Arm));
  assert(!c.command(2003, low, Op::Start, run1, 3, 3));
  assert(!c.command(2004, mid, Op::Start, run1, 3, 3));
  c.sample(3000, full);
  c.sample(4999, mid);
  c.sample(5000, full);
  assert(!c.command(6999, full, Op::Start, run1, 3, 3));
  c.sample(7000, full);
  assert(c.ready());
  assert(!c.command(7000, full, Op::Start, nullptr, 5, 5));
  assert(!c.command(7000, full, Op::Start, "x", 5, 5));
  assert(!c.command(7000, full, Op::Start, run1, 2, 5));
  assert(!c.command(7000, full, Op::Start, run1, 5, 121));
  assert(c.command(7000, full, Op::Start, run1, 120, 3));
  assert(!c.command(7001, full, Op::Arm));
  assert(!c.command(7002, full, Op::Start, run2, 5, 5));
  assert(!strcmp(c.run(), run1));
  assert(!c.command(17000, full, Op::Heartbeat));
  failed(c, "heartbeat_timeout");
  assert(!c.command(17001, full, Op::Start, run2, 5, 5));
  assert(c.command(17002, full, Op::Arm));
  assert(!c.ready());
  c.sample(27002, full);
  assert(c.phase() == Phase::Locked);
  assert(c.command(27003, full, Op::Arm));
  assert(c.command(27004, full, Op::Stop));
  assert(c.phase() == Phase::Locked);
}

static void endpoints() {
  Controller c;
  begin(c);
  c.sample(10000, mid);
  failed(c, "drain_timeout");
  Controller staleArm;
  begin(staleArm);
  assert(!staleArm.command(10000, mid, Op::Arm));
  failed(staleArm, "drain_timeout");
  Controller brief;
  begin(brief);
  brief.sample(2200, mid);
  brief.sample(2299, low);
  failed(brief, "level_unstable");
  Controller briefFill;
  begin(briefFill);
  briefFill.sample(2200, mid);
  briefFill.sample(2300, low);
  briefFill.sample(4300, low);
  briefFill.sample(4500, mid);
  briefFill.sample(4599, full);
  failed(briefFill, "level_unstable");
  Controller d;
  begin(d);
  d.sample(2500, mid);
  d.sample(3000, low);
  d.sample(3001, mid);
  failed(d, "level_unstable");
  Controller e;
  begin(e);
  e.sample(2500, mid);
  e.sample(3000, low);
  e.sample(5000, low);
  e.sample(5500, mid);
  e.sample(6000, full);
  e.sample(6001, mid);
  failed(e, "level_unstable");
  Controller f;
  begin(f);
  f.sample(2500, mid);
  f.sample(3000, low);
  f.sample(5000, low);
  assert(f.command(10000, mid, Op::Heartbeat));
  f.sample(12999, mid);
  assert(f.fill());
  f.sample(13000, mid);
  failed(f, "fill_timeout");
  for (int stage = 0; stage < 4; ++stage) {
    Controller g;
    begin(g);
    if (stage > 0) g.sample(2500, mid);
    g.sample(3000, stage == 1 ? full : low);
    if (stage > 1) {
      g.sample(5000, low);
      if (stage == 3) g.sample(5500, mid);
      g.sample(6000, stage == 2 ? full : low);
    }
    failed(g, "level_unstable");  // 双干/双湿跳变、排水或补水反跳
  }
}

static void silence() {
  for (int stage = 0; stage < 5; ++stage) {
    Controller c;
    assert(c.command(0, full, Op::Arm));
    assert(c.command(2000, full, Op::Start, run1, 120, 120));
    if (stage >= 1) {
      c.sample(2500, mid);
      c.sample(stage == 1 ? 11000 : 3000, low);
    }
    if (stage >= 2) c.sample(5000, low);
    if (stage >= 3) {
      c.sample(5500, mid);
      c.sample(stage == 3 ? 11500 : 6000, full);
    }
    if (stage == 4) c.sample(7000, full);
    const Inputs in = stage == 1 || stage == 2 ? low : full;
    c.sample(11999, in);
    assert(!c.command(12000, in, Op::Heartbeat));
    if (stage == 4) assert(c.phase() == Phase::Locked);
    else failed(c, "heartbeat_timeout");
    assert(!c.command(12001, full, Op::Start, run2, 10, 10));
    off(c);
  }
}

// 所有七路输入组合覆盖待机、排水、沉降、补水、满位确认和已完成。
static void interlocks() {
  for (int stage = 0; stage <= 5; ++stage) {
    for (int mask = 0; mask < 128; ++mask) {
      Controller c;
      if (stage == 0) assert(c.command(0, full, Op::Arm));
      else begin(c);
      if (stage >= 2) c.sample(2500, mid);
      if (stage >= 2) c.sample(3000, low);
      if (stage >= 3) c.sample(5000, low);
      if (stage >= 4) c.sample(5500, mid);
      if (stage >= 4) c.sample(6000, full);
      if (stage >= 5) c.sample(7000, full);
      const Inputs in = {bool(mask & 1), bool(mask & 2), bool(mask & 4), bool(mask & 8),
                         bool(mask & 16), bool(mask & 32), bool(mask & 64)};
      const uint32_t t = stage == 5 ? 7001 : 6100;
      c.sample(t, in);
      assert(!(c.fill() && c.drain()));
      const char* code = in.leak1 ? "leak_1" : in.leak2 ? "leak_2" :
          in.tankHigh ? "tank_high" : in.freshLow ? "fresh_low" : in.wasteHigh ? "waste_high" :
          in.highWet && !in.lowWet ? "level_conflict" : nullptr;
      if (code) {
        failed(c, code);
        assert(!c.command(t + 1, in, Op::Arm));
        assert(!c.command(t + 2, full, Op::Heartbeat));
        assert(!c.command(t + 3, full, Op::Start, run2, 10, 10));
        failed(c, code);
        assert(c.command(t + 4, full, Op::Arm));
        off(c);
      } else if (c.phase() != Phase::Fault) {
        assert(c.command(t + 1, in, Op::Stop));
        if (stage == 0 || stage == 5) assert(c.phase() == Phase::Locked);
        else failed(c, "stopped");
        off(c);
      }
    }
  }
}

int main() {
  starting();
  normal(2000);
  normal(UINT32_MAX - 4500);
  normal(UINT32_MAX - 60 * 1000);
  endpoints();
  silence();
  interlocks();
  puts("water-change: lifecycle, timers, rollover and 768 interlock cases passed");
}
