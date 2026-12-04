# GrowingHome 采购清单（美国 · 110 V）

> 参考价为 2026-12 美国零售价（USD，未含税），下单前以商品页为准；已有的饲养设备可以直接复用。
> Hub 用现有 MacBook（常年插电、不合盖、不自动睡眠），不再买树莓派。
> 在线可勾选版：[GrowingHome 采购清单（美国）](https://claude.ai/artifact/KXeheBVTbwCtxNj7JhMD3f)

## 汇总

| 阶段 | 合计（USD） | 说明 |
| --- | --- | --- |
| P1 MVP | $656 | 其中智能化部分 $361（控制盒、传感器、摄像头、插座、喂食器；Hub 用现有 MacBook），其余是饲养设备和工具 |
| P2 水质与健康 | $138 | TDS、浊度、UV、pH、称重、风扇，可按需挑选 |
| P3 自动换水 | $105 | 两只水泵、两个插座、储水桶 |
| **全部合计** | **$899** | |

## 采购建议

1. **智能插座选 Shelly Plug US Gen4**，买 4 个（加热棒、晒灯、UVB、过滤器各一个）。它走本地 HTTP API，不依赖云端，插座里还能存兜底定时；Kasa、Govee 等强依赖云的不建议。
2. **摄像头选支持 RTSP 的 Tapo C110**，不用 USB 摄像头。摄像头装在缸边，MacBook 不在缸边，网络摄像头不用拉线；它直出 H.264，Hub 只转发不转码。在 Tapo App 里开启「摄像头账号」即可使用 RTSP。
3. **液位传感器 XKC-Y25-NPN 必须配 4 路电平转换模块（BSS138）。** 部分 NPN 版本的高电平就是供电电压（5 V），直接接 ESP32 可能损坏引脚。
4. **所有模块都选「已焊排针」或「带端子」的版本**，配合 ESP32 螺丝端子扩展板，全程不用焊接。
5. **加热棒选 Aqueon Pro 50W**：防爆外壳、自带温控、过热自动断电，正好当硬件兜底；温控旋钮设在物种上限。
6. **UVB 选 Zoo Med ReptiSun T5 HO 14 寸灯罩**（含 12 寸 5.0 灯管），长度刚好配 40 cm 的缸；灯管每 12 个月更换。
7. **Hub 用现有 MacBook，省下树莓派套件约 $149。** 要求：常年插着电源、不合盖，在「电池」设置里打开「使用电源适配器且显示器关闭时，防止自动进入睡眠」。Hub 程序在 Mac 上直接用 Python 运行，不用 Docker；macOS 自动更新可能会重启电脑，所以 Hub 要设成开机自动运行。MacBook 不需要放在缸边，和插座、ESP32、摄像头在同一个 Wi-Fi 里就行。以后如果这台 MacBook 要换掉或带出门，再买树莓派 5 套件，代码不用改。
8. **GFCI 不能省**：墙上插座不是 GFCI 的话，买 GFCI 延长线或便携式 GFCI 适配器。
9. **WiFi 喂食器下单前确认支持 Smart Life / Tuya App**，出料口能调到龟粮颗粒大小。
10. **工具一起买**：万用表（联调第一步要用）、测温枪（校准晒点）、厨房秤（每周称龟）。

## P1 MVP（$656）

| 模块 | 物品 | 推荐型号 / 亚马逊搜索关键词 | 数量 | 单价 | 小计 | 必要性 | 说明 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Hub | 主机 | 现有 MacBook（复用，不用买） | 1 | $0 | $0 | 必需 | 常年插电、不合盖、关闭自动睡眠；Hub 程序直接用 Python 运行 |
| Hub | 转接头 | USB-C to USB-A adapter（2 片装） | 1 | $8 | $8 | 推荐 | Mac 只有 USB-C 口时用它连 ESP32 烧录；部分 ESP32 板的 USB-C 口缺少识别电阻，用 C 对 C 线可能不通电 |
| Core | ESP32 开发板 | ESP32-DevKitC-32E 38-pin USB-C（2 片装） | 1 | $15 | $15 | 必需 | 留一片备用 |
| Core | 螺丝端子扩展板 | ESP32 38 pin breakout board screw terminal | 1 | $10 | $10 | 必需 | 免焊接的关键：带 5V / 3.3V 电源轨 |
| Core | 防水接线盒 | IP65 junction box 6x4x3 in with cable glands | 1 | $15 | $15 | 必需 | 装 ESP32，挂在缸后高于水面处 |
| Core | 水温探头 ×2 | DS18B20 waterproof probe 5-pack with adapter module | 1 | $12 | $12 | 必需 | 选带转接板（含上拉电阻）的套装；两只装缸里做冗余 |
| Core | 温湿度 | SHT31 or SHT40 temperature humidity sensor module (pre-soldered) | 1 | $10 | $10 | 必需 | 装在顶罩内侧，避开灯光直射 |
| Core | 晒点红外测温 | MLX90614 GY-906 infrared sensor 3.3V | 1 | $15 | $15 | 必需 | 选 3.3V 版；对准晒台 |
| Core | 非接触液位 | XKC-Y25-NPN 5-12V non-contact liquid level sensor | 2 | $12 | $24 | 必需 | 低水位、高水位各一只，贴缸外壁 |
| Core | 电平转换 | 4-channel logic level converter BSS138 (pre-soldered) | 1 | $8 | $8 | 必需 | 液位传感器 5V 输出经它转成 3.3V 再进 ESP32 |
| Core | 漏水检测 | water leak / rain sensor module LM393 | 1 | $7 | $7 | 必需 | 3.3V 供电，放缸底托盘或地面 |
| Core | 线材与 USB 电源 | Dupont jumper wires + 5V 2A USB charger + USB-C cable | 1 | $15 | $15 | 必需 | 5V 电源给缸边的 ESP32 常年供电；数据线选 USB-A 转 USB-C |
| 视觉 | 摄像头 | TP-Link Tapo C110（支持 RTSP） | 1 | $30 | $30 | 必需 | 开启「摄像头账号」用 RTSP，直出 H.264 |
| 视觉 | 摄像头支架 | camera gooseneck clamp mount | 1 | $12 | $12 | 推荐 | 夹在缸沿，45° 俯视晒台和水面 |
| 电源 | 智能插座 ×4 | Shelly Plug US Gen4 | 4 | $25 | $100 | 必需 | 本地 API 不依赖云，可存兜底定时 |
| 电源 | 漏电保护 | GFCI extension cord / portable GFCI adapter | 1 | $25 | $25 | 必需 | 墙上插座已是 GFCI 可省 |
| 电源 | 插排 | surge protector power strip (outlets spaced for smart plugs) | 1 | $15 | $15 | 推荐 | 插在 GFCI 之后 |
| 喂食 | WiFi 喂食器 | Smart Life / Tuya WiFi automatic fish feeder | 1 | $40 | $40 | 必需 | 确认支持 Smart Life / Tuya App，出料口可调 |
| 饲养设备 | 加热棒 | Aqueon Pro Adjustable Heater 50W | 1 | $45 | $45 | 必需 | 防爆、68–88°F 可调、过热自动断电；旋钮设到物种上限 |
| 饲养设备 | 加热棒保护罩 | aquarium heater guard | 1 | $8 | $8 | 推荐 | 防止乌龟啃咬和碰撞 |
| 饲养设备 | UVB 灯 | Zoo Med ReptiSun T5 HO Terrarium Hood 14 in（含 12 in 5.0 灯管） | 1 | $60 | $60 | 必需 | 长度配 40 cm 缸；灯管每 12 个月换 |
| 饲养设备 | 晒灯与灯罩 | 50W basking spot bulb + 5.5 in deep dome clamp lamp with guard | 1 | $30 | $30 | 必需 | 晒点偏热就换 40W 或 25W |
| 饲养设备 | 网盖 | 16 x 16 in screen lid / stainless mesh | 1 | $25 | $25 | 推荐 | 防逃，也防灯具掉进水里 |
| 饲养设备 | 晒台 | Zoo Med Turtle Dock (small) | 1 | $20 | $20 | 必需 | |
| 饲养设备 | 过滤器 | Zoo Med Turtle Clean 15 (TC-30) | 1 | $50 | $50 | 必需 | 适合 15 加仑以内，约 79 GPH；放在与缸底同高处 |
| 饲养设备 | 水质稳定剂 | Seachem Prime（除氯 / 氯胺） | 1 | $10 | $10 | 必需 | 美国自来水多用氯胺，换水必加 |
| 工具 | 测温枪 | infrared thermometer gun | 1 | $20 | $20 | 推荐 | 校准晒点红外传感器 |
| 工具 | 厨房秤 | digital kitchen scale 0.1 g | 1 | $12 | $12 | 推荐 | 每周称一次龟，在 App 里记录 |
| 工具 | 万用表 | basic digital multimeter | 1 | $15 | $15 | 推荐 | 联调清单第一步要用 |

## P2 水质与健康（$138）

| 模块 | 物品 | 推荐型号 / 亚马逊搜索关键词 | 数量 | 单价 | 小计 | 必要性 | 说明 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 水质 | TDS 传感器 | DFRobot Gravity Analog TDS Sensor | 1 | $12 | $12 | 推荐 | 看换水后的涨幅判断何时换水 |
| 水质 | 浊度传感器 | DFRobot Gravity Analog Turbidity Sensor SEN0189 | 1 | $10 | $10 | 可选 | 探头上半部不防水 |
| 水质 | 分压模块 | 0-25V voltage sensor module | 1 | $6 | $6 | 可选 | 浊度 5V 输出经它 1:5 分压 |
| 水质 | UV 传感器 | LTR390 UV sensor module | 1 | $10 | $10 | 推荐 | 跟踪 UVB 灯管衰减趋势 |
| 水质 | pH 传感器 | DFRobot Gravity Analog pH Sensor V2 kit | 1 | $40 | $40 | 可选 | 需定期用缓冲液校准 |
| 水质 | 信号隔离 | DFRobot Gravity Analog Signal Isolator | 1 | $15 | $15 | 可选 | TDS 和 pH 同缸使用时需要 |
| 健康 | 称重套件 | 5kg load cell + HX711 kit with acrylic plates | 1 | $15 | $15 | 可选 | 装在晒台干区下方 |
| 环境 | 排风扇 | USB fan + Shelly Plug US Gen4 | 1 | $30 | $30 | 可选 | 湿度过高或气温过高时启动 |

## P3 自动换水（$105）

| 模块 | 物品 | 推荐型号 / 亚马逊搜索关键词 | 数量 | 单价 | 小计 | 必要性 | 说明 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 换水 | 潜水泵 ×2 | small submersible pump 80-160 GPH 110V | 2 | $15 | $30 | 必需 | 一只排水、一只补水 |
| 换水 | 智能插座 ×2 | Shelly Plug US Gen4 | 2 | $25 | $50 | 必需 | |
| 换水 | 储水桶与软管 | 5 gallon bucket with lid + 3/8 in vinyl tubing | 1 | $25 | $25 | 必需 | 桶里放提前加过稳定剂的水 |

## 价格与型号来源

- [Shelly Plug US Gen4](https://us.shelly.com/pages/automate-everything)：零售价 $24.99；文档见 [Shelly 官方说明](https://www.shelly.com/it/blogs/documentazione/shelly-plug-us-gen4)
- [Zoo Med ReptiSun T5 HO Terrarium Hood（PetSmart）](https://www.petsmart.com/reptile/environmental-control-and-lighting/bulbs-and-lamps/zoo-med-reptisun-t5-50-high-output-terrarium-hood-86818.html)：14 寸灯罩，容纳 12 寸灯管
- [Zoo Med Turtle Clean 15](https://zoomed.com/?p=914)：适合 15 加仑以内的龟缸，约 79 GPH
- [Aqueon Pro 可调加热棒](https://aqueon.com/products/heating/pro-adjustable-aquarium-heater)：68–88 °F、防爆、过热自动断电
- 其余电子模块为常见通用件，价格取亚马逊同类商品的常见区间
