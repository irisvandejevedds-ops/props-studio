// A side panel that can be hidden, shown again from a labelled tab, and dragged to any width.
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'

export function Dock(props: {
  title: string
  /** which side of the page it sits on */
  side: 'left' | 'right'
  open: boolean
  onToggle(): void
  width: number
  onWidth(n: number): void
  /** on a small screen the panel floats over the page instead of sharing it */
  overlay?: boolean
  badge?: number
  children: ReactNode
}) {
  const { side, title } = props
  if (!props.open) {
    return (
      <aside className={`dock closed ${side}`} aria-label={title}>
        <button className="dock-rail" aria-expanded={false} title={`Show the ${title} panel`} onClick={props.onToggle}>
          <span className="dock-arrow" aria-hidden="true">{side === 'left' ? '»' : '«'}</span>
          <span className="dock-rail-title">{title}</span>
          {!!props.badge && <i className="count bad">{props.badge}</i>}
        </button>
      </aside>
    )
  }
  const clamp = (n: number) => Math.round(Math.max(200, Math.min(n, window.innerWidth * 0.7)))
  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const el = e.currentTarget
    const x0 = e.clientX
    const w0 = props.width
    el.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent) => props.onWidth(clamp(side === 'left' ? w0 + ev.clientX - x0 : w0 - (ev.clientX - x0)))
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }
  return (
    <aside className={`dock open ${side}${props.overlay ? ' overlay' : ''}`} style={props.overlay ? { width: `min(${props.width}px, 92%)` } : { width: props.width }} aria-label={title}>
      {!props.overlay && (
        <div
          className="dock-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize the ${title} panel`}
          tabIndex={0}
          onPointerDown={down}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
            e.preventDefault()
            const dir = (e.key === 'ArrowRight' ? 1 : -1) * (side === 'left' ? 1 : -1)
            props.onWidth(clamp(props.width + dir * 24))
          }}
        />
      )}
      <div className="dock-head">
        <b>{title}</b>
        <button className="dock-toggle" aria-expanded={true} title={`Hide the ${title} panel`} onClick={props.onToggle}>
          <span aria-hidden="true">{side === 'left' ? '«' : '»'}</span> Hide
        </button>
      </div>
      <div className="dock-body">{props.children}</div>
    </aside>
  )
}
