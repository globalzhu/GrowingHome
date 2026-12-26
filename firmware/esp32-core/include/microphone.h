#pragma once

#include <stdint.h>

namespace mic {
constexpr int SampleRate = 16000;
constexpr int FrameSamples = SampleRate / 50;

// INMP441: left-justified signed 24-bit samples inside 32-bit Philips I²S slots.
// Reject the power-up zeros, remove DC (~80 Hz high pass) and add 24 dB
// before reducing to signed 16-bit PCM. Saturate loud transients, never wrap.
class Converter {
 public:
  bool convert(const int32_t *words, int16_t *pcm) {
    if (warmup > 0) {
      warmup -= FrameSamples;
      return false;
    }
    bool varying = false;
    const int32_t first = words[0] >> 8;
    if (!initialized) {
      dc = first;
      initialized = true;
    }
    for (int i = 0; i < FrameSamples; ++i) {
      const int32_t sample = words[i] >> 8;
      varying |= sample != first;
      const int32_t ac = sample - dc;
      dc += ac / 32;
      const int32_t scaled = ac / 16;
      pcm[i] = scaled > 32767 ? 32767 : scaled < -32768 ? -32768 : scaled;
    }
    // Stuck / unconnected data line: let the receiver substitute silence.
    initialized = varying;
    return varying;
  }

 private:
  int warmup = 4096;  // 2^18 bit clocks at 64 clocks per sample
  int32_t dc = 0;
  bool initialized = false;
};

void begin();
void poll(uint32_t now, int reserveBytes = 128, bool allowRestart = true);
}  // namespace mic
