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

### 趣味日记

用已安装 Debug 包的独立模拟器设置 `GH_CAMERA_SIM`，设置 `FFMPEG` 并构建 PC 后台后，运行 `node --import tsx infra/checks/unit-camera.ts --ios --diary`。该用例只连接本机内存库和文件摄像头。在 PC 隐藏并重新展示日记，确认片单与三张照片同时撤回。随后在模拟器检查同一篇日记的字幕进度、图文翻页、回看和视频切换。用 `node --import tsx infra/checks/live-quality.ts --2k --1s` 检查三段合并后的静音片逐帧一致性和三张原尺寸照片。

### Build 31 首页直播与房间动态

用独立测试模拟器和本机内存库执行下方的 `unit-camera.ts --ios`。在 PC 夹具的观众账号与 iOS 主播账号之间，用本机信号逐步触发进场、关注、送礼和回复。先核对 iOS 收到上一步提示，再发下一步，避免用固定等待时间来猜测画面状态。保留关注与取消关注、礼物连送、榜单折叠、直播广场和工具菜单的 UI 断言。

首页先展示直播预览，检查同缸只有一个头像和一个直播入口，关注状态在同缸两个页面同步。点击头像后用另一账号核对预览者未被计入观众，再点击大图进房。关掉房间后检查回到直播预览并从观看记录选到同一饲养单元，切回「遇见」继续原来的播放、清屏、旋转、切档和超时恢复验收。

### Build 30 作品与直播互动

只在独立的本机模拟器和内存库运行下列用例。使用带钥匙串权限的 Debug 构建，勿指定个人云端模拟器。

- 用 `node --import tsx infra/checks/mobile-trial-fixture.ts --publication-ui` 启动本地发布夹具。等待浏览器就绪，向 `infra/ios-ui/run sim "$SIM_UDID" testLivePublicationFromPC` 传入对应的 `GH_UI_FIXTURE_FILE` 和 `GH_TRIAL_LOCAL_PORT`。此用例会实际通过隔离 PC 后台发布短视频和图文，分别点赞、收藏、评论、重开评论区、删除留言并撤销标记，再检查编辑和撤回。每次重跑使用新夹具。
- 下方 `unit-camera.ts --ios` 会注册另一个临时账号，经同缸的另一张爱宠页进入。iOS 端查看在线观众、点公屏消息回复、点赞并送出小花。另一端必须收到带主播标记且回复对象正确的消息、礼物和点赞。验收还会检查播放器清晰度、清屏、旋转和模拟设备面板。

### Build 28 全屏直播

仅在独立的测试模拟器上安装有钥匙串权限的 Debug 包。设置 `GH_CAMERA_SIM` 为该模拟器的 UDID，`FFMPEG` 指向本机 FFmpeg，然后运行 `node --import tsx infra/checks/unit-camera.ts --ios`。本机临时库、回环服务、文件视频和模拟排插共同提供数据。勿使用已登录的「懒阳窝·云端」。

Build 29 默认测试横向 1280 × 720 画面。在全缸模式下检查左上红色块、右下蓝色块是否都可见，换滤镜后位置不能翻转。加 `--portrait` 测试 720 × 1440 竖屏源。用例核对预览进房沿用同一份授权、直播标签直达全屏、清屏恢复、旋转、四种效果、静音、模拟设备操作和状态请求超时。截图记录在验收结果包里。服务器与设备实际带宽需单独评估。

加 `--low-source` 单独复验 426 × 240 直播源。用例检查实际播放尺寸、水温采样时间、仅有「自动」「原画」两个选项，并核对模拟器只请求原画清单。验收包中保留 `unit-camera-quality-240p` 截图。

常规用例按原画、标清、流畅、自动的顺序切换，核对实际清单请求和解码画面尺寸。另用 `node --import tsx infra/checks/live-quality.ts` 检查合成音视频的各档独立解码、时间戳、音轨、跨观众复用和权限撤销。该脚本单独启动本机临时服务，不使用模拟器或线上账号。

### 账号设置

模拟器上的 App 需要钥匙串权限。使用 Xcode 构建本机 Debug 包，保留模拟器签名。临时的 `temporary.entitlements` 只供此包使用，设置 `application-identifier` 为 `SIMULATOR0.org.growinghome.ios`，`keychain-access-groups` 数组只包含同一个字符串。下面命令中的 `workdir` 为放置该文件的本机临时目录。

```sh
xcodebuild -project apps/ios/GrowingHome.xcodeproj -scheme GrowingHome \
  -sdk iphonesimulator -configuration Debug -jobs 2 -destination 'generic/platform=iOS Simulator' \
  CODE_SIGN_IDENTITY=- GH_API_ORIGIN=https://petgrowing.com \
  GH_ENTITLEMENTS_FILE="$workdir/temporary.entitlements" -derivedDataPath "$workdir/app" build
```

