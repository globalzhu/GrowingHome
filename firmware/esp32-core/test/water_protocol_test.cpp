// 先 pio run -e water-change 安装 ArduinoJson，再在固件目录执行
// c++ -std=c++11 -Iinclude -I.pio/libdeps/water-change/ArduinoJson/src test/water_protocol_test.cpp -o /tmp/awc-protocol && /tmp/awc-protocol
#include <cassert>
#include <cstdio>
#include <string>
#include "water_protocol.h"

using namespace awc;

static const char boot[] = "0123456789abcdef";
static const Inputs full = {true, true, false, false, false, false, false};
static const char start[] =
    R"(awc!{"op":"start","boot":"0123456789abcdef","seq":2,"run":"12345678-1234-4567-8abc-000000001234","drainSec":3,"fillSec":120})";

static void lines() {
  LineReader r;
  assert(!r.push('\n'));
  for (int i = 0; i < 500; ++i) assert(!r.push('a'));
  for (char ch : std::string(start)) assert(!r.push(ch));
  assert(!r.push('\n'));
  assert(!r.push('\0'));
  for (char ch : std::string(start)) assert(!r.push(ch));
  assert(!r.push('\n'));
  for (char ch : std::string(start)) assert(!r.push(ch));
  assert(!r.push('\r'));
  assert(!strcmp(r.push('\n'), start));
}

static void protocol() {
  Controller c;
  Protocol p(boot);
  char out[512];
  const char* arm = R"(awc!{"boot":"0123456789abcdef","seq":1,"op":"arm"})";
  assert(!p.receive(arm, c, 0, full));  // 不存在尚未发出的帧
  assert(!p.report(out, 10, c, full));
  size_t n = p.report(out, sizeof(out), c, full);
  assert(n == strlen(out) && out[n-1] == '\n' && !strncmp(out, "awc={", 5));
  JsonDocument d;
  assert(!deserializeJson(d, out + 4));
  assert(d.size() == 16 && d["seq"] == 1 && d["boot"] == boot && d["phase"] == "locked");
  assert(d["run"].isNull() && d["fault"].isNull() && d["elapsedMs"] == 0);
  assert(d["lowWet"] == true && d["highWet"] == true);
  for (const char* field : {"tankHigh", "freshLow", "wasteHigh", "leak1", "leak2", "ready", "fill", "drain"}) {
    assert(d[field].is<bool>() && d[field] == false);
  }
  assert(!p.receive(R"(awc!{"boot":"0000000000000000","seq":1,"op":"arm"})", c, 0, full));
  assert(!p.receive(R"(awc!{"boot":"0123456789abcdef","seq":1,"op":"arm","op":"arm"})", c, 0, full));
  assert(!p.receive(R"(awc!{"boot":"0123456789abcdef","seq":1,"op":"arm","junk":true})", c, 0, full));
  assert(!p.receive(R"(awc!{"boot":"0123456789abcdef","seq":"1","op":"arm"})", c, 0, full));
  assert(!p.receive(R"(awc!{"boot":"0123456789abcdef","seq":1,"op":"arm"}{})", c, 0, full));
  assert(!p.receive(R"({"boot":"0123456789abcdef","seq":1,"op":"arm"})", c, 0, full));
  assert(p.receive(arm, c, 0, full));
  assert(!p.receive(arm, c, 1, full));
  assert(!p.receive(start, c, 2000, full));
  c.sample(2000, full);
  p.report(out, sizeof(out), c, full, 22.46f, 68.56f);
  assert(!deserializeJson(d, out + 4));
  assert(d.size() == 18 && d["seq"] == 2 && d["ready"] == true && d["phase"] == "idle");
  assert(d["airC"].is<float>() && d["humidity"].is<float>());
  for (const char* bad : {"true", "3.1", R"("3")", "-1", "null"}) {
    std::string frame(start);
    frame.replace(frame.find(R"("drainSec":3)") + 11, 1, bad);
    assert(!p.receive(frame.c_str(), c, 2000, full));
  }
  assert(p.receive(start, c, 2000, full));
  assert(c.drain() && !p.receive(start, c, 2000, full));
  assert(!p.receive(R"(awc!{"boot":"0123456789abcdef","seq":1,"op":"stop"})", c, 2001, full));
  assert(p.receive(R"(awc!{"boot":"0123456789abcdef","seq":2,"op":"stop"})", c, 2001, full));
  assert(!c.fill() && !c.drain());
  p.report(out, sizeof(out), c, full, -41, 50);
  assert(!deserializeJson(d, out + 4));
  assert(d["phase"] == "fault" && d["fault"] == "stopped" && d["elapsedMs"] == 1);
  assert(d["run"] == "12345678-1234-4567-8abc-000000001234" && d.size() == 16);
  for (int i = 0; i < 9; ++i) p.report(out, sizeof(out), c, full, 30, 101);
  assert(!deserializeJson(d, out + 4));
  assert(d["seq"] == 12 && d.size() == 16);
  assert(!p.receive(R"(awc!{"boot":"0123456789abcdef","seq":3,"op":"arm"})", c, 3000, full));
  assert(p.receive(R"(awc!{"boot":"0123456789abcdef","seq":4,"op":"arm"})", c, 3000, full));
  const char* hb = R"(awc!{"boot":"0123456789abcdef","seq":12,"op":"heartbeat"})";
  assert(p.receive(hb, c, 4000, full));
  assert(!p.receive(hb, c, 13000, full));
  c.sample(14000, full);
  assert(c.phase() == Phase::Locked);
}

int main() {
  lines();
  protocol();
  puts("water-change: serial parsing, reports, replay protection and heartbeat passed");
}
