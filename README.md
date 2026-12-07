# GrowingHome · 智能养龟系统

把一只普通的玻璃龟缸变成可以远程托管的智能龟缸：ESP32 采集水温、晒点温度、水位、漏水和水质，摄像头观察乌龟，**大模型每天生成饲养计划，确定性的规则引擎执行，硬件做兜底**。手机上可以看直播、看数据、批准 AI 的调整。

- 设计方案：[docs/GrowingHome-设计方案.md](docs/GrowingHome-设计方案.md)
- 中国大陆 220 V：[淘宝设备清单与验收](docs/GrowingHome-采购清单-中国.md) · [首次配网和 GrowingHome 接管](docs/tuya.md)
- 采购清单（美国）：[docs/GrowingHome-采购清单-美国.md](docs/GrowingHome-采购清单-美国.md)
- 接线与联调：[docs/hardware.md](docs/hardware.md)

## 浏览器演示版（不用安装）

`python tools/build_demo.py` 会生成 `dist/demo.html`：同一套 Web App，`/api` 由 `web/demo/mock.js` 在页面里模拟（虚拟龟缸、安全规则、计划校验、喂食闸门都按 Hub 的逻辑移植），直接用浏览器打开即可。数据只在页面里，刷新就重来；对话和巡检是按规则生成的演示回答，不调用大模型。

## 没有硬件也能先跑起来

```bash
cd hub
pip install -r requirements.txt
cp config.example.yaml config.yaml        # 默认 simulation: true，AI 用离线 mock
python -m growinghome --config config.yaml
# 打开 http://localhost:8080
```

模拟模式里有一个带热力学模型的虚拟龟缸和一只虚拟龟，时间默认 60 倍速；在「设备」页可以注入漏水、低水位、探头故障，看安全规则怎么处理。

接入真实大模型：在 `config.yaml` 里把 `ai.provider` 改成 `claude` 或 `openai_compat`（通义千问、DeepSeek 等），并设置环境变量 `ANTHROPIC_API_KEY` 或 `OPENAI_COMPAT_API_KEY`。

## 上真实硬件

### MacBook 与涂鸦 Wi-Fi 排插（中国大陆）

保留 ESP32 的 MQTT 传感器和 Tapo C110 的 RTSP 画面。用涂鸦智能或 Smart Life 首次配网并取得本地密钥后，进入 GrowingHome **设备 → 涂鸦接入**，搜索和测试排插，按实测开关编号分配用途，再单独接入喂食器。Hub 通过局域网工作。重新配网后可能需要更新密钥。

按 [接入指南](docs/tuya.md) 设置管理员令牌、切换真机模式并核实水位。原有配置仍支持 Shelly、Tasmota 和手填涂鸦设备。旧版的示例设备不会自动迁移，请先清理未使用的示例地址。

### 树莓派与 Docker

1. 按 [docs/hardware.md](docs/hardware.md) 接线并烧录 `firmware/esp32-core`。
2. 树莓派装好 Docker，`cp hub/config.example.yaml deploy/config/config.yaml`，把 `simulation` 改成 `false`，填好插座、喂食器 IP。
3. `cd deploy && docker compose up -d`，启动 Mosquitto、go2rtc 和 Hub。
4. 按设计方案第 8 节的联调清单逐项验收，再把计划审批从 `manual` 逐步放开到 `confirm_big`。

## 目录

```text
hub/                 Hub 服务（Python 3.11+，Starlette + SQLite）
  growinghome/
    safety.py        安全规则 S1–S10（纯逻辑，有单元测试）
    policy.py        AI 计划的物种边界校验与裁剪
    scheduler.py     计划 → 此刻每个设备的期望状态
    controller.py    控制循环：计划、安全规则、手动覆盖、喂食
    agent/           大模型提供方（Claude / OpenAI 兼容 / Mock）、提示词、管家任务
    devices/         Shelly、Tasmota、涂鸦、ESP32 继电器驱动
    simulator.py     虚拟龟缸
    api.py           HTTP API
  species/           物种参数模板（YAML）
  tests/             单元测试 + 模拟一整天的端到端测试
web/                 PWA 前端（原生 HTML/JS，无需构建）
firmware/esp32-core  ESP32 固件（PlatformIO）
deploy/              docker-compose、Mosquitto、go2rtc
tools/               虚拟 MQTT 节点等调试工具
docs/                设计方案、采购清单、硬件指南
```

## 开发状态（v0.1）

| 部分 | 状态 |
| --- | --- |
| 安全规则、计划校验与审批、控制循环、喂食闸门 | 已实现，有单元测试和端到端测试 |
| 虚拟龟缸与故障注入、Web App 五个页面、告警推送、Docker 部署 | 已实现 |
| 涂鸦排插与喂食器 | 管理员可搜索、绑定、修改和移除设备，支持分路回读及可选功率、电量显示，待具体硬件联调 |
| Shelly / Tasmota / ESP32 继电器驱动、MQTT 桥 | 已实现，待真机联调 |
| AI 管家：每日计划、健康巡检、喂食复核、位置识别、对话、告警解释 | 已实现；Claude / OpenAI 兼容接口还没用真实 API Key 联调 |
| ESP32 固件 | 已写完，还没在 PlatformIO 上编译验证 |
| 周报、本地 YOLO 识别、自动换水流程、App 内新增龟档案、只读分享链接界面、Hub 状态发布到 MQTT | 未实现 |

## 测试

```bash
cd hub && python -m pytest -q
```

## 安全说明

- 加热棒必须选自带温控和过热断电的型号，并把温控旋钮设在物种上限：这是软件之外的最后一道防线。
- 所有市电设备接在 GFCI 漏电保护上，电线做滴水环。
- AI 的健康巡检不是诊断。出现眼睛肿胀、张口呼吸、游泳歪斜、甲壳软化或腐烂、连续拒食，请尽快找爬宠兽医。
- 远程访问前务必设置 `GH_ADMIN_TOKEN`（和需要时的 `GH_VIEWER_TOKEN`）。没有设置令牌时，任何能访问 Hub 的人都能控制设备。
