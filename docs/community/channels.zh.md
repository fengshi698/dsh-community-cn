# 社区版分发渠道

[English](channels.md) | 中文

## 摘要

桌面版分发仍缺少公开发行链接和下载证据。首个本地 Apple Silicon 预览版 DMG `0.4.0-rc.1.20261227.1` 有 288,526,819 字节（275.16 MiB）。每次构建后使用实际包大小，Windows x64 安装包产出后也按此核对。

## 候选托管平台

已于 2026 年 12 月 27 日查阅公开条款。选用平台前需核对开源资格、再分发的许可义务、匿名下载能力，以及当前文件和流量限额。

| 平台 | 公开条款 | 预览版 DMG 核对结果 |
| --- | --- | --- |
| Gitee | 普通项目单个 Release 附件上限为 100 MB，GVP 项目为 200 MB。[发行文档](https://help.gitee.com/repository/release/create) | 超过两类上限，按 MiB 计算也超限。 |
| CNB | 免费对象存储共 100 GiB，由构建产物、LFS、镜像和附件共享。权限文档说明了公开仓库的匿名访问。[计费说明](https://docs.cnb.cool/zh/pricing.html)、[权限说明](https://docs.cnb.cool/zh/guide/role-permissions.html) | 仍需确认发行文件大小、文件匿名下载、流量限额及超额条款。 |
| GitCode | Release 支持上传附件。[发行文档](https://docs.gitcode.com/docs/help/home/org_project/project_manage/release_management/release_operations/) | 仍需确认发行文件大小、匿名下载和流量限额。 |
| GitHub | 每个 Release 产物须小于 2 GiB。GitHub 未公布二进制发行的总大小或带宽上限。[发行文档](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) | 满足单文件限制。作为独立备用源，需另行验证中国大陆的可达性。 |

## 检查发行文件

[分发清单](../../scripts/community/channels.json)的每条记录包含固定 HTTPS `url`、含初始域名在内的核准域名 `hosts`、预期字节数 `bytes` 和独立计算的 `sha256`。初始 URL 须省略凭据、查询参数和片段。复核平台条款并取得实际安装包的发布授权后再添加记录。

```sh
node scripts/community/check-channel.ts --mode range
pnpm exec tsx scripts/community/check-channel.ts --mode full
```

[手动工作流](../../.github/workflows/community-mirrors.yml)读取 GitHub Actions 运行记录，每个 UTC 自然日最多采样一次。当日首条手动触发记录占用配额，失败或取消也计入。手动重跑会跳过采样，跨日重跑同样跳过。运行记录缺失、不全或无效时停止采样。记录检查步骤使用只读 Actions 令牌。采样步骤无需下载凭据，并检查获准的 UTC 日期是否仍然有效。确认免费流量限额后才可开启定时运行。[GitHub Actions 运行记录 API](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow)

采样模式对每个文件请求开头至多 4 KiB，限时 20 秒，并要求返回匹配的区间。采样成功时报告 `sampled`。

完整模式以流式读取下载文件，每个文件限时十分钟，字节数和 SHA-256 都匹配后报告 `verified`。两种模式都只允许在核准域名之间进行最多三次 HTTPS 跳转。清单为空或任一文件失败时返回非零退出码。日志报告最后请求的域名、字节数和校验状态，并为校验通过的文件附上匹配的摘要。

取证时应在两条中国大陆普通网络上运行完整模式，记录日期、网络，以及每个文件的最终域名、字节数和匹配的 SHA-256。可通过 `--channels` 指定本地诊断清单，例如公开 FFmpeg wheel 包。诊断结果带有 `diagnostic` 来源标识，适用范围为所测文件和测试网络。
