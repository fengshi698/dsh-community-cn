/** Render original geometric placeholder artwork for local, unsigned community builds. */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { packIco, TRAY_ICON_SIZES } from './render-tray-icon.ts'

const root = join(import.meta.dirname, '../resources/community/local-preview')
const tile = `<rect width="100" height="100" rx="23" fill="#126060"/>
  <path d="M25 31 L44 50 L25 69" fill="none" stroke="white" stroke-width="10" stroke-linejoin="round" stroke-linecap="round"/>
  <rect x="51" y="64" width="29" height="10" rx="5" fill="#ffce69"/>`

function png(width: number, height: number, content: string, scale = 1) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}">${content}</svg>`
  return sharp(Buffer.from(svg)).png().toBuffer()
}

if (import.meta.main) {
  await mkdir(root, { recursive: true })
  const save = (file: string, bytes: Buffer) => writeFile(join(root, file), bytes)
  await save('icon-windows.png', await png(100, 100, tile, 10.24))
  await save('icon-macos.png', await png(128, 128, `<g transform="translate(14 14)">${tile}</g>`, 8))
  const icons = await Promise.all(TRAY_ICON_SIZES.map(async size => ({ size, png: await png(100, 100, tile, size / 100) })))
  await save('tray-windows.ico', packIco(icons))
  for (const dark of [false, true]) {
    const accent = dark ? '#569894' : '#b2d4d1'
    const banner = `<g fill="${accent}"><circle cx="199" cy="98" r="5"/><circle cx="401" cy="98" r="5"/>
      <path d="M119 97H178V99H119Z M422 97H481V99H422Z"/></g><g transform="translate(230 28) scale(1.4)">${tile}</g>`
    for (const size of [1, 2]) await save(`brand${dark ? '-dark' : ''}${size === 2 ? '-2x' : ''}.png`, await png(600, 196, banner, size))
  }
  await save('uninstaller-sidebar.png', await png(164, 314, `<rect width="164" height="314" fill="#e4f3f0"/>
    <g transform="translate(32 107)">${tile}</g>`))
}
