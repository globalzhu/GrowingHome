// GrowingHome Core 固件
// - 每 TELEMETRY_INTERVAL_MS 上报一次传感器读数到 MQTT：gh/<home>/node/<node>/telemetry
// - 数字输入（水位、漏水）变化时立即上报 event，并在本地执行联锁（关闭继电器）
// - 接收 gh/<home>/node/<node>/cmd：relay / tare / calibrate / interval / reboot
// - 遗嘱消息：掉线时 Hub 会收到 {"state":"offline"}
#include <Arduino.h>
#include <WiFi.h>
#include <ArduinoOTA.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <Wire.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <Adafruit_SHT31.h>
#include <Adafruit_MLX90614.h>
#include <Adafruit_LTR390.h>
#include <HX711.h>
#include <math.h>

#include "config.h"
#include "secrets.h"
#ifdef GH_LIVE_MIC
#include "microphone.h"
#endif

WiFiClient netClient;
PubSubClient mqtt(netClient);
Preferences prefs;
OneWire oneWire(PIN_ONEWIRE);
DallasTemperature ds(&oneWire);
Adafruit_SHT31 sht;
Adafruit_MLX90614 mlx;
Adafruit_LTR390 ltr;
HX711 scale;

bool hasSht = false, hasMlx = false, hasLtr = false, hasScale = false, otaStarted = false;
DeviceAddress probes[2];
int probeCount = 0;
uint32_t telemetryInterval = TELEMETRY_INTERVAL_MS;
uint32_t lastTelemetry = 0, lastDsRequest = 0, lastWifiTry = 0, lastMqttTry = 0, lastInputPoll = 0;
bool dsPending = false;
float waterTemp[2] = {NAN, NAN};
bool interlock = false;

String topicBase, topicTelemetry, topicStatus, topicEvent, topicCmd, topicAck;

// ---------------------------------------------------------------- 继电器
struct Relay { const char* name; int pin; bool on; uint32_t offAtMs; };
Relay relays[] = {{"fan", PIN_RELAY_FAN, false, 0}, {"aux", PIN_RELAY_AUX, false, 0}};
const int RELAY_COUNT = sizeof(relays) / sizeof(relays[0]);

void writeRelay(Relay& r, bool on, uint32_t durationS = 0) {
  if (!ENABLE_RELAYS) return;
  r.on = on;
  digitalWrite(r.pin, (on ^ RELAY_ACTIVE_LOW) ? HIGH : LOW);
  uint32_t d = durationS > 0 ? min<uint32_t>(durationS, RELAY_MAX_ON_S) : RELAY_MAX_ON_S;
  r.offAtMs = on ? millis() + d * 1000UL : 0;
}

Relay* findRelay(const char* name) {
  for (int i = 0; i < RELAY_COUNT; i++)
    if (strcmp(relays[i].name, name) == 0) return &relays[i];
  return nullptr;
}

// ---------------------------------------------------------------- 数字输入（去抖）
struct DigitalIn { const char* name; int pin; bool activeLow; bool alarmWhenActive; bool enabled; bool alarm; uint8_t same; bool last; };
DigitalIn inputs[] = {
  // 低水位传感器装在最低水位处：「检测不到水」才是告警
  {"level_low", PIN_LEVEL_LOW, LEVEL_ACTIVE_LOW, false, ENABLE_LEVEL, false, 0, false},
  // 高水位传感器装在目标水位上方：「检测到水」就是告警
  {"level_high", PIN_LEVEL_HIGH, LEVEL_ACTIVE_LOW, true, ENABLE_LEVEL, false, 0, false},
  {"leak", PIN_LEAK, LEAK_ACTIVE_LOW, true, ENABLE_LEAK, false, 0, false},
};
const int INPUT_COUNT = sizeof(inputs) / sizeof(inputs[0]);

void publishEvent(const char* type, bool value) {
  JsonDocument doc;
  doc["type"] = type;
  doc["value"] = value;
  char buf[128];
  size_t n = serializeJson(doc, buf, sizeof(buf));
  mqtt.publish(topicEvent.c_str(), (const uint8_t*)buf, n, false);
}

void applyInterlocks() {
  bool leak = inputs[2].alarm, high = inputs[1].alarm, low = inputs[0].alarm;
  interlock = leak || high || low;
  if (leak || high) {
    Relay* aux = findRelay("aux");
    if (aux && aux->on) writeRelay(*aux, false);  // 本地立即停泵，不等 Hub
  }
}

