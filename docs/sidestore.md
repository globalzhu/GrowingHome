# 懒阳窝试装与远程更新

## 交给连接 iPhone 的那台 Mac 上的 Codex

请帮我在这台可信的 Mac 上为通过 USB 连接的 iPhone 安装并配置 SideStore，供我在外地更新自己的懒阳窝。按下列步骤操作，需要我在设备上确认时再提示我。

1. 确认 iPhone 为 iOS 18 或更新版本，已解锁且连接 Wi-Fi。多台设备时先让我确认目标。我自己完成「信任这台电脑」、Apple 账户登录及验证码输入。不要查看或复制密码、验证码、私钥或设备配对文件，不要撤销原开发证书或删除原有 App。
2. 如果已有能正常刷新的 SideStore，跳到第 4 步。否则按 [SideStore 安装准备](https://docs.sidestore.io/docs/installation/prerequisites.html)从 [iloader 官网](https://iloader.app/) 下载 Mac 版，选中我的 iPhone，点 **Install SideStore (Stable)**。建议用独立的测试 Apple 账户。遇到撤销证书、删除数据或更改安全保护的提示先停下，让我确认具体影响。
3. 按[安装指南](https://docs.sidestore.io/docs/installation/install.html)指导我在 iPhone 的「设置 → 通用 → VPN 与设备管理」信任相应开发者，在「隐私与安全性」启用开发者模式并按系统提示重启。我会从 App Store 安装 [LocalDevVPN](https://apps.apple.com/app/localdevvpn/id6755608044) 并连接，在 SideStore 登录与 iloader 相同的侧载账户。在 **My Apps** 点 SideStore 自身的 **7 DAYS**，确认首次刷新成功。
4. 我会从 iPhone 的 Safari 打开本次私密 HTTPS 下载链接，把 `.ipa` 存入「文件」。请指导我在 **My Apps → +** 中选取该文件。若只在 Mac 上下载，核对发布方给出的 SHA-256 后可用隔空投送传给我的 iPhone。不要将链接或安装包转发到第三方服务。只核实安装状态和剩余天数，不操作业务数据或真实设备。

原 Xcode 试装版使用 `org.growinghome.trial.<团队>`。新包使用 `org.growinghome.ios`，SideStore 还可能调整签名标识。先保留旧 App，新版可能需重新登录，原有本地偏好、未同步草稿等不保证迁移。安装列表中可能显示 Sunloaf，中文主屏幕名称为「懒阳窝」。

## 以后更新

- 免费账户的描述文件有效期为 7 天。按 [SideStore FAQ](https://docs.sidestore.io/docs/faq.html)，到期前在当地 Wi-Fi 下连接 LocalDevVPN 并确认 SideStore 和懒阳窝都刷新成功。若 SideStore 已过期或配对失效，可能需要再接电脑。
- 刷新只续签。要获取新功能，请下载新版 IPA，使用相同侧载账户，在 **My Apps → +** 重新导入。不要先删除旧包。下载链接失效时请重新签发链接。

## 维护端

在开发 Mac 确认当前提交包含本轮 iOS 源码，运行 `infra/ios-sidestore`。脚本在隔离目录用 `git archive HEAD` 构建 iPhone Release，不读取手机或签名身份。在临时工程里将默认显示名改为 ASCII，避免 [SideStore 3009](https://docs.sidestore.io/zh/docs/troubleshooting/error-codes)，保留本地化名称。脚本输出源码提交号、SHA-256 和 `outputs/sidestore/` 下的文件名。

在已配置的 ECS 上，用受信任的 SSH 目标传入本次产物。将 `ipa` 设为脚本输出的确切路径，`ecs` 设为本地已核验的 SSH 目标。完整下载链接即凭证，只交给安装者。

```bash
set -euo pipefail
umask 077
name=${ipa##*/}
[[ "$name" =~ ^Sunloaf-[0-9]+(\.[0-9]+)*-[0-9]+-[0-9a-f]{16}\.ipa$ ]]
sha=$(shasum -a 256 "$ipa" | cut -d' ' -f1)
ssh -o StrictHostKeyChecking=yes "$ecs" "/usr/local/sbin/gh-sidestore-publish $name $sha" \
  < "$ipa" > .tools/sidestore-link.private
```

发布脚本验证摘要后原子替换文件，生成绑定文件路径的 24 小时链接。公网回下载后要核对完整摘要。重复发布同一文件可签发新链接，原链接仍在原到期时间失效。链接过期不会自动删除服务器上的安装包。要立即撤下某个版本，可将该文件移出下载目录。不要将密钥、完整链接、配对文件或 IPA 加入 Git。

### 网关首次部署与恢复

只涉及域名 HTTPS 虚拟主机，不需要重启后台或访问主库。检查 Nginx 启用了 [http_secure_link](https://nginx.org/en/docs/http/ngx_http_secure_link_module.html)，确认工作进程属组。先用非特权 Linux 账号运行 `infra/checks/sidestore-download`。该脚本在回环地址使用独立的 Nginx、临时密钥和模拟文件，检查访问权限、过期、跨版本替换、范围请求与摘要错误。

1. 备份现有 `/etc/nginx/petgrowing-https.conf`。创建 `/opt/growinghome/sidestore` 及其子目录 `ios-builds`，均为 root:nginx、0750。将 `infra/ecs/sidestore-publish` 安装为 `/usr/local/sbin/gh-sidestore-publish`，属主 root、0700。
2. 首次在服务器本地用 `openssl rand -hex 32` 生成独立随机值，仅写入 root 可读的 `/etc/nginx/gh-sidestore-key.conf`，格式为一行 `set $gh_ipa_key <64位十六进制值>;`。密钥文件权限 0600，后续发布沿用密钥。不要输出展开后的 Nginx 配置。
3. 将 `infra/ecs/sidestore.conf` 安装为 `/etc/nginx/gh-sidestore.conf`，只合并 [HTTPS 站点模板](../GrowingHome-ECS/deploy/petgrowing-https.conf)中该文件的 include。执行 `nginx -t -c /etc/nginx/ziwei-gateway.conf`，成功后 `systemctl reload ziwei-gateway`。异常时恢复旧站点文件，重新校验并重载。