在独立模拟器上运行 `testAccountSettings` 还会验证默认头像、预设切换、两处编辑入口、登录账号默认遮盖、直播提示开关、重登和恢复默认。测试头像照片时，给独立模拟器相册准备一张测试图，启动 `GH_UI_FIXTURE_PORT=4191 node --import tsx infra/checks/mobile-trial-fixture.ts --photo-avatar`。等服务就绪后运行以下命令，彻底退出并重登后会断言服务端确实收到图片读取请求。

```sh
GH_TRIAL_LOCAL_PORT=4191 GH_UI_FIXTURE_FILE="$PWD/.tools/mobile-ui-fixture-4191/fixture.json" \
  infra/ios-ui/run sim "$SIM_UDID" testPhotoAvatar
```

仅使用隔离构建 `org.growinghome.ios` 和本机内存库。不要对个人云端模拟器或真机运行以上用例。

`testAccountSettings` 仅通过模拟器单独运行。为它指定本机内存库的 `GH_TRIAL_LOCAL_PORT`，并把未使用的夹具文件路径传给 `GH_UI_FIXTURE_FILE`。该用例先核对隔离首页水印，再注册一次性账号，进入「我 → 设置」，检查昵称清空与保存、密码隐藏与二次确认，最后用新密码重新登录并核对昵称。它和 `testInvitedMemberJourney` 应使用不同的单次码。

`tests/mobile-account.test.ts` 在独立内存库验证 `POST /app/v1/account/nickname` 和 `POST /app/v1/account/password`。昵称限 1–24 个字符，改名保留原公开 ID。修改密码要求提供当前密码，校验通过后其他会话失效，本机保持登录。10 分钟内连续 5 次输错当前密码后，暂时不能继续尝试改密。

### 自助认养

`testSharedAdoptionAndRelease` 使用模拟器和本机内存夹具的访客账号，核对首页水印后，从「我 → 认养」认养已在 PC 端开放的小锦。用例检查「我的爱宠」中的作品和认养状态，取消认养后回到个人页确认可再次认养。

`testRelatedFeedReturn` 在同一类隔离夹具上测试「遇见」。先从视频进入相关作品并纵向切换，返回核对原作品。再从图文的第二张进入，纵向切换后返回，核对原图页和底部导航。两个用例都要求模拟器使用本地夹具的端口和水印。线上不发布这些示例账号。

### 直播间设备操作

运行 `GH_CAMERA_SIM="$SIM_UDID" FFMPEG="$FFMPEG" node_modules/.bin/tsx infra/checks/unit-camera.ts --ios`，指定已启动并装有 Debug 版的隔离模拟器和本机 FFmpeg 路径。可用 `GH_UI_TEST_OUTPUT` 单独指定测试构建与结果目录。脚本在内存库创建摄像头、同缸爱宠、会员和模拟排插，使用本机回环地址发送视频及排插读数。仅该模拟器用例可操作夹具中的设备。

`testUnitCameraPlayback` 核对首页水印后登录，点预览进入直播间，展开设备面板，检查加热保护、取消氧气泵和晒背灯操作，再依次开启晒背灯和照明灯并等待各自的回读。收起面板时直播继续播放，返回后仍在原预览卡。服务端核对只收到这两次开灯请求，且两次都有回执。

只验收设备面板时，运行 `GH_CAMERA_SIM="$SIM_UDID" FFMPEG="$FFMPEG" node --import tsx infra/checks/unit-camera.ts --ios --power`。东部锦龟夹具在首次上报前同时显示四个锁定插孔、智能饲养计划、喂食器和急停。用例在竖屏切换全缸、铺满和适中，旋转到横屏再转回，检查画面和设备控件互不遮挡。收起设备后核对画面恢复原尺寸，全程不发送喂食指令。可加 `--portrait` 换用竖向视频，跳过横向视频的三档取景检查。

模拟设备恢复上报后，继续检查刷新、取消和逐路回读。输出的 `switchWaitMs` 是本机代理记录的开关 POST 往返耗时，使用模拟排插，不含手机到公网和实际硬件耗时。

单独验收喂食时，运行 `GH_CAMERA_SIM="$SIM_UDID" FFMPEG="$FFMPEG" node --import tsx infra/checks/unit-camera.ts --ios --feeder`。仅供安装隔离 Debug 包的测试模拟器使用。通过直播间关闭自动喂食，取消一次手动操作，确认一次半秒喂食，再打开定时并确认第二次半秒喂食。检查开关保留两个原时刻、未触发投喂，只有两条手动投喂回执，未操作排插。

在上述独立验收模拟器上运行 `GH_CAMERA_SIM="$SIM_UDID" FFMPEG="$FFMPEG" node --import tsx infra/checks/unit-camera.ts --ios --smart`，使用内存库、模拟排插和半秒喂食器。验收从直播间设备进入东锦智能计划，切换氧气泵为手动，修改投喂星期并保存四份时刻。模拟首次提交未送达，核对编辑内容仍保留，手动重试后显示未启用并沿用独立定时。完成两项确认后才能启用。模拟启用回执丢失，检查 App 回读状态、没有重复提交，关闭重开仍显示已启用。核对两次变更均未立即发出开关或投喂指令。
