// USB 专用换水固件，只适用于本文件的引脚和高有效泵驱动，不能沿用 MQTT 版的接线。
#include <Arduino.h>
#include <DallasTemperature.h>
#include <OneWire.h>
#include <Wire.h>
#include <esp_system.h>

#include "water_protocol.h"
#ifdef GH_LIVE_MIC
#include "microphone.h"
#endif

namespace {
constexpr int DrainPin = 16, FillPin = 17;
constexpr int LowPin = 25, HighPin = 26, Leak1Pin = 27, Leak2Pin = 23;
constexpr int TankPin = 32, FreshPin = 33, WastePin = 18;
constexpr uint8_t ShtAddress = 0x44;
constexpr uint32_t SampleMs = 10000;
constexpr size_t ReportBytes = 512;

char boot[17];
awc::Protocol protocol(boot);
awc::Controller controller;
awc::LineReader reader;
OneWire oneWire(4);
DallasTemperature probes(&oneWire);
DeviceAddress waterProbe;
bool hasProbe = false;
bool hasWire = false;
float airC = NAN, humidity = NAN;

awc::Inputs readInputs() {
  // 两只 XKC 与两路漏水均低有效。三个常闭浮球正常接地，断线按报警。
  return {digitalRead(LowPin) == LOW, digitalRead(HighPin) == LOW,
          digitalRead(TankPin) == HIGH, digitalRead(FreshPin) == HIGH,
          digitalRead(WastePin) == HIGH, digitalRead(Leak1Pin) == LOW,
          digitalRead(Leak2Pin) == LOW};
}

void applyPumps() {
  // 始终先关后开。复位/引导期间靠驱动输入的外部下拉保持关闭。
  const bool drain = controller.drain(), fill = controller.fill();
  if (!drain || fill) digitalWrite(DrainPin, LOW);
  if (!fill || drain) digitalWrite(FillPin, LOW);
  if (drain && !fill) digitalWrite(DrainPin, HIGH);
  if (fill && !drain) digitalWrite(FillPin, HIGH);
}

void pollControl() {
  controller.sample(millis(), readInputs());
  applyPumps();
  // 限制每次处理的字节数，噪声或半行不能阻塞液位采样。
  for (int i = 0; i < 256 && Serial.available(); ++i) {
    const char* line = reader.push(static_cast<char>(Serial.read()));
    if (line) {
      protocol.receive(line, controller, millis(), readInputs());
      applyPumps();
    }
  }
}

// SHT3x-DIS 数据手册表 9、20。单次测量禁用时钟延展，稍后独立读取并检查两个 CRC。
bool validShtWord(const uint8_t* word) {
  uint8_t crc = 0xff;
  for (int i = 0; i < 2; ++i) {
    crc ^= word[i];
    for (int bit = 0; bit < 8; ++bit) {
      crc = (crc & 0x80) ? (crc << 1) ^ 0x31 : crc << 1;
    }
  }
  return crc == word[2];
}

void sampleAir(uint32_t now) {
  static uint32_t since = 0;
  static bool pending = false, first = true;
  if (!hasWire) return;
  if (pending && now - since >= 20) {
    pending = false;
    uint8_t raw[6];
    airC = humidity = NAN;
    if (Wire.requestFrom(ShtAddress, sizeof(raw)) != sizeof(raw)) return;
    for (auto& b : raw) b = Wire.read();
    if (validShtWord(raw) && validShtWord(raw + 3)) {
      airC = -45 + 175.0f * ((raw[0] << 8) | raw[1]) / 65535;
      humidity = 100.0f * ((raw[3] << 8) | raw[4]) / 65535;
    }
  } else if (!pending && (first || now - since >= SampleMs)) {
    first = false;
    Wire.beginTransmission(ShtAddress);
    Wire.write(0x24);
    Wire.write(0x00);
    pending = Wire.endTransmission() == 0;
    if (!pending) airC = humidity = NAN;
    since = millis();
  }
}

void sampleWater(uint32_t now) {
  static uint32_t since = 0;
  static bool pending = false, first = true;
  if (pending && now - since >= 800) {
    pending = false;
    const float waterC = hasProbe ? probes.getTempC(waterProbe) : NAN;
    if (isfinite(waterC) && waterC >= -55 && waterC <= 125) {
      Serial.printf("probe_1_c=%.3f\n", waterC);
    } else {
      hasProbe = false;
      Serial.println("probe_1_c=unavailable");
    }
  } else if (!pending && (first || now - since >= SampleMs)) {
    first = false;
    if (!hasProbe) hasProbe = probes.getAddress(waterProbe, 0);
    if (hasProbe) probes.requestTemperatures();
    since = millis();
    pending = true;
  }
}
}  // namespace

void setup() {
  pinMode(DrainPin, OUTPUT);
  digitalWrite(DrainPin, LOW);
  pinMode(FillPin, OUTPUT);
  digitalWrite(FillPin, LOW);
  for (int pin : {LowPin, HighPin, TankPin, FreshPin, WastePin, Leak1Pin, Leak2Pin}) {
    pinMode(pin, INPUT_PULLUP);
  }
  snprintf(boot, sizeof(boot), "%08lx%08lx", (unsigned long)esp_random(), (unsigned long)esp_random());
#ifdef GH_LIVE_MIC
  Serial.setTxBufferSize(4096);
  Serial.begin(921600);
#else
  Serial.setTxBufferSize(1024);
  Serial.begin(115200);
#endif
  probes.begin();
  probes.setWaitForConversion(false);
  hasWire = Wire.begin(21, 22);
  if (hasWire) Wire.setTimeOut(10);
#ifdef GH_LIVE_MIC
  mic::begin();
#endif
  enableLoopWDT();
}

void loop() {
  static uint32_t lastReport = 0;
  pollControl();
  sampleAir(millis());
  pollControl();
  sampleWater(millis());
  const auto in = readInputs();
  const uint32_t now = millis();
  controller.sample(now, in);
  applyPumps();
  if (now - lastReport >= 500 && Serial.availableForWrite() >= int(ReportBytes)) {
    char out[ReportBytes];
    const size_t length = protocol.report(out, sizeof(out), controller, in, airC, humidity);
    if (length) Serial.write(reinterpret_cast<const uint8_t*>(out), length);
    lastReport = now;
  }
#ifdef GH_LIVE_MIC
  // 串口只有本循环写入。先执行联锁并发完整报告，再尝试发送一帧音频。
  // 留出下次控制报告和水温行的空间，收音故障恢复推迟到泵停转后。
  mic::poll(millis(), ReportBytes + 32, !controller.drain() && !controller.fill());
#endif
  delay(1);
}
