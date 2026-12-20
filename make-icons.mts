// Draws the app icons (src/pwa/icon-192.png, icon-512.png) with no image library: a teal square
// with three white steps in a staircase, kept inside the middle 60% so it survives a round mask.
// Run `node make-icons.mjs` after changing it; the PNGs are committed.
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'

const BG = [0x0b, 0x6e, 0x75]
const FG = [0xff, 0xff, 0xff]
// rounded bars in a 0..1 square: x, y, width, height
const BARS = [[0.2, 0.26, 0.38, 0.13], [0.31, 0.435, 0.38, 0.13], [0.42, 0.61, 0.38, 0.13]]

function inBar(px: number, py: number) {
  for (const [x, y, w, h] of BARS) {
    const r = h / 2
    const cx = Math.min(Math.max(px, x + r), x + w - r)
    const cy = Math.min(Math.max(py, y + r), y + h - r)
    if ((px - cx) ** 2 + (py - cy) ** 2 <= r * r && px >= x && px <= x + w && py >= y && py <= y + h) return true
  }
  return false
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc = (buf: Buffer) => {
  let c = 0xffffffff
  for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type), data])
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc(body))
  return Buffer.concat([len, body, sum])
}

function png(size: number) {
  const ss = 3 // samples per side, for smooth edges
  const rows: Buffer[] = []
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3)
    for (let x = 0; x < size; x++) {
      let hit = 0
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) if (inBar((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size)) hit++
      const t = hit / (ss * ss)
      for (let i = 0; i < 3; i++) row[1 + x * 3 + i] = Math.round(BG[i]! + (FG[i]! - BG[i]!) * t)
    }
    rows.push(row)
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(size, 0)
  head.writeUInt32BE(size, 4)
  head[8] = 8 // bit depth
  head[9] = 2 // RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}

mkdirSync('src/pwa', { recursive: true })
for (const size of [192, 512]) writeFileSync(`src/pwa/icon-${size}.png`, png(size))
console.log('wrote src/pwa/icon-192.png and icon-512.png')
