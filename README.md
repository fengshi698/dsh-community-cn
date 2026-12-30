# DSH Community CN

English | [中文](README.zh.md)

**DSH Community CN is an independent desktop fork of [DeepSeek Harness 0.4.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.2) for people working on mainland Chinese networks.** It keeps the upstream sign-in, chat, and command approval screens. The community name, icon, profile, and update channel are separate.

## Why this fork exists

Ask the agent to check the length of a video, and it may run `ffprobe`. If the executable is missing, a simple question can turn into a search for the right download, a long wait for GitHub Releases, and a manual change to `PATH`.

This fork handles that step inside the existing shell call. After the normal permission check, the desktop app looks for a verified cached copy or a recognized local installation. If needed, it downloads the matching package, checks its size and SHA-256 digest, verifies the extracted files, and tests the program. The original command runs once. Subsequent calls can reuse the verified copy.

| Task | Tool | Download routes |
| --- | --- | --- |
| Read duration, resolution, and codecs | FFprobe | npmmirror, then npm |
| Convert or compress media | FFmpeg | Tsinghua TUNA, Alibaba Cloud, USTC, and PyPI |
| Work with repositories on Windows x64 | Git | Huawei Cloud, then Git for Windows |
| Work with repositories on Apple silicon | Git | Third-party GH-Proxy, then GitHub Releases |

**What goes through a mirror?** The app requests fixed public tool packages. It does not send chat messages, local media, repository URLs, or credentials to these mirrors. Git operations such as `clone` and `push` still use your configured remotes. Model requests and general network traffic keep their existing routes.

## Developer preview

On **macOS arm64 and Windows x64**, automatic setup applies to direct `ffmpeg`, `ffprobe`, and `git` commands in writable local Bash and PowerShell sessions. It leaves read-only sessions, remote workspaces, explicit executable paths, and calls inside scripts alone. It adds no installer prompt and leaves your system `PATH` unchanged.

The first download needs a working source. If every source is unreachable, the shell falls back to its usual command lookup. The managed Git package covers local operations and HTTPS. Install a suitable Git distribution for SSH or Git LFS. See [tool preparation](packages/skill/tool-cn-mirror/README.md) for the checks and limitations.

This repository provides a **source preview**. The macOS build has been exercised on Apple silicon. Windows package checks still need confirmation on a Windows machine. This preview has no signed update feed. Review the [safety notice](SAFETY.md) and [release checks](docs/community/release.md).

## Run

### Run from source

To try **DSH Community Preview**, install Git, Node.js 24.22.3, pnpm 11.28.5, and the [native build prerequisites](docs/development.md). Building from source requires separate downloads for dependencies and Electron.

```sh
git clone https://github.com/fengshi698/dsh-community-cn.git
cd dsh-community-cn
pnpm install --frozen-lockfile
pnpm run build
pnpm --dir apps/desktop run start --community
```

Open a writable local workspace containing a video and ask the agent to use FFprobe to report its duration and resolution. The original command stays visible in the conversation. The first call may take longer while the app prepares the tool.

### Run from npm

For the upstream Web UI, run `npx @deepseek-ai/dsh web`, or run `pnpm dsh web` after the source build. These launch the Web UI without the community desktop integration. See the [Web UI guide](docs/user/guide/index.md).

## Community and support

Report problems with this fork in [DSH Community CN Issues](https://github.com/fengshi698/dsh-community-cn/issues). Include the operating system, CPU architecture, tool, and error message. Remove API keys, private URLs, and personal paths before posting.

## Contributing

Read the [contribution guide](CONTRIBUTING.md). The desktop integration adapts parts of [dsh-cn-mirror](packages/skill/tool-cn-mirror/UPSTREAM.md) under its [MIT license](packages/skill/tool-cn-mirror/LICENSE.cn-mirror).

## Development

Start with the [desktop application](apps/desktop/README.md), [development guide](docs/development.md), and [architecture](docs/architecture.md). Coding agents should follow [AGENTS.md](AGENTS.md).

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
