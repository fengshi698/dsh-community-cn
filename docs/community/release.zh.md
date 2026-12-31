# 社区桌面版发行检查

[English](release.md) | 中文

## 摘要

公开发行状态为 **BLOCKED**。[发布者与更新源清单](../../apps/desktop/src/community-update.ts)和[发行审批记录](../../apps/desktop/scripts/community-release.ts)均为空。[下载渠道](channels.zh.md)尚缺公开下载证据。本地预览版无法证明已具备分发条件。

## 构建选择

`pnpm run package:community:mac` 和 `pnpm run package:community:win` 分别在 Apple Silicon 和 Windows x64 上构建未签名预览版。签名命令在脚本名后加 `:signed`，须且只能指定一次 `--channel preview` 或 `--channel stable`。公开 API Key 预览版也使用 `preview`。[应用身份](../../apps/desktop/src/community.ts)决定产品名、URL 协议、用户目录及更新缓存。预发布版本不能进入正式通道。

未签名构建采用[本地预览图像](../../apps/desktop/resources/community/local-preview/)，作者名使用预览版产品名。[生成脚本](../../apps/desktop/scripts/render-community-preview.ts)根据社区鲸鱼图形生成应用图标、托盘图标和安装器图像。签名预览版仍须单独核准素材。

Mac 签名构建前，须独立准备由社区 Developer ID 签名、已公证并附有票据的 arm64 版 `DSH Computer Use.app`。打包提供方之前，按对应源码和架构[校验并放置辅助应用](../../scripts/cua-helper/stage.ts)。桌面端保留该应用签名。发行检查核对所选版本的记录和摘要、两个可执行文件的架构、签名身份及票据。未签名本地预览版无需该辅助应用。

获授权的签名机器使用 `DSH_COMMUNITY_SIGNING_FILE` 指定私有配置文件的绝对路径，仅包含[桌面打包说明](../../apps/desktop/packaging/README.zh.md)中对应平台的设置。遵循 [Windows 签名保护措施](../../apps/desktop/windows-signing/README.zh.md)，禁止使用上游部署凭据。传入核准的 `--build-version`，先加 `--check` 检查本地配置与工具链。去掉 `--check` 后，要求工作区干净、版本明确且单独取得签名授权。构建流程不会上传文件。Mac 签名构建必须公证，Windows 仅为当前用户安装。

## 审批和证据

按应用 ID 和原生目标核准产品名称、发布者、独立的 Ed25519 更新公钥和 HTTPS 更新源。为每个版本登记 [Harness](../../LICENSE) 与[镜像插件](../../packages/skill/tool-cn-mirror/LICENSE.cn-mirror)两份 MIT 授权文本、[第三方清单](../../THIRD_PARTY_NOTICES.md)、获授权图像和 `BINARY-NOTICES.md` 的 SHA-256。后两项存放于 `apps/desktop/resources/community/<channel>/<target>/`。逐个核对随包程序、库、辅助程序及安装器组件的再分发条款、声明、对应源码和源码提供义务，在二进制声明中注明材料位置。共享界面图像也须核对授权。[按需下载的 FFmpeg](../../packages/skill/tool-cn-mirror/README.zh.md)另有许可条款。摘要校验绑定已复核文件，许可和图像授权仍须人工审批。

在原生主机上运行 `pnpm exec tsx scripts/community/release-check.ts <file>`，保留原始文件名。为私有副本和解压预留临时空间。检查器对同一份副本计算摘要，核对应用身份、发布者、版本、运行时锁定记录、原生辅助程序、许可声明和更新设置。报告列出字节数与 SHA-256，只有原件身份和摘要复核一致才接受结果。只有该应用身份的 `verified` 结果返回成功。`test` 表示缺少发行授权的本地预览版，`blocked` 表示检查失败。通过验证的预览版仍属于预览通道。

- macOS 分别检查只读挂载的 DMG 和解压的 ZIP。DMG 有自己的公证票据，ZIP 内应用附带票据。检查覆盖 Developer ID、应用 ID、arm64 可执行文件、深度签名验证、Gatekeeper 和票据校验。
- Windows 需要将完整版 7-Zip 安装在 `%ProgramFiles%\7-Zip`。检查器解出 NSIS 内的 x64 程序，不执行安装器，核对安装器与应用的产品版本、Authenticode、时间戳及证书摘要。安装器的 `ProductVersion` 和应用的 `FileVersion` 都是完整版本号，应用的 `ProductVersion` 是末段为零的四段数字。检查还要求电脑操作和画面采集两个辅助程序均为 x64。另需在干净的 Windows 主机上运行 `pnpm --dir apps/desktop run test:installer`，用 `Get-AuthenticodeSignature` 检查安装后的程序，并确认升级和卸载保留其他安装实例、配置及文档。

离线[更新元数据签名工具](../../scripts/community/sign-release.ts)在签发有时限的记录前重新检查 ZIP 或 EXE 及其摘要。签名要求密钥与固定公钥匹配，版本、通道、原生目标一致，且下载地址是同源 HTTPS 直链。安装、新机验收与发布授权分别核实。
