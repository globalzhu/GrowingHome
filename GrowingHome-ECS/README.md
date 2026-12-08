> 2026-12-08 已停用旧共享缸服务。以下是历史部署记录，旧凭据不适用于新版。请使用[云端管理后台](https://petgrowing.com/staff/#equipment)，参阅[迁移说明](../docs/ecs-staff.md)。

# GrowingHome 共享模拟缸

部署基于 globalzhu/GrowingHome 的 c0721817509948499f5a2eaaa48c93c0e9611d08。这里保存了 ECS 实际使用的应用代码和配置副本。账号库、访问密钥、登录密码及模拟缸历史数据均未放入本目录。

## 使用

- [登录共享模拟缸](https://petgrowing.com/hub/)。所有者为 growinghome，初始登录信息保存在这台 Mac 当前用户的 ~/Library/Application Support/GrowingHome/公网登录信息.txt 中。首次使用建议修改密码，改密后文件不会自动更新。
- 点击右上角设置 → 我的账号 → 添加共同管理员，填写用户名，生成随机密码，创建后复制登录信息，私下交给对应成员。每人使用单独账号。成员可改自己的密码，只有所有者可以创建或移除成员。移除即撤销该账号的所有登录会话。
- 共享缸连续运行，设备控制、计划、档案、故障演练会影响其他成员。直播页每 5 秒刷新一张模拟图。管家使用内置规则。没有连接家庭局域网、真实摄像头或执行器。
- [爱宠家官网](https://petgrowing.com/) 提供插画手记与手机使用说明。[公开独立体验](https://petgrowing.com/pond/demo.html) 免登录，数据保存在各自页面内，刷新重置。

## 官网构建

在项目根目录运行 `node infra/build-pond.mjs`。将输出目录内的 index.html 和 pond/ 部署到 ECS 版本目录，将 /opt/growinghome/landing 软链接指向该目录。发布前保留上一个版本和网关配置，检查 Nginx 配置后再重载。仅更新官网静态文件时，无需重启共享缸服务。

## 部署位置

应用在 ECS 的 /opt/growinghome/，以 growinghome 用户运行，服务名为 growinghome.service。进程只监听 127.0.0.1:18741。配置和密钥在 /etc/growinghome/，数据在 /var/lib/growinghome/。备份应同时覆盖账号库、龟缸数据库和抓拍目录，SQLite 在运行时使用在线备份方式。

Nginx 使用现有的 ziwei-gateway.service。在 /etc/nginx/ziwei-gateway.conf 的 http 块中保留一份 deploy/http-map.conf 的限速配置，并在原有 IP 站点之后引入 petgrowing-http.conf 与 petgrowing-https.conf。两个 HTTPS 站点都引入 growinghome-location.conf，把历史 /growinghome/ 链接转到新域名。静态官网、/pond/ 和 /hub/ 由域名自己的 HTTPS 站点处理。

先安装覆盖 petgrowing.com 的证书与私钥到 petgrowing-https.conf 指定的位置，再用 nginx -t -c /etc/nginx/ziwei-gateway.conf 检查配置并重载 ziwei-gateway。同步更新 /opt/growinghome/web 和 hub/shared.py 后重启 growinghome.service。共享缸校验 https://petgrowing.com 来源，会话仅发给 /hub/。

首次证书通过 GoDaddy 的 DNS TXT 记录验证。将 deploy/petgrowing-cert-renew.service 和 .timer 安装到 /etc/systemd/system 并启用定时器后，Certbot 每日检查，到续期窗口时通过 HTTP 验证更新证书，再重载网关。此方式依赖公网能读取 /.well-known/acme-challenge/。阿里云解除备案拦截后，可用服务中相同的 Certbot 命令追加 --dry-run 验证续期。如拦截持续到续期窗口，需再次通过 DNS 验证。

hub/shared.py 负责登录、会话和成员权限。服务端通过 /etc/growinghome/hub.env 读取独立的 GH_ADMIN_TOKEN 和 GH_VIEWER_TOKEN。仅在全新空库初始化时，以服务用户运行 shared.py --init 并通过标准输入提供初始密码。线上已初始化。共享版固定为模拟模式，禁止接入涂鸦设备。后续接入家中实机时，需要另行部署家中 Hub 和经授权的加密连接，并明确分配实机访问权限。
