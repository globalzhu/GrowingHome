#pragma once

#include <stdint.h>
#include <string.h>

// 独立于 Arduino，时间由调用方传入。所有计时均使用无符号差，跨 millis() 回绕有效。
namespace awc {

enum class Phase { Locked, Idle, Drain, Settle, Fill, Done, Fault };
enum class Op { Arm, Heartbeat, Start, Stop };

struct Inputs {
  bool lowWet, highWet, tankHigh, freshLow, wasteHigh, leak1, leak2;

  const char* alarm() const {
    if (leak1) return "leak_1";
    if (leak2) return "leak_2";
    if (tankHigh) return "tank_high";
    if (freshLow) return "fresh_low";
    if (wasteHigh) return "waste_high";
    if (highWet && !lowWet) return "level_conflict";
    return nullptr;
  }
};

inline bool validRun(const char* run) {
  if (!run || strlen(run) != 36) return false;
  for (int i = 0; i < 36; ++i) {
    const char c = run[i];
    if (i == 8 || i == 13 || i == 18 || i == 23) {
      if (c != '-') return false;
    } else if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) {
      return false;
    }
  }
  return true;
}

class Controller {
 public:
  static constexpr uint32_t HeartbeatMs = 10000;
  static constexpr uint32_t CooldownMs = 15 * 60 * 1000;
  static constexpr uint32_t StableMs = 2000;
  static constexpr uint32_t MidMs = 100;
  static constexpr uint32_t SettleMs = 2000;
  static constexpr uint32_t ConfirmMs = 1000;

  Phase phase() const { return phase_; }
  const char* fault() const { return fault_; }
  const char* run() const { return run_; }
  uint32_t elapsedMs() const { return elapsed_; }
  bool drain() const { return phase_ == Phase::Drain; }
  bool fill() const { return phase_ == Phase::Fill && !confirming_; }
  bool ready() const {
    return (phase_ == Phase::Idle || phase_ == Phase::Done) && fullStable_ && !cooldown_;
  }

  // 每次采样后先应用输出。硬联锁和终点不等待滤波，确认窗口全程关泵。
  void sample(uint32_t now, const Inputs& in) {
    const char* alarm = in.alarm();
    if (alarm || !in.lowWet || !in.highWet) {
      full_ = false;
    } else if (!full_) {
      full_ = true;
      fullSince_ = now;
    }
    fullStable_ = full_ && now - fullSince_ >= StableMs;
    if (cooldown_ && now - started_ >= CooldownMs) cooldown_ = false;
    if (phase_ == Phase::Locked || phase_ == Phase::Fault) return;

    if (active()) elapsed_ = now - started_;
    if (alarm) return fail(alarm);
    if (now - lastCommand_ >= HeartbeatMs) {
      if (active()) return fail("heartbeat_timeout");
      phase_ = Phase::Locked;
      return;
    }

    // 两只 XKC 同时失电时，GPIO 可能先后几毫秒变干。不能把瞬间的中间态当作有效行程。
    if ((phase_ == Phase::Drain || phase_ == Phase::Fill) &&
        in.lowWet && !in.highWet && !crossedMid_) {
      crossedMid_ = true;
      midSince_ = now;
    }
    const uint32_t age = now - stageSince_;
    switch (phase_) {
      case Phase::Drain:
        if (age >= drainLimit_) return fail("drain_timeout");
        if (crossedMid_ && in.highWet) return fail("level_unstable");
        if (!in.lowWet) {  // highWet 已由 level_conflict 排除
          if (!crossedMid_ || now - midSince_ < MidMs) return fail("level_unstable");
          phase_ = Phase::Settle;
          stageSince_ = now;
        }
        break;
      case Phase::Settle:
        if (in.lowWet || in.highWet) return fail("level_unstable");
        if (age >= SettleMs) {
          phase_ = Phase::Fill;
          crossedMid_ = false;
          stageSince_ = now;
        }
        break;
      case Phase::Fill:
        if (crossedMid_ && !in.lowWet) return fail("level_unstable");
        if (confirming_) {
          if (!in.lowWet || !in.highWet) return fail("level_unstable");
          if (age >= ConfirmMs) phase_ = Phase::Done;
        } else if (age >= fillLimit_) {
          return fail("fill_timeout");
        } else if (in.highWet) {
          if (!crossedMid_ || now - midSince_ < MidMs) return fail("level_unstable");
          confirming_ = true;
          stageSince_ = now;
        }
        break;
      default: break;
    }
  }

  // 串口层先验证 boot 与序号。每条命令都先处理最新输入及超时，迟到的心跳不能续命。
  bool command(uint32_t now, const Inputs& in, Op op, const char* id = nullptr,
               uint32_t drainSec = 0, uint32_t fillSec = 0) {
    const bool wasActive = active();
    sample(now, in);
    if (op == Op::Stop) {
      if (active()) fail("stopped");
      else if (phase_ != Phase::Fault) phase_ = Phase::Locked;
      return true;
    }
    if (op == Op::Arm) {
      if (wasActive || in.alarm()) return false;
      phase_ = Phase::Idle;
      run_ = nullptr;
      fault_ = nullptr;
      elapsed_ = 0;
    } else if (op == Op::Start) {
      if (!ready() || !validRun(id) || drainSec < 3 || drainSec > 120 ||
          fillSec < 3 || fillSec > 120) return false;
      for (const auto& seen : recent_) {
        if (strcmp(seen, id) == 0) return false;
      }
      run_ = strcpy(recent_[next_], id);
      next_ = (next_ + 1) % HistorySize;
      started_ = stageSince_ = now;
      cooldown_ = true;
      crossedMid_ = false;
      confirming_ = false;
      drainLimit_ = drainSec * 1000;
      fillLimit_ = fillSec * 1000;
      elapsed_ = 0;
      phase_ = Phase::Drain;
    } else if (op != Op::Heartbeat || phase_ == Phase::Locked || phase_ == Phase::Fault) {
      return false;
    }
    lastCommand_ = now;
    return true;
  }

 private:
  bool active() const {
    return phase_ == Phase::Drain || phase_ == Phase::Settle || phase_ == Phase::Fill;
  }
  void fail(const char* reason) {
    phase_ = Phase::Fault;
    fault_ = reason;
  }

  // 最短 15 分钟一次，至少覆盖本次开机最近 24 小时。复位后必须重新解锁。
  static constexpr size_t HistorySize = 96;
  char recent_[HistorySize][37] = {};
  size_t next_ = 0;
  const char* run_ = nullptr;
  const char* fault_ = nullptr;
  Phase phase_ = Phase::Locked;
  bool full_ = false, fullStable_ = false, cooldown_ = false;
  bool crossedMid_ = false, confirming_ = false;
  uint32_t fullSince_ = 0, started_ = 0, stageSince_ = 0, lastCommand_ = 0;
  uint32_t midSince_ = 0, drainLimit_ = 0, fillLimit_ = 0, elapsed_ = 0;
};
}  // namespace awc
