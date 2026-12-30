# Community distribution channels

English | [中文](channels.zh.md)

## Summary

Desktop distribution is blocked pending a public release URL and download evidence. The first local Apple Silicon preview DMG, `0.4.0-rc.1.20261227.1`, is 288,526,819 bytes (275.16 MiB). Use the final byte count for each new build, including Windows x64 when its installer is available.

## Candidate hosts

Published limits checked on December 27, 2026. Confirm open-source eligibility, redistribution license obligations, anonymous downloads, and current file and traffic limits before selecting a host.

| Host | Published terms | Result for the preview DMG |
| --- | --- | --- |
| Gitee | Release attachments cap at 100 MB for ordinary projects and 200 MB for GVP projects. [Release documentation](https://help.gitee.com/repository/release/create) | Exceeds either cap, including if interpreted as MiB. |
| CNB | The free 100 GiB object storage allowance is shared across artifacts, LFS, images, and attachments. The permissions guide describes anonymous public repository access. [Pricing](https://docs.cnb.cool/zh/pricing.html), [permissions](https://docs.cnb.cool/zh/guide/role-permissions.html) | Release file size, anonymous file downloads, traffic allowance, and overage terms still need confirmation. |
| GitCode | Releases support attachments. [Release documentation](https://docs.gitcode.com/docs/help/home/org_project/project_manage/release_management/release_operations/) | Release file size, anonymous downloads, and traffic allowance still need confirmation. |
| GitHub | Individual release assets must be below 2 GiB. GitHub publishes no total size or bandwidth limit for binary releases. [Release documentation](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) | Fits the individual file cap. Treat as a separate fallback and measure mainland China reachability independently. |

## Check an artifact

Each entry in the [distribution list](../../scripts/community/channels.json) gives the fixed HTTPS `url`, the exact approved `hosts` including the starting host, the expected file size in `bytes`, and the independently computed `sha256`. Use an initial URL without credentials, a query, or a fragment. Add entries after reviewing the host's terms and obtaining authorization to publish the exact release artifact.

```sh
node scripts/community/check-channel.ts --mode range
pnpm exec tsx scripts/community/check-channel.ts --mode full
```

The [manual workflow](../../.github/workflows/community-mirrors.yml) reads GitHub Actions history and permits one sampling run per UTC calendar day. The first recorded dispatch uses that day's opportunity, even if it fails or is canceled. Reruns skip sampling, including on later days. Missing, incomplete, or invalid history blocks sampling. The history step uses a read-only Actions token. The range step runs without download credentials and checks that the authorized UTC day is still active. Keep scheduling disabled until the free traffic allowance is confirmed. [GitHub Actions workflow runs API](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow)

For each file, range mode requests up to 4 KiB with a 20-second deadline and requires a matching partial response. It reports `sampled` on success.

Full mode allows ten minutes per file, streams the complete download, and reports `verified` after matching the byte count and SHA-256. Both modes limit redirects to three approved HTTPS hops and exit nonzero for an empty list or any failed file. Logs report the last requested hostname, byte count, and verification state, plus the matched digest for verified files.

For distribution evidence, run full mode from two ordinary mainland China networks and record the date, networks, final host, byte count, and matched SHA-256 for each artifact. A local diagnostic list such as one containing public FFmpeg wheels can be selected with `--channels`. Its results carry the `diagnostic` source and apply to the sampled file and test network.
