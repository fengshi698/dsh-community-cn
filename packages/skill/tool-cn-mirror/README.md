---
description: "On-demand verified FFmpeg, FFprobe and Git downloads for community Desktop shell commands."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-cn-mirror

English | [中文](README.zh.md)

## Summary

Community Desktop enables anonymous domestic mirror acceleration across platforms (`ctx.communityMirrorEnabled`), while on macOS arm64 and Windows x64 (`ctx.communityToolTarget`) it also downloads and verifies pinned FFmpeg, FFprobe and Git executables on demand through the ordinary Bash and PowerShell tools. The Host checks for a verified local installation before downloading a missing executable. The application name and icon identify the build.

## Table of Contents

- [Catalog selection](#catalog-selection)
- [Downloads](#downloads)
- [Staging](#staging)
- [Managed installations](#managed-installations)
- [Desktop tools](#desktop-tools)
- [Public pnpm installation](#public-pnpm-installation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="catalog-selection"></a>
## Catalog selection

`selectCatalog(target, saved, incoming)` selects a catalog offline. It verifies the original Base64-decoded bytes with a bundled Ed25519 public key before parsing UTF-8 JSON. Entries must match the exact target. A candidate replaces the current catalog at a strictly higher revision. Ties favor the built-in catalog, then the saved catalog.

The community Host reads the highest compatible signed revision from `catalog-<target>.json` in its channel home. A build with a configured HTTPS endpoint and dedicated catalog key checks once in the background at Host startup. A newer signed catalog can change download sources for pinned executables. It takes effect at the next Host start, keeping the running tools, diagnostics and consent prompts on one revision. A failed refresh leaves the last verified file in place. This build ships without a catalog endpoint or key.

The FFmpeg catalog pins `imageio-ffmpeg` 0.8.2 wheels from Tsinghua TUNA, Alibaba Cloud, USTC, Tencent Cloud, Huawei Cloud and PyPI. The wheel wrapper uses BSD-2-Clause. The macOS binary reports GPL-2.0-or-later, and the Windows binary embeds the GPL-3.0-or-later license text. See the [PyPI file records](https://pypi.org/project/imageio-ffmpeg/0.8.2/#files).

<a id="downloads"></a>
## Downloads

The Host supplies the cache directory and download settings to `createTransport`. The transport validates each cache hit and completed transfer against the catalog's byte count and SHA-256 digest. If Windows denies cache replacement while another caller reads the file, the transport reuses it only after verifying its size and digest. Mirror requests use anonymous HTTPS and follow redirects within the source's hostname allowlist. A mirror's Retry-After delay leaves other sources available for download.

FFprobe 9.0.2 uses npmmirror, Tencent Cloud and Huawei Cloud before npm. Windows uses MinGit 2.56.1.2 from Huawei Cloud, npmmirror, Tsinghua TUNA and Nanjing University before Git for Windows. macOS uses the arm64 dugite-native 2.56.1 archive via GH-Proxy before GitHub Releases.

The Host ranks mirrors by recent failures, success rate and transfer time per byte. For a fresh large download it compares actual file data from up to five mirrors (`download.probeConcurrency`). By default the first response to supply 256 KiB (`download.probeBytes`) continues on the same connection. A smaller sample can qualify after two seconds (`download.slowWindowMs`), capped by the idle timeout. Small files and package index lookups contact at most two sources at once. Managed archives and GitHub files reserve the original source for fallback.

If a transfer delivers less than one sample during a window and more than one sample remains, the Host compares the estimated time to finish against the time to restart from the fastest live alternative. It switches only when restarting looks faster. Switching mirrors discards the previous source's bytes. Every completed download and cache hit still requires verification.

One interrupted prefix per digest can survive cancellation or restart. The Host tries its source first, without competing probes. The cache stores fingerprints of the original URL and final URL with its strong ETag. Only a fresh match and an exact byte range allow continuation. A changed validator or a full response restarts the transfer.

<a id="staging"></a>
## Staging

The Host extracts only approved files into a private staging directory. It checks expanded sizes and executable headers, preserves macOS quarantine or Windows Zone.Identifier metadata and verifies the pinned digests. FFmpeg processes a synthetic frame. FFprobe reads a short synthetic WAV. Git must report the pinned version, and the Host checks its HTTPS helper, libraries and certificate files before use. The Host never runs package install scripts.

The Host issues the process capability for approved absolute executable paths. Each launch inherits the Session and enclosing tool call's sandbox policy and uses the Host subprocess provider with cancellation and bounded output. The Host filters the child search path at each launch, excluding the Host working directory, the current Session workspace, and its subdirectories. Workspace file effects are governed by the resolved policy.

<a id="managed-installations"></a>
## Managed installations

One store per community Host keeps verified executables under `tools/<platform>/<tool>/<archive-digest>` in the community home. A prepare request checks the installed executable with its own Session runner. If the store has no installed candidate, it can check the trusted Homebrew or Program Files locations present on the Host's PATH.

Concurrent prepare requests for the same digest share the transfer. Each request can cancel independently. One caller's functional checks and cancellation never authorize another caller. The active pointer updates only after a complete directory passes the checks. If the active executable is damaged, the store can use the intact previous version. On restart it removes abandoned staging directories and can recheck a complete version left before pointer replacement.

The Host verifies managed files without starting a subprocess when looking up the current installation.

<a id="desktop-tools"></a>
## Desktop tools

The Desktop overlay sets `shellOnly` to true. After ordinary shell authorization, a direct `ffmpeg`, `ffprobe` or `git` invocation in a local writable Session resolves to a verified executable. The Host preserves the shell call and its arguments, leaves the system search path unchanged and never replays commands.

The Host also recognizes bare `ffmpeg` and `ffprobe` commands in simple lists and pipelines, including `ls clip.mp4; ffprobe clip.mp4`. In Bash, this also covers simple branches and loops such as `for f in *.mp4; do ffprobe "$f"; done`. It prepares each referenced executable once before the shell evaluates the list, even if a conditional branch later skips it. Quoted arguments, explicit executable paths and embedded scripts do not request tools. For complex scripts, invoke each media tool in its own shell call.

A lookup such as `which ffmpeg`, `command -v ffmpeg` or `Get-Command ffmpeg` can find a verified managed executable. A standalone lookup never starts a download. If the tool is missing, the result reminds the model to invoke it by name so the Host can prepare it. A lookup and invocation of the same tool in one simple list share the verified path.

Read-only Sessions, remote workspaces, separate scripts and arbitrary explicit paths retain normal shell resolution. Fresh shells pass the resolved working directory to the Host. The Host recognizes bundled Python and pnpm paths as well as bare package manager names.

A plain or compound (`&&`, `;`, newline with `cd` directory tracking) `pip install`, `python -m pip install`, `.venv/bin/pip install`, `uv pip install`, `uv add`, `uv sync`, `uv run --with`, `uv tool`, `uvx`, `uv python install`, `npm install`, `pnpm add`, `pnpm install`, `pnpm dlx`, `pnpx`, `bunx` or `npx` command (including `@scope/*` public packages, global `-g` installs, runner arguments, and Playwright, Puppeteer, Electron or Sharp binary mirrors) can use a verified domestic index for that process; `ctx.stdioMcpLaunch` shares the same mirror routing and falls back to the bundled Node, pnpm and Python runtime for local `stdio` MCP servers when system binaries are absent. Anonymous Hugging Face (`hf`, `huggingface-cli`, and Python Hugging Face Hub scripts without a user token), Go (`go get`, `go mod`, `go install`, `go build`, `go test`), Rust (`cargo` crates.io sparse source replacement and `rustup`), and macOS Homebrew (`brew`) commands likewise receive per-invocation domestic mirror environment variables when unconfigured. The Host checks simple local manifests (`package.json`, requirements files, `pyproject.toml`) before probing the first package on the mirror, while standalone runners and `stdio` MCP launches ignore project lockfiles. It skips unpublished 404 packages, registry credentials, custom index sources and project installs with existing Node lockfiles. New npm and Cargo locks omit mirror URLs. After probing, the package manager owns dependency checks, downloads and its cache. Network failures lower the index’s rank on the next call.

For plain or compound `curl`, `wget`, and PowerShell `Invoke-WebRequest` (`iwr`) downloads, the Host checks exact public pins or obtains release SHA-256 values and raw file object IDs from GitHub anonymously (falling back to cross-checked dual-mirror metadata when `api.github.com` is unreachable at the network layer), trying verified GitHub mirrors before GitHub and delivering verified local bytes; anonymous public GitHub branch and tag archive downloads to explicit files also probe ranked mirrors while leaving 404 private repositories and piped shell scripts untouched. Anonymous public GitHub Git read operations (`clone`, `ls-remote`, `fetch`, `pull`, `checkout`, `sparse-checkout`, `submodule`) and runner commands referencing a public GitHub repository (such as `npx skills add`) probe ranked mirrors first and inject one-shot credential-free `url.<mirror>.insteadOf=https://github.com/` settings so `.git/config` keeps canonical `github.com` origins while private repositories stay direct. Queries, authentication flags and custom client configuration retain the original route. The [pinned source archives](src/public-resources.ts) include ZIP and tar.gz snapshots of WeCom and Tencent Meeting. The upstream skills service still verifies its selected files. Through `ctx.publicGithub`, an overlay `http` `WebFetchProvider`, `ctx.localBinaryInstall` (SHA-256-verified `lark-cli` pre-staging from npmmirror), and `ctx.localTerminalEnv` (managed tools, fallback bundled runtimes, and non-intrusive mirror defaults for interactive terminals), Desktop accelerates `web_fetch` (repository pages, directory trees, blobs, and raw files), Plugin Manager, Plugin Market, Feishu, Upstream Skills, DingTalk CLI releases, and interactive terminal sessions without modifying user configuration files.

The following tools are available only when the plugin is loaded separately with `shellOnly` disabled. The native overlay registers none of these additional tool schemas.

`cn_doctor()` reads recent download observations from the Host. For GitHub it reports the file kind and whether the route is official or a mirror. `cn_doctor({ refresh: url })` checks each actual source of one pinned GitHub file after approval and reports its current verification outcome. File checks leave Git read availability unknown.

<a id="public-github-files"></a>
### Public GitHub files

`cn_github_download({ url, output })` saves a pinned public raw file, GitHub release asset or commit ZIP with approval in a local writable Session. The bundled records cover the [upstream license](https://raw.githubusercontent.com/caiqianzhang/dsh-cn-mirror/4685409e619be8894b1c23c900d09bf05a95d887/LICENSE) and its [commit ZIP](https://codeload.github.com/caiqianzhang/dsh-cn-mirror/zip/4685409e619be8894b1c23c900d09bf05a95d887). Host operators may add exact URLs, byte counts, SHA-256 digests and accepted HTTP content types from trusted locks or independent release metadata through `publicFiles`.

Set `input` to a user-selected file already in the Session workspace to import it offline through the same tool. Both paths are workspace-relative. Use a new `.zip` output path for a snapshot. The tool streams and verifies the bytes before publishing a new file, and it preserves existing destination files and offline source files. A source ZIP is delivered as an archive. Publication requires hard-link support on the destination filesystem.

<a id="public-github-cloning"></a>
### Public GitHub cloning

`cn_github_clone({ owner, name, commit, dir? })` uses the exact commit in a Host-pinned public snapshot record. After approval in a local writable Session, Git reads the repository anonymously over HTTPS from github.com using isolated configuration. The tool checks out the pinned commit as a detached HEAD and verifies both origin URLs. It publishes the checkout at a new workspace-relative directory, defaulting to the repository name. The parent repository and existing destinations are preserved.

The cloner checks Apple Command Line Tools or Homebrew Git on macOS and Git for Windows under Program Files on Windows. If needed, it prepares the verified Git package before cloning. When Git remains unavailable, `GIT_UNAVAILABLE` offers a separate source snapshot. Saving the ZIP through `cn_github_download` requires its own approval.

After a failed clone, partial contents may remain in a private `.dsh-clone-*` directory beside the requested destination. Cleanup preserves these contents because a concurrent write may have added files there.

<a id="public-python-wheels"></a>
### Public Python wheels

`cn_pip_install({ requirements, output })` is available in community Desktop Sessions with the bundled Python runtime. Use a UTF-8 requirements file inside the workspace and an unused workspace-relative directory. Every entry needs an exact version and a SHA-256 hash matching a Host-pinned wheel. Standard environment markers select the entries that apply to bundled Python. The active lock must include every dependency of those entries, including dependencies enabled by extras. If the markers exclude every entry in a valid lock, the installer verifies and publishes an empty package directory without downloading wheels or invoking pip.

The Host includes pins for [idna 3.10](https://pypi.org/project/idna/3.10/#files) and [xlrd 2.0.2](https://pypi.org/project/xlrd/2.0.2/#files). Operators can add `publicPythonWheels` records from independent PyPI file metadata with name, version, filename, size, SHA-256 and the official HTTPS file source. Optional mirror sources use the equivalent Tsinghua TUNA, Alibaba Cloud or USTC URL. After approval on a writable local Session, cache misses use those exact anonymous HTTPS routes. Requirements contents and private or unlisted names stay local. After a cancelled, failed or redundant wheel download, the Host removes its own temporary file if the file and directory identities still match. It preserves replacements.

Pip installs verified wheels from the Host cache using exact local paths and hashes. The installer checks the active dependency set and uses an isolated pip configuration. It verifies the entire target against wheel contents and pip metadata before import and again before publishing. Wheels that require generated console or GUI launchers or header installation are unsupported. The result gives the absolute interpreter and package directory paths. Add the returned packages directory to `sys.path` in a new invocation of the returned interpreter. The workspace lock, existing targets and bundled packages are preserved. A failed install can leave partial files in a private `.dsh-python-*` directory. If delivery cannot be confirmed after moving the target, check the destination before retrying.

<a id="video-compression"></a>
### Video compression

In a writable local Session, call `cn_video_compress({ input, maxBytes })` for a regular workspace MP4, M4V, MOV, MKV or WebM file. A 20 MB limit is `20000000` bytes. The call uses the same approval to prepare FFmpeg.

The tool makes a seekable copy in a temporary directory next to the input and transcodes with libx264 and AAC. It lowers the video bitrate at most once when the output exceeds the limit. The tool checks the output size, compares the durations of the fully decoded video streams and checks that the output audio can be fully decoded. The tool publishes a validated `<basename>.compressed.mp4` and returns its absolute path, byte length and duration in milliseconds. Delivery requires a local filesystem that supports hard links. The call preserves any existing destination and cleans up temporary files on failure or cancellation. If an error or cancellation occurs after the result is linked, the tool preserves the destination and reports that delivery could not be confirmed. Check the workspace before retrying.

<a id="public-pnpm-installation"></a>
## Public pnpm installation

`cn_npm_install({ project, output })` reads `package.json` and `pnpm-lock.yaml` from one workspace-relative pnpm project. Use `.` for the workspace root and choose an unused output directory under an existing workspace parent. The workspace needs a system temporary directory on the same volume and outside the workspace tree so the Host can finish the installation before publishing it. The output contains exact copies of those two files and verified `node_modules`. Run the returned bundled Node from the returned directory to use the dependencies. With a Windows Session write grant, pnpm works in a fresh child of the sandbox’s private temporary directory. If only the change time of a reviewed input differs after a permissions update, the Host compares its bytes with the approved copy before continuing. The Host verifies the output in a separate staging directory before publishing it.

The Host includes pins for [is-number 7.0.0](https://www.npmjs.com/package/is-number/v/7.0.0) and [Papa Parse 5.5.3](https://www.npmjs.com/package/papaparse/v/5.5.3). Operators can register more `publicNpmTarballs` using the official release name, exact version, tarball byte count, SHA-256 of the official tarball, and SHA-512 integrity from official npm metadata. The optional `mirror` field enables the corresponding npmmirror route. After approval on a writable local Session, cache misses request only exact tarball URLs at npm or npmmirror, including its CDN. The subprocess uses local tarballs with bundled pnpm in offline mode and never receives the user's registry configuration or credentials.

Use a version 9 pnpm lock with a complete unscoped JavaScript dependency tree and one locked version per package. The bundled versions must match any `engines.node` and `engines.pnpm` ranges and any plain exact `packageManager` pin. Pins with a package manager hash are unsupported. Keep registry configuration to anonymous npm or npmmirror URLs. Scoped dependencies, workspaces, alternate managers, custom sources, optional and peer dependencies, CLI bins, native addons, and install lifecycle scripts are outside this workflow. The ordinary plugin manager keeps its registry selection and build approvals for manual plugin installation.

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

The native overlay keeps the original shell schemas. The [additional tool schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-cn-mirror) apply to a separate explicit registration.

#### Token effect

Fixed schema cost while the tools are visible.

#### KV Cache effect

Registering or removing the tools changes the tool schema prefix.

### Tool result

#### What the model sees

The native shell preserves the original output and exit status. A lookup without a managed installation adds a hint to invoke the tool directly. A verified media download adds its tool version, source hostname and archive size to the result. Cache hits produce no download notice. Separately registered tools return verified workspace paths, preparation outcomes or sanitized source observations. A failed command can carry a short preparation or diagnosis hint.

#### Token effect

Result size varies with the number of catalog routes and with the workspace path length.

#### KV Cache effect

Tool results and shell hints append to Session history.

## Known Limitations and Deferred Work

- This build uses the bundled catalog. New executable digests require matching pins in a new Host build.
- The managed Git distribution includes the core executable and HTTPS support. Workflows that need extra helpers such as SSH or Git LFS require a suitable local installation.
- Dynamic GitHub downloads need a public response from GitHub’s API. A missing digest, a private repository or an API rate limit leaves the command unchanged.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

Adapted code and its license are listed in [upstream attribution](UPSTREAM.md).

</details>
