# 硬件接线与联调指南（美国 · 免焊接版）

> 使用两台 JT-180 和 DFR0473 的单元请直接看[双泵换水专用引脚表](water-change.md#引脚与输入方向)。下方通用 MQTT 版中 GPIO16、17、18、23、32、33 的用途与换水版不同。

> **中国大陆 220 V 国标版**按[中国采购清单](GrowingHome-采购清单-中国.md)选择市电设备，按[涂鸦接入指南](tuya.md)配置六位分控排插和喂食器。下图的水位接线适用于 XKC-Y25-NPN 配电平转换板。改用 SEN0715 时，先查看中国清单中的供电与固件要求。

## 1. 接线图（ESP32-DevKitC 38 针 + 螺丝端子扩展板）

```text
                    ┌──────────────── ESP32 螺丝端子扩展板 ────────────────┐
 5V USB 电源 ──────▶│ 5V   3V3   GND                                         │
                    │                                                          │
 DS18B20 ×2 ───────▶│ GPIO4  （经 DS18B20 转接板，自带 4.7k 上拉，3.3V 供电）  │
 SHT31  ┐           │                                                          │
 MLX90614├─ I²C ───▶│ GPIO21 SDA / GPIO22 SCL（3.3V 供电，三个模块并联）       │
 LTR390 ┘           │                                                          │
 XKC 低水位 ─┐      │                                                          │
 XKC 高水位 ─┴ 5V ─▶ 电平转换 BSS138（HV=5V, LV=3.3V）─▶ GPIO25 / GPIO26        │
 水浸模块 DO ──────▶│ GPIO27 （模块 3.3V 供电）                                │
 TDS（进阶）───────▶│ GPIO34                                                   │
 浊度（进阶）─▶ 0–25V 电压检测模块 ─▶ GPIO35                                   │
 pH（可选）────────▶│ GPIO33                                                   │
 继电器（可选）◀────│ GPIO16 风扇 / GPIO17 辅助泵                              │
 HX711（可选）─────▶│ GPIO18 DOUT / GPIO19 SCK                                 │
                    └──────────────────────────────────────────────────────────┘
```

- 所有模块的 GND 都接到扩展板 GND。
- XKC-Y25-NPN 用 5V 供电（棕 +5V、蓝 GND、黑/黄 信号，以说明书为准），信号先进电平转换模块的 HV 侧，LV 侧再接 ESP32。
- **上电前**用万用表量一遍进 ESP32 的信号脚：任何时候都不能超过 3.3 V。
- 模拟量传感器（TDS、浊度、pH）装上后，在 `firmware/esp32-core/include/config.h` 里把对应 `ENABLE_*` 改成 1。

## 2. 烧录 ESP32

1. 安装 VS Code 和 PlatformIO 插件，打开 `firmware/esp32-core`。
2. 复制 `include/secrets.example.h` 为 `include/secrets.h`，填 WiFi、Hub 的 IP、OTA 密码。
3. USB 线连电脑，点 PlatformIO 的 Upload；串口监视器（115200）里能看到 `probes=2 sht=1 mlx=1 ...`。
4. 之后可以用 OTA 无线升级（见 `platformio.ini` 注释）。

## 3. Shelly Plug US Gen4

1. 用 Shelly Smart Control App 配网，或连接插座自己的热点 `ShellyPlugUSG4-xxxx` 后打开 `http://192.168.33.1` 配网。
2. 在路由器里给每个插座做 **DHCP 地址保留**，把 IP 填进 `hub/config.yaml` 的 `devices`。
3. 在浏览器打开 `http://<插座IP>/rpc/Switch.GetStatus?id=0`，能看到 `output` 和 `apower` 就说明本地 API 正常。
4. 每个插座的「上电状态」：加热棒、过滤器设为「开」，两盏灯设为「恢复上次状态」。
5. 给晒灯和 UVB 灯在插座里各加一条本地定时（例如每天 21:00 关），作为 Hub 死机时的兜底。
6. 如果给插座开启了认证，Hub 目前不支持带认证的 RPC，请把插座放在只有家里设备能访问的网络里。

## 4. 涂鸦 / Smart Life 喂食器

1. 用 Smart Life App 配网并确认能手动喂食。
2. 在 <https://iot.tuya.com> 免费注册开发者账号，创建云项目，关联你的 Smart Life 账号。
3. 在电脑上 `pip install tinytuya`，运行 `python -m tinytuya wizard`，按提示填 API Key，得到每个设备的 `id`、`ip`、`key`、`version`。
4. 找手动喂食的数据点（DP）：运行 `python -m tinytuya scan` 找到设备，再用小脚本打印 `status()`，在 App 里手动喂一次，看哪个 DP 变了（常见是 3 或 101）。
5. 填进 `config.yaml` 的 `devices.feeder`。如果写入份数不起作用，把 `value_mode` 改成 `trigger`。

## 5. Tapo C110 摄像头

1. Tapo App 配网 → 摄像头设置 → 高级设置 → 摄像头账号，设置用户名和密码。
2. 在 `deploy/go2rtc.yaml` 填 `rtsp://用户名:密码@摄像头IP:554/stream1`。
3. 浏览器打开 `http://<hub-ip>:1984/stream.html?src=tank` 能看到画面即可；把这个地址填到 `config.yaml` 的 `camera.live_url`。

## 6. 校准

| 项目 | 方法 |
| --- | --- |
| 两个水温探头 | 放进同一杯水，相差应 ≤ 0.5 ℃ |
| 晒点红外 | 和手持测温枪对准同一点，记录差值；必要时调整灯距 |
| 喂食份量 | 手动喂 1 份，用厨房秤称重，填 `feeder.grams_per_unit` |
| TDS | 用标准液（如 342 ppm）对比，调整 `TDS_K_VALUE` |
| pH | 探头放入 pH 7 缓冲液，Hub 发 `{"action":"calibrate","sensor":"ph","point":7}`；再放 pH 4 缓冲液发 `point: 4` |
| 称重 | 空载时发 `{"action":"tare"}`；放已知重量的物体后修改 `hx_scale` |

MQTT 命令可以用 `mosquitto_pub` 发：

```bash
mosquitto_pub -h <hub-ip> -t gh/home1/node/core1/cmd -m '{"action":"calibrate","sensor":"ph","point":7}'
```