void pollInputs() {
  for (int i = 0; i < INPUT_COUNT; i++) {
    DigitalIn& in = inputs[i];
    if (!in.enabled) continue;
    bool active = digitalRead(in.pin) == (in.activeLow ? LOW : HIGH);
    bool alarm = in.alarmWhenActive ? active : !active;
    if (alarm == in.last) {
      if (in.same < 3) in.same++;
    } else {
      in.same = 0;
      in.last = alarm;
    }
    if (in.same >= 3 && alarm != in.alarm) {  // 连续 3 次（约 0.6 秒）一致才认
      in.alarm = alarm;
      applyInterlocks();
      if (mqtt.connected()) publishEvent(in.name, alarm);
    }
  }
}

// ---------------------------------------------------------------- 模拟量
float medianMilliVolts(int pin, int n = 15) {
  int v[25];
  n = min(n, 25);
  for (int i = 0; i < n; i++) { v[i] = analogReadMilliVolts(pin); delay(2); }
  for (int i = 1; i < n; i++) {  // 插入排序
    int k = v[i], j = i - 1;
    while (j >= 0 && v[j] > k) { v[j + 1] = v[j]; j--; }
    v[j + 1] = k;
  }
  return (float)v[n / 2];
}

float readTds(float tempC) {
  float volts = medianMilliVolts(PIN_TDS) / 1000.0f;
  float t = isnan(tempC) ? 25.0f : tempC;
  float cv = volts / (1.0f + 0.02f * (t - 25.0f));  // 温度补偿
  return (133.42f * cv * cv * cv - 255.86f * cv * cv + 857.39f * cv) * 0.5f * TDS_K_VALUE;
}

float readPh() {
  float mv = medianMilliVolts(PIN_PH);
  float neutral = prefs.getFloat("ph7", 1500.0f), acid = prefs.getFloat("ph4", 2032.44f);
  float slope = (7.0f - 4.0f) / ((neutral - 1500.0f) / 3.0f - (acid - 1500.0f) / 3.0f);
  float intercept = 7.0f - slope * (neutral - 1500.0f) / 3.0f;
  return slope * (mv - 1500.0f) / 3.0f + intercept;
}

// ---------------------------------------------------------------- 传感器初始化
void discoverWaterProbes() {
  ds.begin();
  probeCount = 0;
  for (int i = 0; i < min(2, (int)ds.getDeviceCount()); i++) {
    if (!ds.getAddress(probes[i], i)) break;
    ds.setResolution(probes[i], 11);
    ++probeCount;
  }
  if (probeCount == 2 && memcmp(probes[0], probes[1], 8) > 0) {  // 按地址排序，保证 1/2 号固定
    DeviceAddress tmp;
    memcpy(tmp, probes[0], 8); memcpy(probes[0], probes[1], 8); memcpy(probes[1], tmp, 8);
  }
  ds.setWaitForConversion(false);
}

void initSensors() {
  Wire.begin(PIN_SDA, PIN_SCL);
  discoverWaterProbes();
  hasSht = sht.begin(0x44);
  hasMlx = mlx.begin();
  hasLtr = ltr.begin();
  if (hasLtr) {
    ltr.setMode(LTR390_MODE_UVS);
    ltr.setGain(LTR390_GAIN_18);
    ltr.setResolution(LTR390_RESOLUTION_20BIT);
  }
  if (ENABLE_HX711) {
    scale.begin(PIN_HX_DOUT, PIN_HX_SCK);
    scale.set_scale(prefs.getFloat("hx_scale", 420.0f));
    scale.set_offset(prefs.getLong("hx_offset", 0));
    hasScale = true;
  }
  Serial.printf("probes=%d sht=%d mlx=%d ltr=%d\n", probeCount, hasSht, hasMlx, hasLtr);
}

void putNum(JsonDocument& doc, const char* key, float v, int digits = 2) {
  if (isnan(v) || isinf(v)) { doc[key] = nullptr; return; }
  float p = powf(10.0f, digits);
  doc[key] = roundf(v * p) / p;
}

