import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { themeVars, type Colors, type Corners, type Mode } from './theme'
import type { RuleConfig } from './validate'
import type { LegendItem } from './types'

export type Theme = 'system' | 'light' | 'dark'
export type Accent = 'teal' | 'blue' | 'violet' | 'rose' | 'amber' | 'green'
export const ACCENTS: Accent[] = ['teal', 'blue', 'violet', 'rose', 'amber', 'green']

export interface Settings {
  theme: Theme
  accent: Accent
  /** how round the corners of cards, chips, buttons and shapes are */
  corners: Corners
  /** a built-in colour set (see theme.ts); the accent swatch and the colours below sit on top of it */
  palette: string
  /** colours changed by hand, kept apart for light and dark */
  colors: Record<Mode, Colors>
  density: 'comfortable' | 'compact'
  /** the size of the app's own text, in percent */
  textSize: number
  /** the size of the text on blocks in pixels, or fitted to each process */
  blockText: number | 'auto'
  edgeStyle: 'smoothstep' | 'bezier' | 'straight'
  /** what a step shows beneath its name on the diagram */
  nodeDetail: 'none' | 'responsible' | 'raci'
  snap: boolean
  minimap: boolean
  autosave: boolean
  askCommitMessage: boolean
  matrixOrder: 'flow' | 'file'
  showImportable: boolean
  /** how the file list is arranged: by folder, or by the process groups */
  explorerView: 'folders' | 'groups'
  rules: RuleConfig
  /** the explorer on the left and the matrix panel on the right; undefined means "decide from the screen width" */
  drawer?: boolean
  panel: boolean
  panelWidth: number
  /** the file list's width */
  explorerWidth: number
  /** the comments panel beside the side panel; undefined means "open when the window is wide" */
  comments?: boolean
  commentsWidth: number
  lastPath?: string
  /** the legend new processes start with; undefined means the one that comes with the app */
  defaultLegend?: LegendItem[]
  /** the name put on comments written here */
  author?: string
}

export const DEFAULTS: Settings = {
  theme: 'system',
  accent: 'teal',
  corners: 'sharp',
  palette: 'studio',
  colors: { light: {}, dark: {} },
  density: 'comfortable',
  textSize: 100,
  blockText: 'auto',
  edgeStyle: 'smoothstep',
  nodeDetail: 'responsible',
  snap: false,
  minimap: false,
  autosave: true,
  askCommitMessage: true,
  matrixOrder: 'flow',
  showImportable: true,
  explorerView: 'folders',
  rules: {},
  panel: true,
  panelWidth: 460,
  explorerWidth: 280,
  commentsWidth: 340,
}

const KEY = 'raci.settings.v1'

function read(): Settings {
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? '{}')
    const merged: Settings = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
    const c = merged.colors as unknown
    const ok = (v: unknown): v is Colors => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string')
    merged.colors = c && typeof c === 'object' && ok((c as Record<string, unknown>).light) && ok((c as Record<string, unknown>).dark) ? (c as Settings['colors']) : { light: {}, dark: {} }
    if (!['sharp', 'soft', 'round'].includes(merged.corners)) merged.corners = DEFAULTS.corners
    if (!['folders', 'groups'].includes(merged.explorerView)) merged.explorerView = DEFAULTS.explorerView
    // saved before text size was a number
    if (typeof merged.textSize !== 'number') merged.textSize = (merged.textSize as unknown) === 'large' ? 118 : 100
    return merged
  } catch {
    return DEFAULTS
  }
}

interface Ctx { settings: Settings; set: (patch: Partial<Settings>) => void; reset: () => void }
const SettingsContext = createContext<Ctx>({ settings: DEFAULTS, set: () => {}, reset: () => {} })

/** The colour mode in effect: what was chosen, or what the device prefers. */
export function activeMode(theme: Theme): Mode {
  if (theme !== 'system') return theme
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

let applied: string[] = []
/** Puts the corners and colours on <html> as custom properties, and takes off any that no longer apply. */
export function applyLook(settings: Settings) {
  const style = document.documentElement.style
  const vars = themeVars({ corners: settings.corners, accent: settings.accent, palette: settings.palette, colors: settings.colors }, activeMode(settings.theme))
  for (const name of applied) if (!(name in vars)) style.removeProperty(name)
  for (const [name, value] of Object.entries(vars)) style.setProperty(name, value)
  applied = Object.keys(vars)
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings>(read)
  const set = useCallback((patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch })), [])
  const reset = useCallback(() => setSettings({ ...DEFAULTS }), [])
  useEffect(() => {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(settings))
    } catch {
      /* storage may be blocked; settings then last for this visit only */
    }
    const el = document.documentElement
    if (settings.theme === 'system') delete el.dataset.theme
    else el.dataset.theme = settings.theme
    el.dataset.accent = settings.accent
    el.dataset.density = settings.density
    el.style.fontSize = settings.textSize === 100 ? '' : `${(14 * settings.textSize) / 100}px`
    el.dataset.corners = settings.corners
    applyLook(settings)
    if (settings.theme !== 'system') return
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    const again = () => applyLook(settings)
    media?.addEventListener('change', again)
    return () => media?.removeEventListener('change', again)
  }, [settings])
  const value = useMemo(() => ({ settings, set, reset }), [settings, set, reset])
  return createElement(SettingsContext.Provider, { value }, children)
}

export const useSettings = () => useContext(SettingsContext)
