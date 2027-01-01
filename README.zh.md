# DSH Community CN

[English](README.en.md) | 中文

**DSH Community CN 是基于 [DeepSeek Harness 官方桌面版 0.4.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.2) 独立维护的非官方社区版，专为国内网络环境优化。** 社区版完整保留官方版的登录、聊天、命令审批与沙箱交互，同时将国内使用中容易卡壳的工具下载、环境配置、依赖安装、本地 MCP 启动与公开 GitHub 访问交给桌面端自动处理，并采用独立的名称、图标、数据目录与更新通道，可与官方版共存。

<a id="advantages-over-the-official-edition"></a>

## 相比官方版的优势

在国内网络环境下使用官方版时，模型往往几秒内就能给出方案，但下载工具、配置 `PATH`、拉取海外依赖和访问 GitHub 插件常常成为主要耗时点。下表汇总了社区版相对官方版的核心改进：

| 对比维度 | 官方桌面版 | DSH Community CN（社区版） |
| --- | --- | --- |
| 常用命令行工具（FFmpeg / FFprobe / Git） | 需用户自行找包、从海外下载并手动配置系统 `PATH`；交由模型自动处理时容易遇到链接失效或超时 | 在原有命令流内自动匹配系统与架构、从国内镜像下载并校验后直接调用，不改系统 `PATH`，一次准备后续复用 |
| 下载速度与稳定性 | 无内置国内镜像调度与慢速切换机制，受海外链路波动影响明显 | 大文件最多并发采样 5 个国内镜像择优下载，途中变慢可自动切换，全镜像失败回退官方源，支持基于强 ETag 的断点续传 |
| Python / Node 公开依赖与二进制下载 | `pip`、`uv`、`npm`、`pnpm`、`npx` 默认直连海外官方源，Playwright 等二进制依赖下载缓慢 | 按单次命令自动探测并注入国内镜像（支持 `@scope/*` 公开包与 Playwright、Puppeteer、Electron、Sharp 二进制镜像），保留已有私服与代理配置 |
| 本地 `stdio` MCP 服务 | 依赖本机已安装的 Node / Python，且默认直连海外拉取运行依赖 | 缺少系统 Node、pnpm 或 Python 时自动回退桌面端内置运行时，并同步注入已验证的国内镜像，降低零配置启用门槛 |
| GitHub 资源、克隆、插件与钉钉 | 插件安装、发现页、命令行下载、`git clone` 与钉钉 CLI 均直连 GitHub，国内常出现超时或失败 | 公开 GitHub 插件安装/更新、发现页索引与图标、`curl`/`wget`/`iwr` 下载、匿名公开 `git clone` 及钉钉 CLI 均走国内镜像加速并校验摘要，失败自动回退直连 |
| 版本隔离与隐私边界 | 单一数据目录与默认身份 | 独立名称、图标、用户目录与更新通道，可与官方版并存；镜像仅接收匿名公开 URL，对话、本地文件、私有仓库与 API Key 均不经由镜像 |

社区版在日常使用中的六项核心优势：

- **免手动找包、免配 `PATH`，开箱可用媒体与 Git 工具**：在 macOS arm64 和 Windows x64 本地可写会话中，直接调用 `ffmpeg`、`ffprobe` 或 `git`（以及简单命令列表、管道和 Bash 循环中的 `ffmpeg`/`ffprobe`）时，桌面端先复用本机可信安装或已校验缓存，缺失时自动从国内镜像下载并完成大小、SHA-256、原生二进制头与功能试运行校验，直接以绝对路径执行。执行 `which`、`command -v` 或 `Get-Command` 时可识别受管工具，缺失时不会误触发下载，而是提示模型直接按名称调用。
- **多镜像并发竞速、慢速自动切源与断点续传**：首次下载大文件时最多同时向 5 个国内镜像采样实际正文（默认 256 KiB / 2 秒窗口），优先选用传输最快的一路继续；下载中途若持续变慢且改用备选镜像预计更快，会自动切换；结合近期成功率与吞吐动态排序，支持强 ETag 与字节范围校验的跨次续传，全部镜像不可用时回退官方源。
- **Python / Node 生态与重型二进制依赖自动走国内源**：为受支持的 `pip`、`python -m pip`、`uv`（含 `uv pip`、`uv add`、`uv sync`、`uv run --with`、`uv tool`、`uvx`、`uv python install`）、`npm`、`pnpm`（含 `pnpm dlx`）与 `npx` 探测可用国内镜像，覆盖 `@scope/*` 公开包及 Playwright、Puppeteer、Electron、Sharp 等二进制下载镜像。只作用于当次调用，已配置的自定义源、代理、凭据、已有 Node 锁文件及镜像上不存在的私有包一律保持原命令，且 `npm` 新建锁文件不写入镜像地址。
- **本地 `stdio` MCP 服务更易零配置跑通**：启动本地 `stdio` MCP 服务时，若本机缺少 Node、pnpm 或 Python，桌面端会自动回退随包内置运行时，并复用国内镜像探测与二进制下载镜像（含 Node 发行包镜像），减少「缺环境 + 拉包超时」导致的 MCP 启动失败。
- **插件市场、GitHub 公开下载与钉钉连接器全链路加速**：在插件页添加或更新公开 GitHub 插件、或在发现页浏览 GitHub 插件索引、图标与 README 详情时，桌面端会自动走镜像路由并按需准备受管 Git；命令行中受支持的 `curl`、`wget` 与 PowerShell `Invoke-WebRequest`（`iwr`）下载公开 GitHub 文件时会核对 Release 附件 SHA-256、Raw 文件 Git 对象 ID 或已收录源码包（含企业微信、腾讯会议快照）摘要；匿名公开 `git clone` 仅对单次命令注入免凭据镜像映射，克隆后的 `.git/config` 仍保持标准 `github.com` 远程地址；钉钉 CLI 连接器并发测速国内源与官方源并校验摘要。
- **不侵入系统配置、不牺牲安全与隐私边界**：不修改全局网络设置和系统 `PATH`，也不自动重放安装命令；第三方 GH-Proxy 与国内镜像只收到匿名公开资源地址，绝不发送对话、本地文件或 API Key；`git push`、SSH 仓库、私有仓库与模型请求一律保持原有直连方式。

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

<a id="developer-preview"></a>

## 开发者预览

**macOS arm64 和 Windows x64** 的本地可写会话中，Bash 或 PowerShell 直接调用 `ffmpeg`、`ffprobe` 和 `git` 时会自动准备工具。FFmpeg 和 FFprobe 也支持简单的组合命令，例如先列出文件再查看视频参数，或在 Bash 循环中逐帧抽图。单独查询路径不会下载工具。只读会话、远程工作区、指定程序路径的命令和独立脚本内部调用维持原有行为。无需额外确认安装，系统 `PATH` 保持不变。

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
