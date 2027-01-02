/** Render community whale-and-paper-plane artwork for local, unsigned community builds. */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { packIco, TRAY_ICON_SIZES } from './render-tray-icon.ts'

const root = join(import.meta.dirname, '../resources/community/local-preview')

const TILE_PATH = `M 390 100 H 634
  C 741 100 803 104 854 145 C 908 189 924 249 924 390
  V 634 C 924 775 908 835 854 879 C 803 920 741 924 634 924
  H 390 C 283 924 221 920 170 879 C 116 835 100 775 100 634
  V 390 C 100 249 116 189 170 145 C 221 104 283 100 390 100 Z`

const WHALE_MARK = `M 270 551
  C 302 449 408 492 473 429 Q 481 421 485 434
  C 511 522 448 592 369 620 C 323 637 304 656 304 681
  C 304 709 326 720 359 720 C 478 720 595 594 706 473
  C 827 341 934 269 1054 269 C 1152 269 1196 306 1196 391
  C 1196 673 971 999 638 999 C 419 999 282 868 232 702
  C 217 653 204 643 151 621 C 72 588 40 507 67 436
  Q 70 427 79 434 C 141 484 243 461 270 551 Z
  M 359 864
  C 493 912 614 866 645 764 Q 648 753 658 745
  L 816 610 L 638 710 Q 631 714 621 711
  L 546 686 Q 528 679 546 671 Q 714 607 880 553
  Q 895 549 889 562 L 778 802 Q 771 817 757 807
  L 720 779 Q 714 774 708 782 C 675 823 640 873 584 901
  C 711 907 850 831 957 670 C 1025 568 1089 491 1164 486
  C 1119 724 916 965 638 965 C 533 965 436 930 359 864 Z
  M 1004 444 a 31 31 0 1 1 -62 0 a 31 31 0 1 1 62 0 Z`

const DEFS = `<defs>
  <linearGradient id="porcelain" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#ffffff"/>
    <stop offset="0.64" stop-color="#fcfdff"/>
    <stop offset="1" stop-color="#f0f4ff"/>
  </linearGradient>
  <filter id="shadow" x="-15%" y="-15%" width="130%" height="135%">
    <feGaussianBlur stdDeviation="12"/>
  </filter>
</defs>`

function tileContent({ shadow = false, whaleScale = 0.62 }: { shadow?: boolean; whaleScale?: number } = {}) {
  const offsetX = 506.12 - 626 * whaleScale
  const offsetY = 512.08 - 634 * whaleScale
  return `${shadow ? `<path d="${TILE_PATH}" transform="translate(0 10)" filter="url(#shadow)" fill="#121e46" fill-opacity="0.22"/>` : ''}
    <path d="${TILE_PATH}" fill="url(#porcelain)" stroke="#dfe5f2" stroke-width="2"/>
    <g transform="translate(${offsetX.toFixed(2)} ${offsetY.toFixed(2)}) scale(${String(whaleScale)})">
      <path fill="#4D6BFE" fill-rule="evenodd" d="${WHALE_MARK}"/>
    </g>`
}

function png(width: number, height: number, viewBox: string, content: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}" viewBox="${viewBox}">${DEFS}${content}</svg>`
  return sharp(Buffer.from(svg)).resize(width, height).png().toBuffer()
}

function installerBanner(dark: boolean) {
  const wave = dark ? '#607eff' : '#819bff'
  const crest = dark ? '#79dbff' : '#76caff'
  const glint = dark ? '#a2b7ff' : '#7794ff'
  return `<defs>
    <radialGradient id="halo">
      <stop stop-color="${wave}" stop-opacity="0.32"/>
      <stop offset="1" stop-color="${wave}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="tide" x1="0" y1="0" x2="0" y2="1">
      <stop stop-color="${wave}" stop-opacity="0.24"/>
      <stop offset="1" stop-color="${wave}" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="foam">
      <stop stop-color="${crest}"/><stop offset="0.5" stop-color="${wave}"/><stop offset="1" stop-color="${crest}"/>
    </linearGradient>
  </defs>
  <ellipse cx="300" cy="98" rx="286" ry="98" fill="url(#halo)"/>
  <path d="M0 104 C94 48 166 98 242 126 S414 150 498 98 Q551 65 600 81 V196 H0Z" fill="url(#tide)"/>
  <path d="M0 137 C115 172 180 70 305 97 S482 179 600 116 V196 H0Z" fill="url(#tide)"/>
  <g fill="none" stroke="url(#foam)">
    <path d="M0 113 C94 57 166 107 242 135 S414 159 498 107 Q551 74 600 90" opacity="0.5"/>
    <path d="M0 128 C115 163 180 61 305 88 S482 170 600 107" opacity="0.6"/>
  </g>
  <g fill="${glint}">
    <path d="M190 49Q191 58 200 59Q191 60 190 69Q189 60 180 59Q189 58 190 49Z"/>
    <path d="M422 65Q423 71 429 72Q423 73 422 79Q421 73 415 72Q421 71 422 65Z"/>
    <circle cx="155" cy="115" r="2.5"/><circle cx="391" cy="40" r="2.5"/><circle cx="461" cy="138" r="2"/>
  </g>
  <g transform="translate(223.2 21.2) scale(0.15)">${tileContent({ shadow: true })}</g>`
}

if (import.meta.main) {
  await mkdir(root, { recursive: true })
  const save = (file: string, bytes: Buffer) => writeFile(join(root, file), bytes)
  await save('icon-macos.png', await png(1024, 1024, '0 0 1024 1024', tileContent({ shadow: true })))
  await save('icon-windows.png', await png(1024, 1024, '80 80 864 864', tileContent()))
  const icons = await Promise.all(TRAY_ICON_SIZES.map(async size => ({
    size,
    png: await png(size, size, '92 92 840 840', tileContent({ whaleScale: 0.68 })),
  })))
  await save('tray-windows.ico', packIco(icons))
  for (const dark of [false, true]) {
    const banner = installerBanner(dark)
    for (const size of [1, 2]) {
      await save(`brand${dark ? '-dark' : ''}${size === 2 ? '-2x' : ''}.png`, await png(600 * size, 196 * size, '0 0 600 196', banner))
    }
  }
  await save('uninstaller-sidebar.png', await png(164, 314, '0 0 164 314', `<rect width="164" height="314" fill="#edf2ff"/>
    <g transform="translate(20.6 95.6) scale(0.12)">${tileContent()}</g>`))
}
