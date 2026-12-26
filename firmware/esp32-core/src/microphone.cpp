#include <Arduino.h>
#include <driver/i2s_std.h>
#include <libb64/cencode.h>

#include "microphone.h"

namespace mic {
namespace {
i2s_chan_handle_t rx = nullptr;
Converter converter;
uint32_t lastData = 0;
int32_t words[FrameSamples];
int16_t pcm[FrameSamples];
constexpr char Prefix[] = "mic_pcm=";
constexpr int EncodedSize = (sizeof(pcm) + 2) / 3 * 4;
char line[sizeof(Prefix) - 1 + EncodedSize + 1];
}  // namespace

void begin() {
  lastData = millis();
  i2s_chan_config_t chan = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_1, I2S_ROLE_MASTER);
  chan.dma_frame_num = FrameSamples;
  i2s_std_config_t cfg = {};
  cfg.clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(SampleRate);
  // L/R is grounded. Both 32-bit slots are clocked, DMA only copies the left.
  cfg.slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_MONO);
  cfg.gpio_cfg.mclk = I2S_GPIO_UNUSED;
  cfg.gpio_cfg.bclk = GPIO_NUM_14;
  cfg.gpio_cfg.ws = GPIO_NUM_13;
  cfg.gpio_cfg.dout = I2S_GPIO_UNUSED;
  cfg.gpio_cfg.din = GPIO_NUM_36;
  if (i2s_new_channel(&chan, nullptr, &rx) != ESP_OK) {
    rx = nullptr;
    return;
  }
  if (i2s_channel_init_std_mode(rx, &cfg) != ESP_OK || i2s_channel_enable(rx) != ESP_OK) {
    i2s_del_channel(rx);
    rx = nullptr;
    return;
  }
  converter = Converter{};
  memcpy(line, Prefix, sizeof(Prefix) - 1);
}

void poll(uint32_t now, int reserveBytes, bool allowRestart) {
  static uint32_t previous = 0;
  if (now == previous) return;
  previous = now;
  if (!rx) {
    if (allowRestart && now - lastData >= 5000) begin();
    return;
  }
  // No wait and at most one DMA frame per call. Temperature and commands run first.
  size_t bytes = 0;
  i2s_channel_read(rx, words, sizeof(words), &bytes, 0);
  if (bytes != sizeof(words)) {
    if (allowRestart && now - lastData >= 2000) {
      i2s_channel_disable(rx);
      i2s_del_channel(rx);
      rx = nullptr;
      lastData = now;
    }
    return;
  }
  lastData = now;
  if (!converter.convert(words, pcm) || Serial.availableForWrite() < int(sizeof(line)) + reserveBytes) return;
  // The ESP32 is little endian. One complete ASCII line cannot split a probe reading.
  const int n = base64_encode_chars(reinterpret_cast<const char *>(pcm), sizeof(pcm),
                                    line + sizeof(Prefix) - 1);
  if (n != EncodedSize) return;
  line[sizeof(line) - 1] = '\n';
  Serial.write(reinterpret_cast<const uint8_t *>(line), sizeof(line));
}
}  // namespace mic