// ---------------------------------------------------------------- 上报
void publishTelemetry() {
  JsonDocument doc;
  doc["node"] = NODE_ID;
  doc["fw"] = FW_VERSION;
  doc["uptime"] = millis() / 1000;
  doc["rssi"] = WiFi.RSSI();
  putNum(doc, "water_temp_1", waterTemp[0]);
  putNum(doc, "water_temp_2", waterTemp[1]);
  float wt = !isnan(waterTemp[0]) ? waterTemp[0] : waterTemp[1];
  putNum(doc, "air_temp", hasSht ? sht.readTemperature() : NAN);
  putNum(doc, "air_humidity", hasSht ? sht.readHumidity() : NAN, 1);
  putNum(doc, "bask_temp", hasMlx ? (float)mlx.readObjectTempC() : NAN);
  float uvi = NAN;
  if (hasLtr && ltr.newDataAvailable()) uvi = ltr.readUVS() / LTR390_UV_SENSITIVITY;
  putNum(doc, "uv_index", uvi);
  putNum(doc, "tds", ENABLE_TDS ? readTds(wt) : NAN, 0);
  putNum(doc, "turbidity_v", ENABLE_TURBIDITY ? medianMilliVolts(PIN_TURBIDITY) / 1000.0f * TURBIDITY_DIVIDER : NAN, 3);
  putNum(doc, "ph", ENABLE_PH ? readPh() : NAN);
  putNum(doc, "weight_g", (hasScale && scale.is_ready()) ? scale.get_units(5) : NAN, 1);
  for (int i = 0; i < INPUT_COUNT; i++) {
    if (inputs[i].enabled) doc[inputs[i].name] = inputs[i].alarm;
    else doc[inputs[i].name] = nullptr;
  }
  JsonObject r = doc["relay"].to<JsonObject>();
  for (int i = 0; i < RELAY_COUNT; i++) r[relays[i].name] = relays[i].on;
  char buf[768];
  size_t n = serializeJson(doc, buf, sizeof(buf));
  mqtt.publish(topicTelemetry.c_str(), (const uint8_t*)buf, n, false);
}

void ack(const char* id, bool ok, const char* msg) {
  JsonDocument doc;
  doc["id"] = id;
  doc["ok"] = ok;
  doc["msg"] = msg;
  char buf[200];
  size_t n = serializeJson(doc, buf, sizeof(buf));
  mqtt.publish(topicAck.c_str(), (const uint8_t*)buf, n, false);
}

// ---------------------------------------------------------------- 命令
void onMessage(char* topic, byte* payload, unsigned int length) {
  JsonDocument cmd;
  if (deserializeJson(cmd, payload, length)) return;
  const char* id = cmd["id"] | "";
  const char* action = cmd["action"] | "";
  if (strcmp(action, "relay") == 0) {
    Relay* r = findRelay(cmd["target"] | "");
    if (!r || !ENABLE_RELAYS) { ack(id, false, "no such relay"); return; }
    bool on = cmd["state"] | false;
    if (on && strcmp(r->name, "aux") == 0 && (inputs[1].alarm || inputs[2].alarm)) {
      ack(id, false, "interlock: leak or high level");
      return;
    }
    writeRelay(*r, on, cmd["duration_s"] | 0);
    ack(id, true, on ? "on" : "off");
  } else if (strcmp(action, "tare") == 0 && hasScale) {
    scale.tare(10);
    prefs.putLong("hx_offset", scale.get_offset());
    ack(id, true, "tared");
  } else if (strcmp(action, "calibrate") == 0 && strcmp(cmd["sensor"] | "", "ph") == 0) {
    float point = cmd["point"] | 7.0f;
    float mv = medianMilliVolts(PIN_PH);
    prefs.putFloat(point > 5.5f ? "ph7" : "ph4", mv);
    ack(id, true, point > 5.5f ? "ph7 saved" : "ph4 saved");
  } else if (strcmp(action, "interval") == 0) {
    telemetryInterval = constrain((uint32_t)(cmd["seconds"] | 10), 5U, 300U) * 1000UL;
    ack(id, true, "interval set");
  } else if (strcmp(action, "reboot") == 0) {
    ack(id, true, "rebooting");
    delay(200);
    ESP.restart();
  } else {
    ack(id, false, "unknown action");
  }
}

// ---------------------------------------------------------------- 连接
void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) {
    if (!otaStarted) {
      Serial.printf("Wi-Fi connected, IP=%s\n", WiFi.localIP().toString().c_str());
      ArduinoOTA.setHostname(HOSTNAME);
      ArduinoOTA.setPassword(OTA_PASSWORD);
      ArduinoOTA.begin();
      otaStarted = true;
    }
    return;
  }
  if (millis() - lastWifiTry > 10000) {
    lastWifiTry = millis();
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }
}

