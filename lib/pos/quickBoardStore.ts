// ShapeUp F&B QuickBoard (BETA) Layout Types, Palette & L1/L2 Cache Store

export type QuickBoardTileType = 'product' | 'category' | 'custom_item'

export type QuickBoardTileColor =
  | 'slate'
  | 'blue'
  | 'emerald'
  | 'amber'
  | 'rose'
  | 'indigo'
  | 'teal'
  | 'orange'

export interface QuickBoardTile {
  slotIndex: number
  type: QuickBoardTileType
  targetId: string // product.id, category.id, or synthetic id for custom_item
  color?: QuickBoardTileColor
  shortLabel?: string
  customPrice?: number // Used when type === 'custom_item'
  colSpan?: 1 | 2 // Optional width span (default 1)
  rowSpan?: 1 | 2 // Optional height span (default 1)
}

export interface QuickBoardPage {
  id: string
  name: string
  columns: number
  rows: number
  tiles: QuickBoardTile[]
}

export interface QuickBoardConfig {
  version: 1
  activePageId?: string
  pages: QuickBoardPage[]
  updatedAt: string
}

export interface QuickBoardColorToken {
  id: QuickBoardTileColor
  label: string
  bg: string
  hoverBg: string
  text: string
  subText: string
  border: string
  swatch: string
}

/**
 * Solid opaque color tokens (zero gradients, zero backdrop blur)
 * compliant with legacy tablet GPU compatibility standards.
 */
export const QUICKBOARD_COLORS: QuickBoardColorToken[] = [
  {
    id: 'slate',
    label: 'Arang',
    bg: 'bg-slate-800',
    hoverBg: 'hover:bg-slate-900',
    text: 'text-white',
    subText: 'text-slate-300',
    border: 'border-slate-900',
    swatch: 'bg-slate-800'
  },
  {
    id: 'blue',
    label: 'Biru',
    bg: 'bg-blue-700',
    hoverBg: 'hover:bg-blue-800',
    text: 'text-white',
    subText: 'text-blue-200',
    border: 'border-blue-800',
    swatch: 'bg-blue-700'
  },
  {
    id: 'emerald',
    label: 'Hijau',
    bg: 'bg-emerald-700',
    hoverBg: 'hover:bg-emerald-800',
    text: 'text-white',
    subText: 'text-emerald-200',
    border: 'border-emerald-800',
    swatch: 'bg-emerald-700'
  },
  {
    id: 'teal',
    label: 'Teal',
    bg: 'bg-teal-700',
    hoverBg: 'hover:bg-teal-800',
    text: 'text-white',
    subText: 'text-teal-200',
    border: 'border-teal-800',
    swatch: 'bg-teal-700'
  },
  {
    id: 'indigo',
    label: 'Indigo',
    bg: 'bg-indigo-700',
    hoverBg: 'hover:bg-indigo-800',
    text: 'text-white',
    subText: 'text-indigo-200',
    border: 'border-indigo-800',
    swatch: 'bg-indigo-700'
  },
  {
    id: 'amber',
    label: 'Kuning',
    bg: 'bg-amber-500',
    hoverBg: 'hover:bg-amber-600',
    text: 'text-slate-950',
    subText: 'text-slate-800',
    border: 'border-amber-600',
    swatch: 'bg-amber-500'
  },
  {
    id: 'orange',
    label: 'Oranye',
    bg: 'bg-orange-600',
    hoverBg: 'hover:bg-orange-700',
    text: 'text-white',
    subText: 'text-orange-100',
    border: 'border-orange-700',
    swatch: 'bg-orange-600'
  },
  {
    id: 'rose',
    label: 'Merah',
    bg: 'bg-rose-700',
    hoverBg: 'hover:bg-rose-800',
    text: 'text-white',
    subText: 'text-rose-200',
    border: 'border-rose-800',
    swatch: 'bg-rose-700'
  }
]

