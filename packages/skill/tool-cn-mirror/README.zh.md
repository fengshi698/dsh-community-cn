---
description: "社区桌面版在执行 Shell 命令时按需下载并校验 FFmpeg、FFprobe 和 Git。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-cn-mirror

[English](README.md) | 中文

## 概述

社区桌面版在全平台启用匿名国内镜像加速（`ctx.communityMirrorEnabled`），并在 macOS arm64 与 Windows x64（`ctx.communityToolTarget`）上通过原有的 Bash 和 PowerShell 工具按需下载与校验受管 FFmpeg、FFprobe 和 Git 程序。Host 会先检查是否存在可验证的本地安装，仅在缺少可用程序时下载。用户可通过名称和图标识别社区版。

## 目录

- [清单选择](#catalog-selection)
- [下载](#downloads)
- [安装检查](#staging)
- [受管安装](#managed-installations)
- [桌面工具](#desktop-tools)
- [安装公开 pnpm 依赖](#public-pnpm-installation)
- [模型体验](#model-experience)
- [已知限制与待办](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="catalog-selection"></a>
## 清单选择

`selectCatalog(target, saved, incoming)` 离线选择清单。它先以随包附带的 Ed25519 公钥验证 Base64 解码后得到的原始字节，再解析 UTF-8 JSON。仅接受精确匹配目标平台的数据条目。版本号必须高于当前有效清单才会替换，版本相同时优先使用随包清单，其次使用已保存清单。

社区 Host 从本通道主目录的 `catalog-<target>.json` 读取已通过签名校验且兼容的最高版本。内置 HTTPS 地址和清单专用公钥的构建会在 Host 启动时后台检查一次。更高版本的签名清单可以更新已固定程序的下载来源，在下次 Host 启动时生效，确保当前工具、诊断和授权提示使用同一版本。刷新失败时保留已验证的文件。当前构建未配置清单地址或公钥。

FFmpeg 清单固定 `imageio-ffmpeg` 0.8.2 wheel，来源包括清华 TUNA、阿里云、中科大、腾讯云、华为云和 PyPI。wheel 包装代码采用 BSD-2-Clause。macOS 内嵌程序报告 GPL-2.0-or-later，Windows 程序内嵌的许可文本为 GPL-3.0-or-later。参见 [PyPI 文件记录](https://pypi.org/project/imageio-ffmpeg/0.8.2/#files)。

<a id="downloads"></a>
## 下载

Host 调用 `createTransport` 时提供缓存目录和下载设置。传输层根据清单中的固定长度和 SHA-256 重新校验缓存或新下载的文件。若其他调用正在读取缓存文件，Windows 拒绝替换该文件，传输层仅在重新校验长度和摘要后才复用它。镜像请求采用匿名 HTTPS，且仅跟随指向来源允许列表内主机的跳转。镜像返回 Retry-After 时，传输层可继续尝试其他来源。

FFprobe 9.0.2 优先使用 npmmirror、腾讯云和华为云，失败后回退到 npm 官方源。Windows 优先从华为云、npmmirror、清华 TUNA 和南京大学下载 MinGit 2.56.1.2，失败后回退到 Git for Windows 发布页。macOS 通过 GH-Proxy 下载 arm64 版 dugite-native 2.56.1，失败后回退到 GitHub 原始发布地址。

Host 根据近期失败情况、成功率和每字节传输时间为镜像排序。首次下载大文件时，Host 最多同时向五个镜像请求实际文件（`download.probeConcurrency`）。默认先收到 256 KiB 正文（`download.probeBytes`）的连接会继续下载。两秒（`download.slowWindowMs`）后也可使用较小的样本，等待时间不超过空闲超时上限。小文件和软件包索引查询最多同时请求两个来源。受管安装包和 GitHub 文件最后尝试官方源。

如果一个检测周期内收到的数据少于一个样本，且剩余数据大于一个样本，Host 会比较继续下载和从最快的可用备选镜像重新下载的预计耗时。只有预计重新下载更快时才切换。切换镜像时丢弃原来源的数据。每次下载完成或复用缓存都要校验文件。

取消或重启后，每个摘要最多保留一份未完成的下载。Host 优先尝试从原来源续传，此时不并发探测其他镜像。缓存用指纹标识原始地址、最终地址和强 ETag。只有重新匹配成功且字节范围正确时才会续传。校验标识变化或服务器返回整个文件时，从头下载。

<a id="staging"></a>
## 安装检查

Host 在私有暂存目录中只解包允许列表内的文件，校验展开大小、原生程序头和固定摘要，并保留 macOS 隔离标记或 Windows Zone.Identifier 标记。FFmpeg 处理合成视频帧，FFprobe 读取合成 WAV 音频，Git 需返回固定版本。使用 Git 前，Host 会检查 HTTPS 助手、运行库和证书文件。整个过程不会执行安装包脚本。

Host 仅为已批准的绝对程序路径提供进程执行能力。每次启动都继承会话及上层工具调用的沙箱策略，由 Host 的子进程服务执行，并支持取消和限制输出。每次启动时，Host 从子进程的搜索路径中排除 Host 当前目录、会话工作区及其子目录。工作区文件操作受解析出的原权限约束。

<a id="managed-installations"></a>
## 受管安装

每个社区版 Host 在社区主目录的 `tools/<平台>/<工具>/<归档摘要>` 下保存已验证程序。准备请求使用各自会话的执行能力检查已安装程序。没有合适的已安装版本时，可检查 Host 的 PATH 所列可信 Homebrew 或 Program Files 位置。

同一摘要的并发请求共享下载，各请求可单独取消。每次请求按自身权限执行功能检查。完整目录通过检查后才切换当前版本指针。当前程序受损时，可以复用上一份完好的版本。重启后会清除遗留暂存目录，并可重新检查在指针切换前已经写入的完整版本。

Host 查询当前安装时会核验受管文件，无需启动子进程。

<a id="desktop-tools"></a>
## 桌面工具

桌面配置将 `shellOnly` 设为 true。在本地可写会话中，直接调用 `ffmpeg`、`ffprobe` 或 `git` 的命令通过原有 Shell 权限检查后，Host 会自动定位已验证的程序。Host 保留原有 Shell 调用和命令参数，不修改系统搜索路径，也不重放命令。

Host 还能识别简单命令列表和管道中按名称调用的 `ffmpeg` 和 `ffprobe`，例如 `ls clip.mp4; ffprobe clip.mp4`。在 Bash 中也支持简单的条件分支和循环，例如 `for f in *.mp4; do ffprobe "$f"; done`。Host 会在 Shell 执行前为列表中调用的每种工具准备一次，即使条件分支随后跳过该命令。引号内的参数、指定的程序路径和内嵌脚本不会触发工具准备。复杂脚本中如需自动准备工具，请单独发起 Shell 调用。

`which ffmpeg`、`command -v ffmpeg` 和 `Get-Command ffmpeg` 等查询可以找到已校验的受管程序。单独查询不会下载工具。如果工具缺失，查询结果会提示模型直接按名称调用，由 Host 按需准备。同一简单命令列表中对同一工具的查询和调用共用已校验的路径。

只读会话、远程工作区、独立脚本和用户指定的其他程序路径沿用原有 Shell 行为。新建 Shell 会传入实际工作目录。除直接调用包管理器外，Host 也识别桌面版自带的 Python 和 pnpm 路径。

简单或复合（`&&`、`;`、换行及跨段 `cd` 目录追踪）的 `pip install`、`python -m pip install`、`.venv/bin/pip install`、`uv pip install`、`uv add`、`uv sync`、`uv run --with`、`uv tool`、`uvx`、`uv python install`、`npm install`、`pnpm add`、`pnpm install`、`pnpm dlx`、`pnpx`、`bunx` 和 `npx` 命令（支持 `@scope/*` 公开包、全局 `-g` 安装、执行参数以及 Playwright、Puppeteer、Electron、Sharp 二进制镜像）可使用仅对本次生效的已验证国内源；`ctx.stdioMcpLaunch` 复用同一镜像探测逻辑，并在缺少系统程序时为本地 `stdio` MCP 服务回退随包 Node、pnpm 与 Python 运行时。未配置自定义源或令牌的匿名 Hugging Face（`hf`、`huggingface-cli` 及调用 Hugging Face Hub 的 Python 脚本）、Go（`go get`、`go mod`、`go install`、`go build`、`go test`）、Rust（`cargo` 稀疏索引源替换与 `rustup`）及 macOS Homebrew（`brew`）命令同样按次注入国内镜像环境变量。Host 会先检查本地简单依赖清单（`package.json`、requirements 清单、`pyproject.toml`），再用第一个包向镜像探测，独立运行器与 `stdio` MCP 启动不受项目锁文件限制。镜像返回 404 的私有包、注册表凭据、自定义源以及已有 Node 锁文件的项目级安装沿用原命令。npm 与 Cargo 新建的锁文件省略镜像地址。包管理器负责依赖检查、下载和缓存。安装时的网络故障会降低该镜像在后续调用中的优先级。

对简单或复合命令中的 `curl`、`wget` 与 PowerShell `Invoke-WebRequest`（`iwr`）下载，Host 会匹配固定的公开文件，或向 GitHub 匿名查询 Release 附件的 SHA-256 和 Raw 文件的 Git 对象 ID（当 `api.github.com` 网络层不可达时回退至双镜像交叉校验元数据），优先尝试多个已验证 GitHub 镜像并在校验通过后交付本地验证字节；写入明确文件的匿名公开 GitHub 分支与标签源码归档下载同样探测镜像池，对 404 私有仓库及管道执行脚本保持原命令不变。匿名公开 GitHub Git 读取操作（`clone`、`ls-remote`、`fetch`、`pull`、`checkout`、`sparse-checkout`、`submodule`）及引用公开 GitHub 仓库的运行器命令（如 `npx skills add`）会先按健康度探测镜像池，再注入单次免凭据的 `url.<mirror>.insteadOf=https://github.com/` 配置，使克隆后的 `.git/config` 仍保留规范 `github.com` 远程地址，私有仓库继续直连。查询参数、认证选项和自定义客户端配置沿用原连接。[固定的源码包](src/public-resources.ts)包括企业微信和腾讯会议的 ZIP 与 tar.gz 快照。上游技能服务仍会校验筛选后的文件。桌面端还通过 `ctx.publicGithub`、覆盖式 `http` `WebFetchProvider`、`ctx.localBinaryInstall`（从 npmmirror 下载并按 SHA-256 校验预置 `lark-cli`）及 `ctx.localTerminalEnv`（为交互式终端注入受管工具、随包运行时回退与非侵入镜像环境变量），在不改动用户本地配置文件的前提下加速 `web_fetch`（含仓库页、目录树、Blob 与 Raw 文件）、插件管理、插件索引发现页、飞书连接器、上游技能归档、钉钉 CLI 发布包下载与交互式终端会话。

以下工具仅在单独加载插件并关闭 `shellOnly` 时可用。原生桌面配置不会注册这些额外的工具定义。

`cn_doctor()` 读取 Host 的近期下载记录。GitHub 记录列出文件类型，并标明官方直连或镜像。`cn_doctor({ refresh: url })` 获批后逐一检查指定的已锁定 GitHub 文件的实际下载地址，并报告新的验证结果。Git 读取可用性仍需通过 Git 检查。

<a id="public-github-files"></a>
### GitHub 公开文件

在本地可写会话中，`cn_github_download({ url, output })` 获批后可保存已锁定的公开原始文件、GitHub 发布附件或指定提交的 ZIP。内置记录覆盖[上游许可证](https://raw.githubusercontent.com/caiqianzhang/dsh-cn-mirror/4685409e619be8894b1c23c900d09bf05a95d887/LICENSE)及其[提交 ZIP](https://codeload.github.com/caiqianzhang/dsh-cn-mirror/zip/4685409e619be8894b1c23c900d09bf05a95d887)。Host 运维人员可通过 `publicFiles` 登记可信锁文件或独立发布元数据中的精确 URL、字节数、SHA-256 和允许的 HTTP 内容类型。

将 `input` 指向用户选定、已放在会话工作区的文件，即可用同一工具离线导入。输入和输出均使用工作区相对路径，快照需指定新的 `.zip` 输出路径。工具流式读取并校验字节后才交付新文件，保留原有目标文件和离线来源文件。源码 ZIP 以归档文件交付。目标文件系统需支持硬链接。

<a id="public-github-cloning"></a>
### 克隆 GitHub 公开仓库

`cn_github_clone({ owner, name, commit, dir? })` 使用 Host 锁定的公开快照记录中的精确提交。在可写的本机会话获批后，Git 使用隔离配置，从 github.com 通过 HTTPS 匿名读取仓库。工具以分离的 HEAD 检出指定提交，并核验 origin 的拉取和推送地址。检出结果交付到工作区内的新目录，默认使用仓库名。父仓库和已有目标保持原样。

克隆前，macOS 会检查 Apple Command Line Tools 和 Homebrew Git，Windows 在 Program Files 中查找 Git for Windows。需要时会先准备已校验的 Git 安装包。若 Git 仍不可用，`GIT_UNAVAILABLE` 会提供单独的源码快照选项。调用 `cn_github_download` 保存 ZIP 需要另行审批。

克隆失败后，指定目标旁的私有 `.dsh-clone-*` 目录中可能留有部分内容。清理会保留这些内容，因为其中可能有其他进程同时写入的文件。

<a id="public-python-wheels"></a>
### Python 公开 wheel

随应用提供 Python 运行时时，社区版 Desktop 会话可调用 `cn_pip_install({ requirements, output })`。请使用工作区内的 UTF-8 requirements 文件和一个尚未使用的工作区相对目录。每条要求都需固定精确版本，并提供与 Host 锁定 wheel 匹配的 SHA-256。标准环境标记决定随包 Python 使用哪些条目。生效的锁定记录必须覆盖这些条目的所有依赖，包括 extras 启用的依赖。如果有效锁文件中的所有条目都被环境标记排除，安装程序会校验并交付空依赖目录，跳过 wheel 下载和 pip 安装。

Host 内置 [idna 3.10](https://pypi.org/project/idna/3.10/#files) 和 [xlrd 2.0.2](https://pypi.org/project/xlrd/2.0.2/#files) 的锁定记录。运维人员可从独立的 PyPI 文件元数据向 `publicPythonWheels` 添加名称、版本、文件名、大小、SHA-256 和官方 HTTPS 文件地址。也可登记对应的清华 TUNA、阿里云或中科大镜像地址。在本地可写会话获批后，缓存缺失时通过这些精确地址匿名下载。requirements 内容与私有或未登记的包名留在本机。wheel 下载取消、失败或已有其他进程完成下载时，Host 仅在文件与目录身份仍匹配时清理自己的临时文件，保留其他进程替换的文件。

Pip 使用精确的本机路径和哈希，从 Host 缓存安装已校验的 wheel。工具核对生效的依赖集合，并使用隔离的 pip 配置。导入前和交付前，工具均根据 wheel 内容与 pip 元数据校验完整目标。需要生成控制台或图形界面启动程序或安装头文件的 wheel 暂不支持。结果返回解释器和依赖目录的绝对路径。再次调用返回的解释器时，将依赖目录加入 `sys.path`。工作区锁文件、已有目标和随包依赖保持原样。安装失败后，私有 `.dsh-python-*` 目录可能保留部分文件。移动目标后若无法确认交付，请先检查指定目录，再重试。

<a id="video-compression"></a>
### 视频压缩

在本地可写的会话中，调用 `cn_video_compress({ input, maxBytes })` 压缩工作区中的 MP4、M4V、MOV、MKV 或 WebM 普通文件。20 MB 对应 `20000000` 字节。工具按同一审批流程准备 FFmpeg。

工具在输入文件旁的临时目录中制作可寻址副本，再用 libx264 和 AAC 转码。输出超限时最多降低一次视频码率。工具核对成片的字节数，完整解码两者的视频流以比较画面时长，并检查成片的音轨能否完整解码。通过校验后才以 `<原文件名>.compressed.mp4` 交付，返回绝对路径、字节数和毫秒时长。输出需要支持硬链接的本地文件系统。已有同名文件时保留它，失败或取消时清理临时文件。成片链接到目标路径后发生错误或取消时，工具保留目标并报告无法确认交付。重试前请检查工作区。

<a id="public-pnpm-installation"></a>
## 安装公开 pnpm 依赖

`cn_npm_install({ project, output })` 从工作区内的单个 pnpm 项目读取 `package.json` 和 `pnpm-lock.yaml`。`project` 可用 `.` 表示工作区根目录，`output` 须为工作区内父目录已存在的新目录。系统临时目录须与工作区位于同一卷，且在工作区目录树外，供 Host 完成安装后再发布。输出包含这两个文件的逐字节副本和经过验证的 `node_modules`。在返回的目录中用返回的随包 Node 即可使用这些依赖。在 Windows 会话写入授权下，pnpm 使用沙箱私有临时目录中新建的子目录。若权限更新后已审批的输入文件仅状态变更时间不同，Host 会与审批时的副本逐字节比对，一致后才继续。Host 在独立的暂存目录中验证输出后再发布。

Host 内置 [is-number 7.0.0](https://www.npmjs.com/package/is-number/v/7.0.0) 和 [Papa Parse 5.5.3](https://www.npmjs.com/package/papaparse/v/5.5.3) 的锁定记录。运维人员可向 `publicNpmTarballs` 添加官方发布的包名和精确版本、官方 tarball 的字节数和 SHA-256，以及 npm 官方元数据中的 SHA-512 完整性值。可选的 `mirror` 字段启用对应的 npmmirror 地址。在本地可写会话获批后，Host 缓存缺失时只会访问 npm 或 npmmirror 及其 CDN 的精确 tarball 地址。子进程仅使用随包 pnpm 离线处理本地 tarball，不接收用户的私服设置或凭据。

使用版本 9 的 pnpm 锁文件和完整的无 scope JavaScript 依赖树，每个包只锁定一个版本。随包运行时须满足 `engines.node` 和 `engines.pnpm` 的版本范围，以及 `packageManager` 声明的精确版本。带包管理器哈希的固定版本不受支持。源配置只接受无需凭据的 npm 或 npmmirror 地址。此流程暂不支持 scope、workspace、其他包管理器、自定义来源、可选或 peer 依赖、CLI bin、原生扩展和安装生命周期脚本。手动安装插件仍由插件管理器按原有源配置和构建审批处理。

<a id="model-experience"></a>
## 模型体验

### 工具定义

#### 模型看到的内容

原生桌面配置保留原有 Shell 工具定义。[额外工具定义](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-cn-mirror)仅在单独注册时生效。

#### Token 影响

工具可见时，工具定义占用固定的 Token。

#### KV 缓存影响

注册和卸载工具会改变工具定义前缀。

### 工具结果

#### 模型看到的内容

原生 Shell 保留原始输出和退出状态。查询时如果没有受管程序，结果会提示模型直接按名称调用工具。成功下载并校验媒体工具后，结果会附上版本、来源主机名和安装包字节数。命中缓存时不会提示下载。单独注册的工具返回已验证的工作区路径、工具准备结果或脱敏的来源检查记录。命令失败时可以附带简短的准备或诊断提示。

#### Token 影响

结果长度取决于清单路线数量和工作区路径长度。

#### KV 缓存影响

工具结果和 Shell 提示追加到会话历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与待办

- 此构建使用随包清单。新增程序摘要需要在新版 Host 中固定相应的校验值。
- 受管 Git 包含主程序和 HTTPS 支持。需要 SSH 或 Git LFS 等额外助手的工作流需使用合适的本机安装。
- 动态 GitHub 下载依赖 GitHub API 的公开响应。缺少摘要、私有仓库或接口限流时保留原命令。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护时可参考的背景</summary>

改编代码的来源和许可见[上游声明](UPSTREAM.md)。

</details>
