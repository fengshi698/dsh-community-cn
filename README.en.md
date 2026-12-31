# DSH Community CN

English | [中文](README.md)

**DSH Community CN is an independent desktop fork of [DeepSeek Harness 0.4.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.2) for people working on mainland Chinese networks.** It keeps the upstream sign-in, chat, and command approval screens. The community name, icon, profile, and update channel are separate.

## Why this fork exists

Ask the agent to check the length of a video, and it may run `ffprobe`. If the executable is missing, a simple question can turn into a search for the right download, a long wait for GitHub Releases, and a manual change to `PATH`.

This fork handles that step inside the existing shell call. After the normal permission check, the desktop app looks for a verified cached copy or a recognized local installation. If needed, it downloads the matching package, checks its size and SHA-256 digest, verifies the extracted files, and tests the program. The original command runs once. Subsequent calls can reuse the verified copy.

| Task | Tool | Download routes |
| --- | --- | --- |
| Read duration, resolution, and codecs | FFprobe | npmmirror, Tencent Cloud, Huawei Cloud, npm |
| Convert or compress media | FFmpeg | Tsinghua TUNA, Alibaba Cloud, USTC, Tencent Cloud, Huawei Cloud, PyPI |
| Work with repositories on Windows x64 | Git | Huawei Cloud, npmmirror, Tsinghua TUNA, Nanjing University, Git for Windows |
| Work with repositories on Apple silicon | Git | Third-party GH-Proxy, then GitHub Releases |

**Public dependencies and local MCP servers.** Desktop probes domestic indexes for supported `pip`, `uv` (`uv pip`, `uv add`, `uv sync`, `uv run --with`, `uvx`, `uv python install`), `npm`, `pnpm`, and `npx` commands—including `@scope/*` public packages and binary download mirrors for Playwright, Puppeteer, Electron, and Sharp—applying the selected index to that invocation alone. Local `stdio` MCP servers also fall back to the bundled Node, pnpm, and Python runtime when system binaries are absent and receive verified domestic package mirrors. Existing registry settings, authentication, and unpublished private packages keep the original command. The package manager handles resolution, installation, and caching.

**GitHub downloads, DingTalk CLI, and plugins.** Desktop accelerates supported `curl`, `wget`, PowerShell `Invoke-WebRequest`, and anonymous public `git clone` calls, races DingTalk CLI release mirrors, and routes public GitHub operations on the Plugins and Discover pages. Shell file downloads check release assets against SHA-256, raw files against Git object IDs, and selected source archives against bundled digests; public `git clone` calls inject a one-shot credential-free mirror rewrite so `origin` stays on canonical `github.com`; adding public GitHub plugins and browsing GitHub-hosted plugin indexes, icons, and README details automatically try ranked mirror routes and prepare managed Git when needed. The third-party GH-Proxy service receives only anonymous public URLs.

**Unavailable mirrors.** Desktop ranks sources by recent success and throughput. Managed transfers can fall back to other mirrors and the original source. Verified files are reusable. Sources with strong ETags and range support can resume across attempts. The app never replays an install command.

The app leaves global network settings unchanged. It keeps conversations, local files, and API keys out of mirror requests. Git pushes, SSH remotes, private repositories, and model requests keep their original connections.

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