void ensureMqtt() {
  if (!MQTT_HOST[0] || WiFi.status() != WL_CONNECTED || mqtt.connected()) return;
  if (millis() - lastMqttTry < 5000) return;
  lastMqttTry = millis();
  String clientId = String(HOSTNAME) + "-" + String((uint32_t)ESP.getEfuseMac(), HEX);
  const char* user = strlen(MQTT_USER) ? MQTT_USER : nullptr;
  const char* pass = strlen(MQTT_PASSWORD) ? MQTT_PASSWORD : nullptr;
  if (mqtt.connect(clientId.c_str(), user, pass, topicStatus.c_str(), 1, true, "{\"state\":\"offline\"}")) {
    JsonDocument doc;
    doc["state"] = "online";
    doc["fw"] = FW_VERSION;
    doc["ip"] = WiFi.localIP().toString();
    char buf[160];
    size_t n = serializeJson(doc, buf, sizeof(buf));
    mqtt.publish(topicStatus.c_str(), (const uint8_t*)buf, n, true);
    mqtt.subscribe(topicCmd.c_str(), 1);
    for (int i = 0; i < INPUT_COUNT; i++)
      if (inputs[i].enabled) publishEvent(inputs[i].name, inputs[i].alarm);
  }
}

// ---------------------------------------------------------------- 主流程
void setup() {
#ifdef GH_LIVE_MIC
  Serial.setTxBufferSize(4096);
  Serial.begin(921600);
#else
  Serial.begin(115200);
#endif
  pinMode(PIN_LED, OUTPUT);
  for (int i = 0; i < INPUT_COUNT; i++) pinMode(inputs[i].pin, INPUT_PULLUP);
  if (ENABLE_RELAYS)
    for (int i = 0; i < RELAY_COUNT; i++) { pinMode(relays[i].pin, OUTPUT); writeRelay(relays[i], false); }
  prefs.begin("gh", false);

  topicBase = String("gh/") + HOME_ID + "/node/" + NODE_ID;
  topicTelemetry = topicBase + "/telemetry";
  topicStatus = topicBase + "/status";
  topicEvent = topicBase + "/event";
  topicCmd = topicBase + "/cmd";
  topicAck = topicBase + "/ack";

  initSensors();
  WiFi.mode(WIFI_STA);
  WiFi.setHostname(HOSTNAME);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWifiTry = millis();
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(1024);
  mqtt.setKeepAlive(30);
  mqtt.setCallback(onMessage);
#ifdef GH_LIVE_MIC
  mic::begin();
#endif
}

void loop() {
  uint32_t now = millis();
  ensureWifi();
  ensureMqtt();
  mqtt.loop();
  if (otaStarted) ArduinoOTA.handle();

  if (now - lastInputPoll >= 200) {
    lastInputPoll = now;
    pollInputs();
  }
  for (int i = 0; i < RELAY_COUNT; i++)  // 继电器本地到时自动关
    if (relays[i].on && relays[i].offAtMs && (int32_t)(now - relays[i].offAtMs) >= 0) writeRelay(relays[i], false);

  // DS18B20 非阻塞：先请求转换，500 ms 后读取
  if (!dsPending && now - lastDsRequest >= telemetryInterval - 600) {
    // 启动时总线未就绪则重扫；已有探头的地址和次序保持固定。
    if (probeCount == 0) discoverWaterProbes();
    ds.requestTemperatures();
    lastDsRequest = now;
    dsPending = true;
  }
  if (dsPending && now - lastDsRequest >= 500) {
    for (int i = 0; i < 2; i++) waterTemp[i] = i < probeCount ? ds.getTempC(probes[i]) : NAN;
    if (probeCount > 0 && isfinite(waterTemp[0]) && waterTemp[0] >= -55.0f && waterTemp[0] <= 125.0f) {
      Serial.printf("probe_1_c=%.3f\n", waterTemp[0]);
    } else {
      Serial.println("probe_1_c=unavailable");
    }
    dsPending = false;
  }

  if (now - lastTelemetry >= telemetryInterval && mqtt.connected()) {
    lastTelemetry = now;
    publishTelemetry();
  }

  // 状态灯：正常 1 秒慢闪；联锁触发 200 ms 快闪；未连上 MQTT 常亮
  uint32_t period = interlock ? 200 : 1000;
  digitalWrite(PIN_LED, !mqtt.connected() ? HIGH : ((now / period) % 2 ? HIGH : LOW));
#ifdef GH_LIVE_MIC
  mic::poll(millis());
#endif
}