const COLOR_MAP = new Map<QuickBoardTileColor, QuickBoardColorToken>(
  QUICKBOARD_COLORS.map((c) => [c.id, c])
)

export function getQuickBoardColorToken(color?: QuickBoardTileColor | string): QuickBoardColorToken {
  if (color && COLOR_MAP.has(color as QuickBoardTileColor)) {
    return COLOR_MAP.get(color as QuickBoardTileColor)!
  }
  return QUICKBOARD_COLORS[0]
}

export function pickDeterministicQuickBoardColor(seed: string): QuickBoardTileColor {
  let hash = 0
  const s = String(seed || '')
  for (let i = 0; i < s.length; i++) hash = s.charCodeAt(i) + ((hash << 5) - hash)
  const palette: QuickBoardTileColor[] = ['blue', 'emerald', 'teal', 'indigo', 'orange', 'rose', 'slate', 'amber']
  return palette[Math.abs(hash) % palette.length]
}

export const DEFAULT_QUICKBOARD_COLS = 5
export const DEFAULT_QUICKBOARD_ROWS = 4
export const MIN_GRID_COLS = 3
export const MAX_GRID_COLS = 6
export const MIN_GRID_ROWS = 2
export const MAX_GRID_ROWS = 8
export const MAX_QUICKBOARD_PAGES = 12

const CACHE_KEY_PREFIX = 'su_pos_quickboard_v1_'
const l1MemoryCache = new Map<string, QuickBoardConfig>()

export function createDefaultQuickBoardConfig(): QuickBoardConfig {
  const defaultPageId = 'page-utama'
  return {
    version: 1,
    activePageId: defaultPageId,
    pages: [
      {
        id: defaultPageId,
        name: 'Favorit',
        columns: DEFAULT_QUICKBOARD_COLS,
        rows: DEFAULT_QUICKBOARD_ROWS,
        tiles: []
      }
    ],
    updatedAt: new Date().toISOString()
  }
}

export function createQuickBoardPageId(): string {
  return `pg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

export function createCustomTileId(): string {
  return `qb-custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function clampInt(val: any, min: number, max: number, fallback: number): number {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

export function sanitizeQuickBoardConfig(raw: any): QuickBoardConfig {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.pages) || raw.pages.length === 0) {
    return createDefaultQuickBoardConfig()
  }

  const validTypes = new Set<QuickBoardTileType>(['product', 'category', 'custom_item'])
  const validColors = new Set<QuickBoardTileColor>(QUICKBOARD_COLORS.map((c) => c.id))

  const pages: QuickBoardPage[] = raw.pages.slice(0, MAX_QUICKBOARD_PAGES).map((p: any, idx: number) => {
    const columns = clampInt(p?.columns, MIN_GRID_COLS, MAX_GRID_COLS, DEFAULT_QUICKBOARD_COLS)
    const rows = clampInt(p?.rows, MIN_GRID_ROWS, MAX_GRID_ROWS, DEFAULT_QUICKBOARD_ROWS)
    const maxSlots = columns * rows
    const usedSlots = new Set<number>()
    const tiles: QuickBoardTile[] = []

    if (Array.isArray(p?.tiles)) {
      for (const t of p.tiles) {
        if (!t || typeof t !== 'object') continue
        const type = validTypes.has(t.type) ? (t.type as QuickBoardTileType) : null
        const targetId = typeof t.targetId === 'string' ? t.targetId.trim() : ''
        const slotIndex = Number(t.slotIndex)
        if (!type || !targetId || !Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= maxSlots) {
          continue
        }
        if (usedSlots.has(slotIndex)) continue
        usedSlots.add(slotIndex)

        const tile: QuickBoardTile = {
          slotIndex,
          type,
          targetId
        }
        if (t.color && validColors.has(t.color)) {
          tile.color = t.color
        }
        if (typeof t.shortLabel === 'string' && t.shortLabel.trim().length > 0) {
          tile.shortLabel = t.shortLabel.trim().slice(0, 48)
        }
        if (type === 'custom_item') {
          const price = Number(t.customPrice)
          tile.customPrice = Number.isFinite(price) && price >= 0 ? Math.round(price) : 0
        }
        if (Number(t.colSpan) === 2) tile.colSpan = 2
        if (Number(t.rowSpan) === 2) tile.rowSpan = 2
        tiles.push(tile)
      }
    }

    return {
      id: typeof p?.id === 'string' && p.id.trim() ? p.id.trim().slice(0, 64) : `page-${idx + 1}`,
      name: typeof p?.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 32) : `Halaman ${idx + 1}`,
      columns,
      rows,
      tiles: tiles.sort((a, b) => a.slotIndex - b.slotIndex)
    }
  })

  const activePageId =
    typeof raw.activePageId === 'string' && pages.some((p) => p.id === raw.activePageId)
      ? raw.activePageId
      : pages[0].id

  return {
    version: 1,
    activePageId,
    pages,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString()
  }
}

