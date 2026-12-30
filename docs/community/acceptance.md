# Community Desktop acceptance

English | [中文](acceptance.zh.md)

## Summary

Use the [qualifier](../../scripts/community/qualify.ts) for one reviewed release. Only `stable` exits 0. Every other result exits 1 and blocks a stable release. It checks the submitted records for consistency. Reviewers verify the observations and obtain separate authorization for account access, charges, signing and publication.

## Local package conversation

Use a disposable graphical session with a prepared Node 24 checkout, installed dependencies and `pnpm run build:artifacts` complete. Disconnect external networking and retain loopback. Use the original filename and SHA-256 from the independent [release inspection](release.md). The [community test](../../apps/desktop/tests/packaged-chat/community.mjs) accepts a local Apple Silicon DMG or Windows x64 NSIS EXE. It checks a private copy, mounts read-only or extracts with 7-Zip, then launches the payload without installing it.

On macOS the test redirects the home directory. On Windows use a clean VM account named `dsh-smoke` or Windows Sandbox account `WDAGUtilityAccount` and set `DSH_DISPOSABLE_WINDOWS_ACCOUNT=1` in the test process. Windows needs full 7-Zip under Program Files, local default roaming storage and no existing DSHCommunity folder. Discard the VM afterwards. The test leaves that account's roaming profile in place. Desktop can register a protocol handler and create a workspace.

```sh
node apps/desktop/tests/packaged-chat/community.mjs --artifact "<absolute installer path>" --sha256 "<64 hex digits>"
```

The test checks Electron, session, log and Harness paths before selecting API Key on an empty welcome screen. It uses a generated test value and a loopback model. Exit 0 requires the [matching user message and visible completed reply](../../apps/desktop/tests/packaged-chat/README.md) and successful cleanup. Record `packaged-chat` as `fixture` only. Test real installation, authentication and downloads separately.

## Evidence records

Copy the [empty JSON array](../../scripts/community/evidence.template.json) to `.dsh-report/evidence.json`. Keep records and reports local. Exclude credentials, cookies, user names, personal paths, documents and model content. Store redacted login, inference and network measurements in separate logs. Review [synthetic examples](../../scripts/community/qualify.spec.ts) before entering results.

```json
[{"platform":"macos-14-arm64@14.7.1","build":"1.0.0","artifactHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","check":"account-login","kind":"live","status":"BLOCKED"}]
```

Use exactly these six fields. Enter one row per check and OS. Use `PASS` for observed success, `FAIL` for a failed check and `BLOCKED` for missing evidence. Use the exact SemVer build across all rows and the same lowercase SHA-256 for both OS versions of each target. Windows and Mac need distinct hashes. Unknown checks, duplicates and mixed releases block qualification.

Use `windows-10-22h2-x64@19045.1000`, `windows-11-x64@26100.1000`, `macos-14-arm64@14.7.1` and `macos-current-arm64@26.1`, replacing the example versions after `@` with the actual Windows build and revision or macOS product version. Confirm the current stable macOS version and native CPU on each test machine. Test clean installation on machines separate from the builder and the automated test environment.

| Kind | Required checks per OS |
| --- | --- |
| native | `clean-machine` and `offline-start` require paths with Chinese characters and spaces, no system Node, Python, Git or FFmpeg and startup with software sources offline. |
| fixture | `packaged-chat` requires the local package conversation above. |
| live | `account-login` records personal authorization. `model-account` and `model-key` each require a short call to the official service with the selected credential. |
| native | `relaunch`, `sign-out` and `no-billing-switch` check session restart, logout and explicit consent before changing credentials. |
| live | Block foreign dependency sources while retaining official inference. `xlsx-42` sums a workbook to 42. `video-20mb` decodes the entire output of at most 20,000,000 bytes from an input larger than that limit. |
| native | `repeat-offline` repeats the tasks without downloading tools. `originals` compares input hashes before and after. |
| fixture, native or live | Check `auth-failure`, `revoked`, `insufficient-funds`, first-source `timeout`, `rate-limit`, `disk-full`, `cancel-restart`, `bad-manifest`, `source-html`, `wrong-hash`, `wrong-architecture`, `concurrent`, `interruption` and `persistent-shell`. Label injected faults fixture. Preserve working tools and avoid replaying side effects. |
| native | `offline-import`, `permission-denied` and `resume-session` require recovery without automatic retries after denial and continuation in the original session. |
| live | Verify a public file digest with `public-file`, run `git-clone` or a consented `git-snapshot` labeled as lacking history, and run isolated `python-import` and `node-import` in the same workspace. |
| native | `unavailable-tools` excludes unsupported tools from model selection. `coexistence`, `profile-isolation`, `upgrade`, `rollback` and `uninstall` preserve user files, settings, PATH, workspaces, sibling channels and the official installation. Reject official updates. |
| live | `domestic-file-1` and `domestic-file-2` require [anonymous full installer downloads](channels.md) with matching hashes on two ordinary mainland China networks. |
| native | `browser-install` checks installation, first launch and system prompts with browser security marks intact. `release-verified` requires verified publisher and payload, approved update metadata and platform signing including Mac notarization. Record the inspected identity separately as `channel-preview` or `channel-stable`. |

## Decision

```sh
pnpm exec tsx scripts/community/qualify.ts --input .dsh-report/evidence.json
```

Read the combined result and each OS's missing conditions. Core failures, incomplete coverage or no working model path block qualification. With core checks and a real model path, missing distribution or signing limits the build to `local`. A verified preview qualifies as `key-preview` only with full distribution, `model-key` success, both account rows explicitly blocked by unavailable authorization and native `key-required` confirming clear self-funded API Key disclosure. `stable` needs stable identity, a final version, full distribution and both real paths on all four systems. Document uncovered capabilities and restrictions for each release.
