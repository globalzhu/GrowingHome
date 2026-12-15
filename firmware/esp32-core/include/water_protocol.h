#pragma once

#include <ArduinoJson.h>
#include <math.h>
#include "water_change.h"

namespace awc {

inline const char* phaseName(Phase phase) {
  switch (phase) {
    case Phase::Locked: return "locked";
    case Phase::Idle: return "idle";
    case Phase::Drain: return "drain";
    case Phase::Settle: return "settle";
    case Phase::Fill: return "fill";
    case Phase::Done: return "done";
    case Phase::Fault: return "fault";
  }
  return "fault";
}

// 一行一条命令，坏行整行丢弃。不能让超长行的尾段被当作新指令。
class LineReader {
 public:
  const char* push(char c) {
    if (c == '\n') {
      if (length_ && data_[length_ - 1] == '\r') --length_;
      data_[length_] = '\0';
      const bool valid = !overflow_ && length_ != 0;
      length_ = 0;
      overflow_ = false;
      return valid ? data_ : nullptr;
    }
    if (!c || length_ == sizeof(data_) - 1) overflow_ = true;
    if (!overflow_) data_[length_++] = c;
    return nullptr;
  }

 private:
  char data_[256];
  size_t length_ = 0;
  bool overflow_ = false;
};

class Protocol {
 public:
  explicit Protocol(const char* boot) : boot_(boot) {}

  // 返回完整的 awc=... 行，长度含换行。过小的缓冲区不发半包。
  size_t report(char* out, size_t capacity, const Controller& ctl, const Inputs& in,
                float airC = NAN, float humidity = NAN) {
    JsonDocument doc;
    doc["boot"] = boot_;
    doc["seq"] = issued_ + 1;
    doc["phase"] = phaseName(ctl.phase());
    doc["run"] = ctl.run();
    doc["fault"] = ctl.fault();
    doc["lowWet"] = in.lowWet;
    doc["highWet"] = in.highWet;
    doc["tankHigh"] = in.tankHigh;
    doc["freshLow"] = in.freshLow;
    doc["wasteHigh"] = in.wasteHigh;
    doc["leak1"] = in.leak1;
    doc["leak2"] = in.leak2;
    doc["drain"] = ctl.drain();
    doc["fill"] = ctl.fill();
    doc["elapsedMs"] = ctl.elapsedMs();
    doc["ready"] = ctl.ready();
    if (airC >= -40 && airC <= 125 && humidity >= 0 && humidity <= 100) {
      doc["airC"] = roundf(airC * 100) / 100;
      doc["humidity"] = roundf(humidity * 100) / 100;
    }
    if (doc.overflowed() || capacity < measureJson(doc) + 6) return 0;
    memcpy(out, "awc=", 4);
    size_t n = 4 + serializeJson(doc, out + 4, capacity - 4);
    out[n++] = '\n';
    out[n] = '\0';
    ++issued_;
    return n;
  }

  bool receive(const char* line, Controller& ctl, uint32_t now, const Inputs& in) {
    if (strncmp(line, "awc!{", 5) != 0) return false;
    // 此协议只用 ASCII 标识符和整数，无嵌套或转义。拒绝额外 JSON 或尾随内容。
    const char* end = strchr(line, '}');
    if (!end || end[1] || strchr(line, '\\') || strchr(line, '\'')) return false;
    JsonDocument doc;
    if (deserializeJson(doc, line + 4, DeserializationOption::NestingLimit(1))) return false;
    const JsonObjectConst obj = doc.as<JsonObjectConst>();
    // 各字段的合法值均不含冒号。重复键会被 ArduinoJson 覆盖，不能接受这种歧义。
    size_t fields = 0;
    for (const char* p = line + 5; *p; ++p) {
      if (*p == ':') ++fields;
    }
    if (fields != obj.size()) return false;
    const char* boot = obj["boot"].as<const char*>();
    const char* op = obj["op"].as<const char*>();
    if (!boot || strcmp(boot_, boot) || !op || !obj["seq"].is<uint32_t>()) return false;
    const uint32_t seq = obj["seq"].as<uint32_t>();
    if (!seq || seq > issued_ || issued_ - seq > 8 || seq < consumed_) return false;

    Op action;
    if (!strcmp(op, "arm")) action = Op::Arm;
    else if (!strcmp(op, "heartbeat")) action = Op::Heartbeat;
    else if (!strcmp(op, "start")) action = Op::Start;
    else if (!strcmp(op, "stop")) action = Op::Stop;
    else return false;
    if (action != Op::Stop && seq == consumed_) return false;  // 同帧急停优先
    if (action == Op::Start) {
      if (obj.size() != 6 || !obj["drainSec"].is<uint32_t>() || !obj["fillSec"].is<uint32_t>() ||
          !validRun(obj["run"].as<const char*>())) return false;
    } else if (obj.size() != 3) {
      return false;
    }
    // 即使当前液位不满足，拒绝的启动请求也不能稍后以原序号重放。
    consumed_ = seq;
    return ctl.command(now, in, action, obj["run"].as<const char*>(),
                       obj["drainSec"].as<uint32_t>(), obj["fillSec"].as<uint32_t>());
  }

 private:
  const char* boot_;
  uint32_t issued_ = 0, consumed_ = 0;
};
}  // namespace awc
