import { drawnShape } from './types'
// The text size on the blocks: the largest that lets nearly every block of this process show its whole name.
import { NODE_H, NODE_W, wrapLines as lines } from './layout'
import { entryFor } from './legend'
import type { ProcessFile } from './types'

export const TEXT_MIN = 8
export const TEXT_MAX = 18

/** The lines that fit on a block, with and without the line naming who does it. */
export function linesAt(size: number, detail: boolean, diamond = false): number {
  return Math.max(1, Math.floor((NODE_H - (diamond ? 16 : 8) - (detail ? 13 : 0)) / (size * 1.2)))
}

export function fitText(file: ProcessFile, detail: boolean, share = 0.92): number {
  // blocks that grow to fit their name never hold the text size down
  const blocks = file.nodes.filter((n) => n.label && n.metadata?.kind !== 'group' && !(file.legend?.[entryFor(file, n)]?.grow))
  if (!blocks.length) return 13
  for (let size = 14; size > 9; size -= 0.5) {
    const fit = blocks.filter((n) => {
      const diamond = drawnShape(n) === 'decision'
      return lines(n.label, size, NODE_W - (diamond ? 56 : 16)) <= linesAt(size, detail && !!n.raci, diamond)
    })
    if (fit.length >= blocks.length * share) return size
  }
  return 9
}
