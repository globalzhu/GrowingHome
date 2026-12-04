// 复制为 secrets.h 后填写。secrets.h 已在 .gitignore 里，不会被提交。
#pragma once

#define WIFI_SSID      "your-wifi"
#define WIFI_PASSWORD  "your-wifi-password"

#define MQTT_HOST      "192.168.1.10"   // Hub（树莓派）的局域网 IP
#define MQTT_PORT      1883
#define MQTT_USER      ""                // Mosquitto 没开密码就留空
#define MQTT_PASSWORD  ""

#define OTA_PASSWORD   "change-me"
