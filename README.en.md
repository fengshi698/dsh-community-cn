# DSH Community CN

English | [中文](README.md)

**DSH Community CN is an independent, unofficial desktop fork of [DeepSeek Harness 0.4.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.2) built for mainland Chinese networks.** It keeps the upstream sign-in, chat, command approval, and sandbox flows while handling tool setup, environment resolution, public package mirrors, local MCP runtimes, and public GitHub access automatically. Its product name, icon, profile directory, and update channel stay separate so it can coexist with the official desktop app.

## Advantages over the official edition

On mainland Chinese networks, the model can plan a task in seconds, while downloading CLI tools, editing `PATH`, installing overseas packages, and reaching GitHub plugins often take most of the wall time. The table below summarizes how this fork improves on the official desktop edition:

| Area | Official desktop edition | DSH Community CN |
| --- | --- | --- |
| Everyday CLI tools (FFmpeg / FFprobe / Git) | Users find platform builds, download from overseas hosts, and configure `PATH` manually; agent-driven setup frequently hits dead links or timeouts | Prepares verified architecture-matched builds from domestic mirrors inside the approved shell call, runs them by absolute path without changing `PATH`, and reuses them across sessions |
| Download speed and resilience | No built-in domestic mirror ranking or slow-transfer failover; sensitive to overseas network stalls | Probes up to five domestic mirrors concurrently for large files, switches mid-transfer when another mirror is estimated to finish sooner, falls back to the official source, and resumes via strong ETags |
| Public Python / Node packages and binaries | `pip`, `uv`, `npm`, `pnpm`, and `npx` connect directly to overseas registries; binaries such as Playwright download slowly | Probes and applies a verified domestic mirror per invocation (including `@scope/*` public packages and Playwright, Puppeteer, Electron, and Sharp binary mirrors) while preserving custom registries and proxies |
| Local `stdio` MCP servers | Relies on system Node or Python installations and fetches runtime packages directly from overseas registries | Falls back to Desktop's bundled Node, pnpm, and Python runtimes when system binaries are missing and injects verified domestic mirrors for smoother zero-config startup |
| GitHub assets, clones, plugins, and DingTalk | Plugin installs, Discover pages, shell downloads, `git clone`, and DingTalk CLI fetches all hit GitHub directly and often stall or fail | Accelerates public GitHub plugin installs/updates, Discover indexes and icons, `curl`/`wget`/`iwr` downloads, anonymous public `git clone`, and DingTalk CLI downloads with digest checks and direct fallback |
| Isolation and privacy boundary | Single profile directory and official app identity | Separate app name, icon, user data directory, and update channel to coexist with the official app; mirrors receive only anonymous public URLs—never chats, local files, private repos, or API keys |

Six practical advantages in daily use:

- **Zero manual downloads or `PATH` edits for media and Git tools.** In writable local Bash and PowerShell sessions on macOS arm64 and Windows x64, direct calls to `ffmpeg`, `ffprobe`, or `git`—plus `ffmpeg` and `ffprobe` in simple command lists, pipes, and Bash loops—first check trusted local installations and verified caches. When missing, Desktop downloads the matching package from domestic mirrors, verifies its byte size, SHA-256 digest, native executable header, and smoke behavior, and executes it by absolute path without altering `PATH`. Path lookups (`which`, `command -v`, `Get-Command`) recognize managed tools without triggering downloads and hint the model to call missing tools directly by name.
- **Concurrent mirror racing, slow-transfer failover, and resumable transfers.** For first-time large downloads, Desktop samples up to five domestic mirrors concurrently (default 256 KiB or a two-second window) and continues on the fastest connection. If throughput drops and switching to a sampled alternative is estimated to finish sooner, Desktop switches automatically, ranks sources by recent reliability and speed, resumes partial downloads verified by strong ETags and byte ranges, and falls back to the official source if all mirrors fail.
- **Domestic mirrors for Python/Node packages and heavy post-install binaries.** Supported `pip`, `python -m pip`, `uv` (`uv pip`, `uv add`, `uv sync`, `uv run --with`, `uv tool`, `uvx`, `uv python install`), `npm`, `pnpm` (`pnpm add`, `pnpm install`, `pnpm dlx`), and `npx` calls probe reachable domestic indexes for that single invocation, covering `@scope/*` public packages and binary mirrors for Playwright, Puppeteer, Electron, and Sharp. Existing custom indexes, proxies, credentials, existing Node lockfiles, and private packages absent from mirrors keep the original command untouched, and newly created npm lockfiles omit mirror URLs.
- **Smoother out-of-the-box local `stdio` MCP launches.** When starting a local `stdio` MCP server without system Node, pnpm, or Python, Desktop falls back to its bundled runtime and reuses domestic package and binary mirror probing (including Node distribution mirrors), cutting setup failures caused by missing runtimes or registry timeouts.
- **End-to-end acceleration for plugins, public GitHub transfers, and DingTalk CLI.** Adding or updating public GitHub plugins and browsing GitHub-hosted plugin indexes, icons, and README details on the Plugins and Discover pages automatically route through ranked mirrors and prepare managed Git when needed. Supported `curl`, `wget`, and PowerShell `Invoke-WebRequest` (`iwr`) downloads check release assets against SHA-256, raw files against Git object IDs, or bundled source archives (including WeCom and Tencent Meeting snapshots) against pinned digests. Anonymous public `git clone` calls inject a one-shot credential-free mirror rewrite so `.git/config` keeps canonical `github.com` remotes, and DingTalk CLI setup races domestic and official release candidates with digest verification.
- **Non-intrusive system posture with intact security boundaries.** Global network settings and system `PATH` remain untouched, and install commands are never replayed automatically. Domestic mirrors and the third-party GH-Proxy service receive only anonymous public URLs—never conversations, local files, or API keys. `git push`, SSH remotes, private repositories, and model API requests always keep their original direct connections.

## Why this fork exists

Ask the agent to check the length of a video, and it may run `ffprobe`. If the executable is missing, a simple question can turn into a search for the right download, a long wait for GitHub Releases, and a manual change to `PATH`.

This fork handles that step inside the existing shell call. After the normal permission check, the desktop app looks for a verified cached copy or a recognized local installation. If needed, it downloads the matching package, checks its size and SHA-256 digest, verifies the extracted files, and tests the program. The original command runs once. Subsequent calls can reuse the verified copy.

| Task | Tool | Download routes |
| --- | --- | --- |
| Read duration, resolution, and codecs | FFprobe | npmmirror, Tencent Cloud, Huawei Cloud, npm |
| Convert or compress media | FFmpeg | Tsinghua TUNA, Alibaba Cloud, USTC, Tencent Cloud, Huawei Cloud, PyPI |
| Work with repositories on Windows x64 | Git | Huawei Cloud, npmmirror, Tsinghua TUNA, Nanjing University, Git for Windows |
| Work with repositories on Apple silicon | Git | Third-party GH-Proxy, then GitHub Releases |

## Developer preview

On **macOS arm64 and Windows x64**, automatic setup applies to direct `ffmpeg`, `ffprobe`, and `git` commands in writable local Bash and PowerShell sessions. FFmpeg and FFprobe also work in simple command lists, such as listing files and checking video metadata in one call or extracting frames in a Bash loop. Path lookups alone never download tools. Read-only sessions, remote workspaces, explicit executable paths, and calls inside separate scripts keep their usual behavior. There is no extra installation prompt, and the system `PATH` stays unchanged.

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
