# 涂鸦首次配网与 GrowingHome 接管

MacBook 运行 Hub。涂鸦 Wi-Fi 排插和喂食器由 Hub 在局域网直接控制。ESP32 继续通过 MQTT 上传传感器数据，Tapo C110 继续通过 go2rtc 提供画面。日常在 GrowingHome 查看、开关和喂食，Hub 无需保存涂鸦云账号或云 API 密钥。

先看[中国大陆设备清单](GrowingHome-采购清单-中国.md)。只有支持 TinyTuya 本地读写的固件才适用。先用空插孔、测试灯和空料仓验收。保存映射后，下一轮控制就可能开关设备或执行到期的投喂计划。

## 1. 准备 MacBook

在仓库根目录运行下列命令。使用 Python 3.11 或更高版本，已有虚拟环境可直接激活。已有配置文件会保留。

```bash
cd hub
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
test -f config.yaml || cp config.example.yaml config.yaml
```

打开 `hub/config.yaml`，保留已有的摄像头、物种和 MQTT 设置。对照[接线说明](hardware.md)确认 ESP32 上报的节点名与 `mqtt.node_id` 一致。中国大陆建议将时区设为 `Asia/Shanghai`。

- 全新安装保留 `devices: {}`。旧版示例中有四个 Shelly 地址及占位喂食器，先从本机配置删除这些示例项。已经接入的其他设备可以保留。YAML 中的用途不会被 App 覆盖。
- 在 MacBook 启动本地 MQTT 服务和 go2rtc。装好低水位和漏水传感器，确认加热棒自带独立温控、防干烧，墙插回路有漏电保护。排插远离水面和地面，避免串接。
- 把 `simulation` 改为 `false`，模拟模式不连接实物。配置管理员令牌，例如在 Mac 的 zsh 中执行下列命令。用密码管理器保存这个令牌，重启时仍需提供。另设 `GH_VIEWER_TOKEN` 可限制只读访问。

```bash
read -rs 'GH_ADMIN_TOKEN?输入自选的管理员令牌：'
export GH_ADMIN_TOKEN
python -m growinghome --config config.yaml
```

首次建议在 MacBook 浏览器打开 [GrowingHome](http://127.0.0.1:8080)，在设置里填写管理员令牌。只在本机或受保护的连接中输入密钥。不要把 Hub 端口直接开放到公网。

## 2. 给每台设备取得一次本地密钥

1. 在涂鸦智能或 Smart Life 中将排插、喂食器分别接入家庭 Wi-Fi，确认各路能分控。给两台设备分别保留路由器 DHCP 地址。关闭与 GrowingHome 重复的计划，尤其是重复投喂和自动开加热。保留经过验证的灯具本地关断保护。
2. 按[涂鸦关联设备说明](https://developer.tuya.com/cn/docs/iot/link-devices?id=Ka471nu1sfmkl)在开发者平台关联同一 App 账号。数据中心须匹配账号地区。另开终端，激活同一虚拟环境，按 [TinyTuya 向导](https://github.com/jasonacox/tinytuya#setup-wizard---getting-local-keys) 获取每台设备的 ID 和 16 字节本地密钥。

```bash
# 在 hub 目录下
source .venv/bin/activate
umask 077
mkdir -p data/commissioning
cd data/commissioning
python -m tinytuya wizard
```

3. 从向导生成的 `devices.json` 中找到对应的 `id` 和 `key`。向导的文件含敏感信息，妥善保管并避免分享或提交。完成后关闭涂鸦 App，避免它占用设备连接。重新配网或重置可能使旧密钥失效。

## 3. 在 GrowingHome 绑定排插

1. 进入 **设备 → 涂鸦接入 → 搜索局域网**。选择排插，或手动输入设备 ID、私有 IPv4 和协议版本。没有搜到时检查网络隔离、防火墙和 Wi-Fi 广播，协议版本可用 `python -m tinytuya scan` 查询。
2. 点 **读取数据点**。使用上述默认路径时，可将密钥留空，Hub 会按设备 ID 从数据目录的 `commissioning/devices.json` 读取。也可以手动输入本地密钥。该操作只查询状态。DP 是设备内部的功能编号，同一型号的不同固件也可能不同。
3. 用实体按键只改变一个空插孔，再点一次读取，找出状态随之变化的布尔 DP。依次确认加热棒、晒背灯、UVB 灯和过滤器。不要绑定总控、USB 或倒计时，未用的插孔保持“不接管”。部分 3.2 固件仅响应特定编号，未读到实际开关时不要猜测。
4. 有计量时展开 **选填计量数据**。原始值乘倍率得到 W 或 kWh，按产品定义核对。若只有整排总量，在任一用途下仅填写一次，选择“整排合计”。没有可靠计量数据时留空。
5. 点 **保存并接管**，确认映射。Hub 对同一排插每轮集中读一次，写入后再查对应状态。回读失败时显示“待确认”。设备报开不代表负载一定工作，需同时观察实际设备。

在 **已接入设备** 中可更换 IP、更新密钥或调整映射。空白密钥沿用原值。移除设备或取消某路用途会停止管理该路，保持当时通断状态。先安排好供电。App 配置单独存入数据目录的 `tuya.local.json`，在 macOS 上仅当前用户可读写，文件含明文密钥。接口不返回已存密钥。

## 4. 单独添加喂食器

选择“添加新设备”，输入喂食器自己的连接参数，读取状态，选择“喂食器”。按厂家或开发平台的功能定义填写手动投喂 DP。有些投喂 DP 只写不读。整数份数模式发送一次份数，布尔触发模式每份发送一次真值。需要其他编码的设备不适用。

先空仓试转，再用接料杯在 **直播** 页手动投喂一份，称重校准。不要让出料落入缸中。发出指令后未收到确认，先看实际出料，避免重复喂食。Hub 不自动重发未确认的投喂命令。检查过滤器暂停后能否自行恢复出水。

## 5. 上线验收

- 断开外网，保留家庭 Wi-Fi。验证每一路开关和状态、喂食、重启后的映射及各设备来电行为。测试灯具在 Hub 停机后能否自行关闭。涂鸦固件可能仍会访问云端，Hub 本地控制并不会自动阻断这种流量。
- App 绑定的加热、过滤在 Hub 启动后等待首次有效低水位读数。触发低水位后让 ESP32 离线，再重启 Hub，验证这两路仍关断。低水位、高水位和漏水告警分别等待有效正常遥测解除。空值和旧的 MQTT 保留遥测不能解除保护。
- 切断局域网或关闭 MacBook 时，Hub 无法给排插发命令。漏电保护、加热棒温控及防干烧仍须独立有效。完成[验收清单](GrowingHome-采购清单-中国.md#无人值守前的验收)再交给自动控制。
