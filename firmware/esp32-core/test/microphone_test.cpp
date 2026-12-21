#include <assert.h>
#include <stdint.h>
#include <stdio.h>

#include "microphone.h"

int main() {
  mic::Converter converter;
  int32_t words[mic::FrameSamples] = {};
  int16_t pcm[mic::FrameSamples] = {};
  static_assert(sizeof(pcm) == 640, "Gateway expects 20 ms of mono PCM");
  for (int i = 0; i < mic::FrameSamples; ++i) words[i] = (i % 2 ? 1 : -1) * 256;
  for (int i = 0; i < 4096; i += mic::FrameSamples) assert(!converter.convert(words, pcm));

  // Ignore the unclocked low byte and a fixed offset, including a stuck line.
  for (int i = 0; i < mic::FrameSamples; ++i) words[i] = 0x123400 + (i % 256);
  assert(!converter.convert(words, pcm));
  for (int16_t value : pcm) assert(value == 0);

  words[1] += 16000 * 256;
  words[2] -= 16000 * 256;
  words[3] = INT32_MAX;
  words[4] = INT32_MIN;
  assert(converter.convert(words, pcm));
  assert(pcm[0] == 0 && pcm[1] == 1000 && pcm[2] < -1000);
  assert(pcm[3] == INT16_MAX && pcm[4] == INT16_MIN);
  for (auto &word : words) word = 0;
  assert(!converter.convert(words, pcm));
  words[1] = 256 * 1600;
  assert(converter.convert(words, pcm) && pcm[0] == 0 && pcm[1] == 100);
  puts("INMP441 startup, offset removal, PCM gain, saturation and recovery passed");
}
