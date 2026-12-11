# 爱宠家真机验收

此独立 UI 测试项目对已安装的 App 操作，不负责更新爱宠家本体。运行前通过设备列表核对构建号。模拟器和真机请安装带有 `GH_API_ORIGIN=https://petgrowing.com` 的构建，模拟器脚本会检查已安装 App 的配置。签名安装会添加 Apple 的 Acceptance-Runner 测试应用。

* 真机用 `infra/ios-ui/run "$DEVICE_UDID" "$TEAM"`，模拟器用 `infra/ios-ui/run sim "$SIM_UDID"`。可在最后指定一个测试方法。
* `testFeedAndAccountSheet` 验证导航和账号入口。遇到已有会话时保留当前账号，测试不退出登录、不提交表单。
* `testLaunchResponsiveness` 用 XCTest 重复测量到应用可响应的启动耗时。视频首帧需要另行观测播放器，两个数值分别报告。
* `testColdLaunchFriendsInCocoa` 在隔离模拟器上检查三次冷启动、从朋友页返回首页及按住底栏后滑出取消。按用户授权在真机单独选取此用例时，它使用已有登录会话，自动做五轮冷启动。每轮的 `COLD_VISIT` 对应调试包沙盒内的 `tmp/<UUID>.json`。
* 真机采集从按下和松开分别计时。调试参数 `-TrialFriendsPixels` 在屏幕下方显示合成器时标，绿色标记在两秒内匀速移动 256 点。用同一帧内轨道的实际宽度（260 点）换算标记位置，将首张同时显示关注栏目和爱宠资料的屏幕帧对齐到 JSON 中的触摸时间；保留前一帧和采集间隔以说明精度。普通启动不显示时标。
* 每次测试自动创建私有的 `.tools/ios-ui/run.*/Acceptance.xcresult`，包含屏幕操作、截图及成功或失败的原始证据。不要提交账号、测试邀请口令、设备标识、个人截图或完整测试日志。
* 开发构建可通过 `GH_UI_FIXTURE_FILE` 指向仅当前用户可读的 JSON，字段为 `fixture`（隔离 ECS 前缀的 UUID）和 `invite`（仅用于该测试库的邀请码）。脚本生成临时 xctestrun，把夹具传给测试进程，App 仅接收 UUID。夹具模式不得连接正式数据库。会写入账号或状态的测试必须校验隔离数据源。
* Build 5 起 `testTabsAndFormats` 遍历四个底栏、横翻图文、纵滑直播及未开播返回。`testInvitedMemberJourney` 需要夹具库中的首条视频「栗子」的标题为 `验收夹具-<UUID 首 8 位>`（由 PC 编辑器写入）。App 会验证每条隔离响应头中的夹具 UUID。它先在屏幕上核对该水印，再输入随机专用邮箱、密码和邀请，验证点赞收藏关注、取消、消息、退出、重新登录及重启。正式运行自动排除此写入用例。

用 `python3 infra/ios-ui/report.py path/to/Acceptance.xcresult` 生成不含设备 ID 或账号的指标摘要。启动样本使用 app 响应首帧，播放器样本使用自定义 VideoFirstFrame 区间。上下滑场景分列进程内存与滚动卡顿，不将后台取消、空数据或超时当作成功起播。三次样本只能发现明显回退，不能证明所有机型达到相同的 P95，也不能证明与另一款应用性能等价。

游客限制上线后，公开浏览用例遇到受限入口时检查登录引导。testGuestCanOnlyBrowseDiscover 在一次性测试库逐一点击「我的爱宠」、三个受限底栏、关注、点赞、收藏、已认养标签和直播入口，然后继续浏览图文。testAdopterPrivateConversation 使用该库的两个独立测试账户，从头像进入认养人主页发起私信，更换账号回复，然后由原发送人从消息页读取回复。两个用例都先在手机上核对 PC 写入的夹具水印。夹具的 owner 和 neutral 账号仅通过权限为 0600 的临时测试清单传给 XCTest，模拟器和真机注册必须各使用新的单次码。

注册验收会选择用户可见的「显示密码」，在一次性测试账号中输入随机密码，避免测试脚本把按键输入到 iOS 的强密码建议弹窗。注册界面默认仍为隐藏状态。头像和公开主页的测试按当前可见控件的位置执行真实点按，然后校验新画面。测试不会向生产用户发消息。原始测试录像可能显示测试密码或单次码，只保存在本机的忽略目录，不作为可公开材料。

本机内存夹具为每轮邮箱和手机号注册分别签发单次码。`testPhoneInvitationAndPrivateInbox` 使用夹具文件中的 `phoneInvite` 注册手机号、检查新账号的消息列表、验证另一手机号用同码注册失败，再用原手机号登录。`testSearchEmptyResultsAndAppearancePersistence` 检查清除无结果查询后恢复爱宠列表，并在重启后核对主题选中状态。两项均在隔离模式下运行。

给 `infra/checks/mobile-trial-fixture.ts` 传入 `--scale` 会在本机内存库加入 360 只爱宠和 6,000 条含发布及下架状态的作品。`testLargeCatalogueGuestPagingAndMemberSearch` 验证游客跨过第 24 张卡片、反向滑回、收藏时登录并回到原片。随后在会员搜索中翻页、快速改词，核对未发布的第 6,000 条作品不可见，打开已发布的第 5,995 条作品并关注和收藏，再回到原片并从个人收藏重开该作品。夹具计数器同时核对首页续页、搜索分页、互动应答大小，以及这些操作是否触发整库读取。
