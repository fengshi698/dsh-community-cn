# DSH Community CN

[English](README.en.md) | 中文

**DSH Community CN 是基于 [DeepSeek Harness 官方桌面版 0.4.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.2) 独立维护的非官方社区版，面向国内网络环境。** 登录、聊天和命令审批沿用原版交互。社区版有独立的名称、图标、数据目录和更新通道。

<a id="why-this-fork-exists"></a>

## 为什么做这个版本

你只是想问一句「这个视频有多长？」，助手可能就要调用 `ffprobe`。如果电脑上缺少这个工具，你可能得先找适合当前系统的安装包，等 GitHub Releases 下载完成，再手动配置 `PATH`，才能继续原来的任务。

社区版把这一步放进原来的命令执行流程。通过原有权限检查后，桌面端会先查找已校验的缓存或能识别的本机安装。缺少可用工具时，它会自动下载对应版本，核对文件大小和 SHA-256 摘要，校验解压后的文件，再试运行程序。用户的原命令只执行一次，以后可以复用已校验的工具。

| 想完成的任务 | 所需工具 | 下载来源 |
| --- | --- | --- |
| 查看视频时长、分辨率和编码 | FFprobe | npmmirror、腾讯云、华为云、npm 官方源 |
| 转码或压缩音视频 | FFmpeg | 清华 TUNA、阿里云、中科大、腾讯云、华为云、PyPI |
| 在 Windows x64 上操作代码仓库 | Git | 华为云、npmmirror、清华 TUNA、南京大学、Git for Windows |
| 在 Apple 芯片的 Mac 上操作代码仓库 | Git | 优先用第三方 GH-Proxy，失败后尝试 GitHub Releases |

**安装公开依赖与启动本地 MCP 时**，桌面端会为支持的 `pip`、`uv`（含 `uv pip`、`uv add`、`uv sync`、`uv run --with`、`uvx`、`uv python install`）、`npm`、`pnpm` 和 `npx` 命令探测国内源（支持 `@scope/*` 公开包及 Playwright、Puppeteer、Electron、Sharp 等二进制下载镜像），只给本次调用指定可用的源；配置本地 `stdio` MCP 服务时，缺少系统 Node 或 Python 会自动回退内置运行时并注入可用国内镜像。已有的源和认证配置优先，镜像上不存在的私有包沿用原命令。包管理器继续负责依赖解析、安装和缓存。

**下载 GitHub 资源、连接钉钉与浏览插件时**，桌面端可为受支持的 `curl`、`wget`、PowerShell `Invoke-WebRequest`、匿名公开 `git clone`、钉钉 CLI 下载及插件页面的公开 GitHub 访问加速。命令行文件下载会核对 Release 附件的 SHA-256、Raw 文件的 Git 对象 ID 或已收录源码包的摘要；公开 `git clone` 仅对单次命令注入免凭据镜像映射并保留原版 `github.com` 远程地址；钉钉连接器会并发测速选择更快的国内源并校验摘要；在插件页添加公开 GitHub 插件、或在发现页浏览 GitHub 插件索引、图标与详情时，桌面端会自动通过镜像加速并按需准备受管 Git。第三方 GH-Proxy 只会收到匿名公开资源地址。

**镜像不可用时**，桌面端根据近期成功率和传输速度调整顺序，受管下载会尝试其他镜像和官方源。已校验的文件可以复用，支持强 ETag 和范围请求的来源还可跨次续传。安装命令不会自动重跑。

这些优化不更改全局网络配置，也不向镜像发送对话、本地文件或 API Key。`git push`、SSH 仓库、私有仓库和模型请求保持原有连接方式。

<a id="developer-preview"></a>

## 开发者预览

**macOS arm64 和 Windows x64** 的本地可写会话中，Bash 或 PowerShell 直接调用 `ffmpeg`、`ffprobe` 和 `git` 时会自动准备工具。只读会话、远程工作区、指定程序路径的命令和脚本内部调用维持原有行为。无需额外确认安装，系统 `PATH` 保持不变。

首次下载需要至少一个可访问的来源。所有来源都连不上时，Shell 会按原来的方式查找命令。社区版提供的 Git 支持本地操作和 HTTPS。需要 SSH 或 Git LFS 时，请安装支持这些功能的 Git 发行版。详见[工具准备与校验](packages/skill/tool-cn-mirror/README.zh.md)。

当前仓库提供**源码预览版**。macOS 已在 Apple 芯片设备上实测，Windows 端已核验工具包，仍待真机运行验证。预览版尚未配置签名更新源。运行前请阅读[安全说明](SAFETY.zh.md)和[发行检查](docs/community/release.zh.md)。

<a id="run"></a>

## 运行

<a id="run-from-source"></a>

### 从源码运行

如需体验 **DSH Community Preview**，请先安装 Git、Node.js 24.22.3、pnpm 11.28.5，并按[开发指南](docs/development.zh.md)准备系统编译工具。从源码构建仍需单独下载依赖和 Electron。

```sh
git clone https://github.com/fengshi698/dsh-community-cn.git
cd dsh-community-cn
pnpm install --frozen-lockfile
pnpm run build
pnpm --dir apps/desktop run start --community
```

打开一个包含视频的本地可写工作区，试着问「请用 FFprobe 查看这个视频的时长和分辨率」。聊天里仍然显示原来的命令。首次使用可能需要多等一会儿，让桌面端准备好工具。

<a id="run-from-npm"></a>

### 通过 npm 运行

如需使用上游 Web 界面，可执行 `npx @deepseek-ai/dsh web`，或在完成源码构建后执行 `pnpm dsh web`。这两个入口都不会启用社区桌面版的工具下载功能。详见 [Web UI 指南](docs/user/guide/index.zh.md)。

<a id="community-and-support"></a>

## 社区与支持

社区版遇到问题，请在 [DSH Community CN Issues](https://github.com/fengshi698/dsh-community-cn/issues) 提交反馈，注明操作系统、处理器架构、工具名称和错误信息。发布前请删去 API Key、私有地址和个人路径。

<a id="contributing"></a>

## 参与贡献

请阅读[贡献指南](CONTRIBUTING.zh.md)。桌面端的部分实现改编自 [dsh-cn-mirror](packages/skill/tool-cn-mirror/UPSTREAM.md)，遵循其 [MIT 许可](packages/skill/tool-cn-mirror/LICENSE.cn-mirror)。

<a id="development"></a>

## 开发

请参阅[桌面端说明](apps/desktop/README.zh.md)、[开发指南](docs/development.zh.md)和[架构文档](docs/architecture.zh.md)。编码助手请遵循 [AGENTS.md](AGENTS.md)。

<a id="citation"></a>

## 引用

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

<a id="license"></a>

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
