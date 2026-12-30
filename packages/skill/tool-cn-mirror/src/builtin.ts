/** Bundled tool inventory for the community Desktop targets. */

import type { KeyObject } from 'node:crypto'
import { gitArchives, probeArchives } from './optional-assets.ts'
import type { Catalog, Target } from './types.ts'

/** Pinned archives by platform. The first entry on each platform is the FFmpeg wheel from PyPI. */
export const builtinCatalogs: Readonly<Record<Target, Catalog>> = {
  'darwin-arm64': {
    revision: 2,
    assets: [{
      id: 'ffmpeg',
      target: 'darwin-arm64',
      version: '9.0',
      bytes: 22625837,
      sha256: '113f7c0b6ea4bbc67005ddb0d8b63ed27a35b01c13c79ea9c459442f627aa4f3',
      sources: [
        {
          url: 'https://pypi.tuna.tsinghua.edu.cn/packages/dc/4d/6dd3d55215c69761ffcdd5042ac761cc8b70f2777f363e0e7850336523d0/imageio_ffmpeg-0.8.2-py3-none-macosx_12_0_arm64.whl',
          redirects: [],
        },
        {
          url: 'https://mirrors.aliyun.com/pypi/packages/dc/4d/6dd3d55215c69761ffcdd5042ac761cc8b70f2777f363e0e7850336523d0/imageio_ffmpeg-0.8.2-py3-none-macosx_12_0_arm64.whl',
          redirects: [],
        },
        {
          url: 'https://mirrors.ustc.edu.cn/pypi/packages/dc/4d/6dd3d55215c69761ffcdd5042ac761cc8b70f2777f363e0e7850336523d0/imageio_ffmpeg-0.8.2-py3-none-macosx_12_0_arm64.whl',
          redirects: [],
        },
        {
          url: 'https://files.pythonhosted.org/packages/dc/4d/6dd3d55215c69761ffcdd5042ac761cc8b70f2777f363e0e7850336523d0/imageio_ffmpeg-0.8.2-py3-none-macosx_12_0_arm64.whl',
          redirects: [],
        },
      ],
      entry: 'imageio_ffmpeg/binaries/ffmpeg-macos-aarch64-v9.0',
      requires: [],
      license: 'GPL-2.0-or-later',
      check: 'ffmpeg',
    }, probeArchives['darwin-arm64'], gitArchives['darwin-arm64']],
  },
  'win32-x64': {
    revision: 2,
    assets: [{
      id: 'ffmpeg',
      target: 'win32-x64',
      version: '9.0.2',
      bytes: 38893844,
      sha256: 'c5d528e1daa9c17c71d7a600c31e1a0983ca739a20dd014159b2b7431b0b1ea7',
      sources: [
        {
          url: 'https://pypi.tuna.tsinghua.edu.cn/packages/d9/07/73b19acba7237928a8199c5526d9370b842bf51db457c4cbe835d7d2b9cd/imageio_ffmpeg-0.8.2-py3-none-win_amd64.whl',
          redirects: [],
        },
        {
          url: 'https://mirrors.aliyun.com/pypi/packages/d9/07/73b19acba7237928a8199c5526d9370b842bf51db457c4cbe835d7d2b9cd/imageio_ffmpeg-0.8.2-py3-none-win_amd64.whl',
          redirects: [],
        },
        {
          url: 'https://mirrors.ustc.edu.cn/pypi/packages/d9/07/73b19acba7237928a8199c5526d9370b842bf51db457c4cbe835d7d2b9cd/imageio_ffmpeg-0.8.2-py3-none-win_amd64.whl',
          redirects: [],
        },
        {
          url: 'https://files.pythonhosted.org/packages/d9/07/73b19acba7237928a8199c5526d9370b842bf51db457c4cbe835d7d2b9cd/imageio_ffmpeg-0.8.2-py3-none-win_amd64.whl',
          redirects: [],
        },
      ],
      entry: 'imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe',
      requires: [],
      license: 'GPL-3.0-or-later',
      check: 'ffmpeg',
    }, probeArchives['win32-x64'], gitArchives['win32-x64']],
  },
}

/** Ed25519 catalog public keys indexed by key id. Local builds have none. */
export const catalogPublicKeys: ReadonlyMap<string, KeyObject> = new Map()

/** Approved anonymous tool feeds. Empty for builds without a distribution channel. */
export const catalogFeeds: Readonly<Partial<Record<Target, string>>> = {}

/** Real Apple Command Line Tools executable, separate from the macOS installation launcher. */
export const macCommandLineGit = '/Library/Developer/CommandLineTools/usr/bin/git'
