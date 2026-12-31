# Community Desktop release checks

English | [中文](release.zh.md)

## Summary

Public release is **BLOCKED**. The [publisher and feed map](../../apps/desktop/src/community-update.ts) and [distribution approvals](../../apps/desktop/scripts/community-release.ts) are empty. The [download channels](channels.md) still need public transfer evidence. A local preview cannot establish distribution readiness.

## Build selection

`pnpm run package:community:mac` and `pnpm run package:community:win` select unsigned preview builds on Apple Silicon and Windows x64. The signed variants append `:signed` to the command name and require exactly one `--channel preview` or `--channel stable`. Public API Key previews also use `preview`. The [application identity](../../apps/desktop/src/community.ts) selects product name, URL scheme, profile and updater cache. A prerelease version cannot enter stable.

Unsigned builds use [local preview artwork](../../apps/desktop/resources/community/local-preview/) and the preview product name as author. The [renderer](../../apps/desktop/scripts/render-community-preview.ts) generates the application, tray and installer images from the community whale mark. Signed previews require their own approved assets.

Before a signed Mac build, independently provision an arm64 `DSH Computer Use.app` signed with the community Developer ID, notarized and stapled. [Stage the verified helper](../../scripts/cua-helper/stage.ts) for the matching source and architecture before packing the provider. Desktop preserves the helper signature. Inspection checks the selected generation's receipt and digest, both executable architectures, the signing identity and the ticket. The local unsigned preview does not require this helper.

On an authorized signing machine, select an absolute, private `DSH_COMMUNITY_SIGNING_FILE` containing only the matching platform settings described in [Desktop packaging](../../apps/desktop/packaging/README.md). Follow the [Windows signing safeguards](../../apps/desktop/windows-signing/README.md). Never include upstream deployment credentials. Supply the reviewed `--build-version` and run with `--check` first. This checks local configuration and toolchain only. Without `--check`, a clean checkout, explicit version and separate signing authorization are required. The builder never publishes. The signed Mac build requires notarization and the Windows installer runs per user.

## Approval and evidence

Review the exact product name, publisher, independent Ed25519 update key and HTTPS feed per application ID and native target. Record SHA-256 values per version for both [Harness](../../LICENSE) and [mirror](../../packages/skill/tool-cn-mirror/LICENSE.cn-mirror) MIT texts, [third-party inventory](../../THIRD_PARTY_NOTICES.md), approved artwork and `BINARY-NOTICES.md`. The latter two belong under `apps/desktop/resources/community/<channel>/<target>/`. Check every shipped executable, library, helper and installer component against redistribution terms, required notices, corresponding source and any source offers. Include references to those materials in the binary notice. Review shared UI artwork too. The [optional FFmpeg download](../../packages/skill/tool-cn-mirror/README.md) has separate terms. Hash checks bind reviewed files, while license and artwork approval remain manual.

Run `pnpm exec tsx scripts/community/release-check.ts <file>` on the native host. Use the original filename. Allow temporary space for a private copy plus extraction. The inspector hashes and checks the same copy for identity, publisher, version, runtime lock, native helpers, notices and updater settings. It reports the byte count and SHA-256 and requires the original file identity and digest to match before accepting the result. Only `verified` exits successfully for that identity. `test` means a local preview lacking release authorization. `blocked` means inspection failed. A verified preview remains a preview.

- macOS checks the read-only DMG and extracted ZIP independently. The DMG carries its own ticket and the ZIP contains a stapled app. Checks include the Developer ID, bundle ID, arm64 executable, deep signature verification, Gatekeeper and ticket validation.
- Windows requires full 7-Zip in `%ProgramFiles%\7-Zip`. Inspection extracts the NSIS x64 payload without executing it and checks product versions, Authenticode, timestamps and the pinned certificate on both installer and application. The installer's `ProductVersion` and application's `FileVersion` contain the full version. The application's `ProductVersion` contains four numbers ending in zero. Inspection also requires both x64 Computer Use and capture executables. Separately run `pnpm --dir apps/desktop run test:installer` and verify the installed executable with `Get-AuthenticodeSignature` on a clean Windows host. Confirm sibling installations, profiles and documents survive upgrades and removal.

The offline [metadata signer](../../scripts/community/sign-release.ts) rechecks a ZIP or EXE and its hashes before issuing an expiring record. It requires the pinned key, matching version, channel and native target, and a direct same-origin HTTPS URL. Installation, clean-machine tests and publication authorization remain separate.