export function readQuickBoardCache(businessId?: string): QuickBoardConfig | null {
  if (!businessId) return null
  if (l1MemoryCache.has(businessId)) {
    return l1MemoryCache.get(businessId)!
  }
  if (typeof window === 'undefined') return null
  try {
    const raw = localStorage.getItem(`${CACHE_KEY_PREFIX}${businessId}`)
    if (!raw) return null
    const parsed = sanitizeQuickBoardConfig(JSON.parse(raw))
    l1MemoryCache.set(businessId, parsed)
    return parsed
  } catch {
    return null
  }
}

export function writeQuickBoardCache(businessId: string, config: QuickBoardConfig): void {
  if (!businessId) return
  const clean = sanitizeQuickBoardConfig(config)
  l1MemoryCache.set(businessId, clean)
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(`${CACHE_KEY_PREFIX}${businessId}`, JSON.stringify(clean))
  } catch {
    // Storage full or unavailable
  }
}

export function invalidateQuickBoardCache(businessId?: string): void {
  if (!businessId) {
    l1MemoryCache.clear()
    return
  }
  l1MemoryCache.delete(businessId)
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(`${CACHE_KEY_PREFIX}${businessId}`)
    } catch {}
  }
}

export async function fetchQuickBoardConfig(businessId: string): Promise<QuickBoardConfig | null> {
  if (!businessId) return null
  try {
    const res = await fetch(`/api/pos/quickboard?business_id=${encodeURIComponent(businessId)}`, {
      headers: { 'x-business-id': businessId }
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    if (!data?.success || !data.config) return null
    const clean = sanitizeQuickBoardConfig(data.config)
    writeQuickBoardCache(businessId, clean)
    return clean
  } catch {
    return null
  }
}

export async function saveQuickBoardConfig(
  businessId: string,
  config: QuickBoardConfig
): Promise<{ ok: boolean; config?: QuickBoardConfig; error?: string }> {
  if (!businessId) return { ok: false, error: 'Unit bisnis aktif tidak ditemukan' }
  const clean = sanitizeQuickBoardConfig({
    ...config,
    updatedAt: new Date().toISOString()
  })
  // Optimistic local save (0ms perceived speed)
  writeQuickBoardCache(businessId, clean)
  try {
    const res = await fetch(`/api/pos/quickboard?business_id=${encodeURIComponent(businessId)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-business-id': businessId
      },
      body: JSON.stringify({ business_id: businessId, config: clean })
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data?.success) {
      return { ok: false, error: data?.error || 'Gagal menyimpan susunan QuickBoard ke server' }
    }
    const serverConfig = data.config ? sanitizeQuickBoardConfig(data.config) : clean
    writeQuickBoardCache(businessId, serverConfig)
    return { ok: true, config: serverConfig }
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Koneksi gagal, perubahan tersimpan lokal sementara' }
  }
}
