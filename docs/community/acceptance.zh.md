# 社区桌面版验收

[English](acceptance.md) | 中文

## 摘要

用[验收判定脚本](../../scripts/community/qualify.ts)核对一个已评审的发行版本。只有 `stable` 退出码为 0。其他结果均返回 1，禁止正式发布。脚本检查提交记录的一致性。评审人员核实观测结果，另行取得账号访问、付费、签名和发布授权。

## 本地安装包对话

使用一次性图形会话，事先在 Node 24 环境中安装仓库依赖并完成 `pnpm run build:artifacts`。断开外网，保留本机回环。使用原文件名和[独立发行检查](release.zh.md)记录的 SHA-256。[社区版测试](../../apps/desktop/tests/packaged-chat/community.mjs)接受本机 Apple Silicon DMG 或 Windows x64 NSIS EXE。脚本检查私有副本，以只读方式挂载或用 7-Zip 解压，直接运行包内程序，无需安装。

macOS 测试会重定向主目录。Windows 使用名为 `dsh-smoke` 的干净虚拟机账号或 Windows 沙盒账号 `WDAGUtilityAccount`，在测试进程设置 `DSH_DISPOSABLE_WINDOWS_ACCOUNT=1`。Windows 需要安装在 Program Files 下的完整 7-Zip、默认本地漫游目录且不存在 DSHCommunity 文件夹。结束后丢弃虚拟机。脚本保留该账号的漫游配置。桌面版可能注册协议处理程序和创建工作区。

```sh
node apps/desktop/tests/packaged-chat/community.mjs --artifact "<absolute installer path>" --sha256 "<64 hex digits>"
```

脚本核对 Electron、会话、日志和 Harness 路径，然后在空白欢迎页选择 API Key，使用生成的测试值和回环模拟模型。只有[用户消息匹配、完整回复可见](../../apps/desktop/tests/packaged-chat/README.zh.md)且清理成功才返回 0。`packaged-chat` 只能记为 `fixture`。另行实测安装、认证和下载。

## 证据记录

复制[空 JSON 数组](../../scripts/community/evidence.template.json)到 `.dsh-report/evidence.json`。记录与报告仅保留在本机，不含凭据、Cookie、用户名、私人路径、文档和模型内容。登录、推理与网络测量分别保存脱敏日志。填写前参考[模拟样例](../../scripts/community/qualify.spec.ts)。

```json
[{"platform":"macos-14-arm64@14.7.1","build":"1.0.0","artifactHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","check":"account-login","kind":"live","status":"BLOCKED"}]
```

仅使用上述六个字段。每个系统每项检查填写一行。实测成功标 `PASS`，检查失败标 `FAIL`，缺少证据标 `BLOCKED`。所有记录使用同一个完整 SemVer 构建版本。同一目标的两个系统版本使用同一份小写 SHA-256。Windows 和 Mac 的摘要必须不同。未知检查、重复记录和混用版本都会阻止通过验收。

按 `windows-10-22h2-x64@19045.1000`、`windows-11-x64@26100.1000`、`macos-14-arm64@14.7.1` 和 `macos-current-arm64@26.1` 填写，把 `@` 后的示例版本替换为实际 Windows 构建号与修订号或 macOS 产品版本。核实当前 macOS 稳定版和各验收机的原生架构。干净安装验收机与构建机、自动化测试环境分开。

| 类别 | 各系统必测项 |
| --- | --- |
| native | `clean-machine` 和 `offline-start` 要求路径包含中文和空格，系统未安装 Node、Python、Git 或 FFmpeg，断开软件源后能启动。 |
| fixture | `packaged-chat` 须通过上面的本地安装包对话。 |
| live | `account-login` 记录个人账号授权。`model-account` 和 `model-key` 分别用选定凭据向官方服务发起一次短调用。 |
| native | `relaunch`、`sign-out` 和 `no-billing-switch` 检查会话重启、退出登录和切换凭据前的明确同意。 |
| live | 屏蔽境外依赖源，保留官方推理服务。`xlsx-42` 汇总表格结果为 42。`video-20mb` 使用超过 20,000,000 字节的输入，输出不超过该上限并可完整解码。 |
| native | `repeat-offline` 重做任务时无需下载工具。`originals` 比对输入文件前后摘要。 |
| fixture、native 或 live | 检查 `auth-failure`、`revoked`、`insufficient-funds`、首源 `timeout`、`rate-limit`、`disk-full`、`cancel-restart`、`bad-manifest`、`source-html`、`wrong-hash`、`wrong-architecture`、`concurrent`、`interruption` 和 `persistent-shell`。故障注入标 fixture。旧工具应保持可用，已产生副作用的命令不得重放。 |
| native | `offline-import`、`permission-denied` 和 `resume-session` 要求拒绝权限后不自动重试，恢复后能继续原会话。 |
| live | `public-file` 校验公开文件摘要。执行 `git-clone` 或经同意并标注无历史的 `git-snapshot`，在同一工作区分别完成隔离的 `python-import` 和 `node-import`。 |
| native | `unavailable-tools` 确认模型无法选择未开放工具。`coexistence`、`profile-isolation`、`upgrade`、`rollback` 和 `uninstall` 需保留用户文件、设置、PATH、工作区、另一通道与官方版。拒绝官方更新。 |
| live | `domestic-file-1` 和 `domestic-file-2` 要求在两条大陆普通网络[匿名下载完整安装包](channels.zh.md)并核对摘要。 |
| native | `browser-install` 保留浏览器下载的安全标记并检查安装、首次启动和系统提示。`release-verified` 要求发行者和包内容验证通过，更新元数据获批，满足平台签名和 Mac 公证要求。按实测身份另记 `channel-preview` 或 `channel-stable`。 |

## 判定

```sh
pnpm exec tsx scripts/community/qualify.ts --input .dsh-report/evidence.json
```

核对总体结论和各系统缺口。核心检查失败、覆盖不足或没有可用模型路径均会阻止通过验收。核心检查和一条真实模型路径通过后，缺少分发或签名条件时仅为 `local`。已验证的预览版须具备完整分发条件、`model-key` 成功、两条账号记录均明确因授权不可用而阻塞，且 native `key-required` 确认已说明需自备 API Key 并自行付费，才可标为 `key-preview`。`stable` 要求四个系统均具备正式版身份、非预发行版本、完整分发条件和两条真实模型路径。每版记录未覆盖能力与限制。
