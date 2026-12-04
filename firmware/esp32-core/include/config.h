// GrowingHome Core：引脚与功能开关。接线说明见 docs/hardware.md。
#pragma once

#define FW_VERSION      "0.1.0"
#define HOME_ID         "home1"
#define NODE_ID         "core1"
#define HOSTNAME        "gh-core1"

// ---- 引脚（ESP32-DevKitC 38 针）----
#define PIN_ONEWIRE     4    // DS18B20 ×2
#define PIN_SDA         21   // SHT31 / MLX90614 / LTR390
#define PIN_SCL         22
#define PIN_TDS         34   // 仅输入，ADC1
#define PIN_TURBIDITY   35   // 仅输入，ADC1（经 0–25V 电压检测模块 1:5 分压）
#define PIN_PH          33   // ADC1
#define PIN_LEVEL_LOW   25   // XKC-Y25-NPN 经电平转换模块
#define PIN_LEVEL_HIGH  26
#define PIN_LEAK        27   // 水浸模块 DO
#define PIN_RELAY_FAN   16   // 可选
#define PIN_RELAY_AUX   17   // 可选（例如 12V 小水泵）
#define PIN_HX_DOUT     18   // 可选
#define PIN_HX_SCK      19
#define PIN_LED         2

// ---- 功能开关：模拟量传感器无法自动识别，装了再打开 ----
#define ENABLE_TDS        0
#define ENABLE_TURBIDITY  0
#define ENABLE_PH         0
#define ENABLE_HX711      0
#define ENABLE_LEVEL      1
#define ENABLE_LEAK       1
#define ENABLE_RELAYS     0

// ---- 极性 ----
// XKC-Y25-NPN：检测到液体时输出被拉低（经电平转换后仍为低）。若你的模块相反，改为 0。
#define LEVEL_ACTIVE_LOW  1
// 常见水浸模块（LM393）：湿了 DO 输出低。
#define LEAK_ACTIVE_LOW   1
// 继电器模块低电平触发填 1。
#define RELAY_ACTIVE_LOW  1

// ---- 参数 ----
#define TELEMETRY_INTERVAL_MS  10000
#define TURBIDITY_DIVIDER      5.0f    // 电压检测模块的分压比
#define TDS_K_VALUE            1.0f    // TDS 校准系数（用标准液校准后修改）
#define LTR390_UV_SENSITIVITY  2300.0f // 增益 18x、20 位分辨率时的灵敏度；读数只作相对趋势
#define RELAY_MAX_ON_S         3600    // 继电器单次最长开启时间（本地兜底）
