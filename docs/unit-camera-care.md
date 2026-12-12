# 缸边摄像头和智能养殖

在 PC 后台打开「饲养单元」，选中实际的缸。先从设备台账确认 C110 入库及检测结果，再在本单元硬件套装中选用该资产。单元摄像头直播可选一个本缸摄像头，并勾选可以进入这个画面的爱宠页面。启用采集且不勾选爱宠时，只供管理员分析。修改直播设置后，旧采集密钥及旧播放授权失效。

缸边需有一台可持续运行 Python 3 和带 libx264 的 FFmpeg 的电脑。在 Tapo App 的高级设置中建立「摄像机账号」，确认同一局域网可读取 stream2。用权限为 600 的本地 JSON 文件保存后台显示的 endpoint、key，补充 rtsp 字段，例如 `rtsp://CAMERA_USER:CAMERA_PASSWORD@CAMERA_LAN_IP:554/stream2`。账号密码中的 URL 特殊字符须编码。运行 `python3 edge/gateway/unit_camera.py /path/to/unit-camera.json`。采集机通过 HTTPS 主动向 ECS 推视频，如需推送现场声音，在该单元的采集配置中加入 `"audio": true` 并重启采集。旧配置继续仅推画面。开启后，有声摄像头使用 AAC 音轨，无音轨的摄像头仍可推画面。客户端可在直播间切换静音，日记仅保存视频。ECS 服务使用 FFmpeg 从每日三段直播切片中保留视频轨。建议用操作系统服务管理采集进程。断线恢复时会重新建流；密钥轮换后需更新配置并重启采集。

手机登录后，在已开放的爱宠作品上点直播间。停播、资产移出套装、摄像头故障时服务端拒绝新的媒体请求。终端可能播完已缓冲的片段。同一饲养单元的爱宠共用现场画面。

## 服务端模型配置

由 ECS 管理员执行 `sudoedit /etc/ghstaff/bailian.env`，在 `DASHSCOPE_API_KEY=` 后填写百炼模型 API Key。文件由 root 管理并设为 600，保存后执行 `sudo systemctl restart ghstaff`。杭州 ECS 已配置北京推理接入点，默认模型为 `qwen3.7-flash`。凭据须能访问该接入点及所选模型。其他地域设置同地域业务空间的 `GH_CARE_BASE_URL` 和有权限调用的 `GH_CARE_MODEL`。其他兼容视觉平台可设 `GH_CARE_PROVIDER=openai_compat`、`GH_CARE_BASE_URL`、`GH_CARE_MODEL` 和 `OPENAI_COMPAT_API_KEY`。URL 填到 API 版本目录，省略 chat/completions。密钥只保存在服务端。

PC 后台「饲养单元 → 智能养殖 → 所有饲养单元的分析模型」支持切换模型。点击「验证并使用」会用一条固定的测试消息验证调用权限和 JSON 输出。验证成功后，新分析使用新设置，正在运行的分析和历史记录保留提交时的型号。若平台尚未开放某个型号，或密钥缺少权限，当前选择继续生效。

在所选饲养单元打开「智能养殖」，填写饲养安排、上次进食等已知事实并提交。只取选用设备、同网关近十分钟可信实测值和近期摄像头抽帧，审核记录保存采集时间和资产编号。模型不可用或无新证据时提示原因。管理员可复核投喂、健康观察、晒背灯三项建议，把待办纳入本单元计划。采纳只登记人工照护任务。未获取水温、晒台温度或个体行为时，管理员应补测或现场检查。

[百炼 API Key 配置](https://help.aliyun.com/zh/model-studio/get-api-key/) · [百炼服务地域](https://help.aliyun.com/zh/model-studio/regions/) · [Tapo 摄像机 RTSP 设置](https://www.tapo.com/us/faq/34/)

### 同缸 USB 水温探头

缸边 Mac 可运行 `edge/gateway/unit_water.py`（Python 3、pyserial），与摄像头采集程序共用权限为 600 的本机配置。增加 `serial_port`（ESP32 的 USB 串口）、`water_asset`（该单元选用且已入库、检测正常的 GH-015 实物编号）和 `water_state`（两个进程均可读的私有绝对文件路径）。固件在每次完成温度转换后，通过 115200 串口发送一行 `probe_1_c=数值`。采集机只处理打开串口以后的样本，断线后自动重新打开；端口名改变时需更新配置。

启动两项采集并保持 Mac 唤醒。视频使用支持 drawtext 的 FFmpeg，可通过 `water_font` 指定支持中文的字体文件。水温超过 30 秒未更新时叠字显示等待探头，云端停止将其作为当前温度。PC 的「单元摄像头直播 → 刷新状态」显示资产号、温度和采样时间。已安装的懒阳窝可从已开放爱宠的直播间查看画面叠字；小比兜按小时保留该时段最后一次有效观测。云端重新保存直播设置会轮换两个采集进程共用的凭据。
