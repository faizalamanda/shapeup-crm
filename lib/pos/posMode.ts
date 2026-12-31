// ShapeUp POS Mode Resolver (Retail Fashion vs Hospitality F&B)
export type PosMode = 'retail' | 'fnb' | 'custom'

export interface PosModeResolution {
  mode: PosMode
  isRetail: boolean
  isFnb: boolean
  enableProductionTickets: boolean
}

const RETAIL_INDUSTRIES = ['fashion', 'retail', 'services', 'tech', 'manufacturing', 'healthcare']
const FNB_INDUSTRIES = ['fnb', 'resto', 'cafe', 'restaurant', 'bakery', 'coffee']

/**
 * Resolves whether the active business should operate in Retail mode or F&B mode.
 * Retail mode: Pure retail/fashion workflow (zero kitchen buttons, zero kitchen jargon).
 * F&B mode: Active kitchen/bar production stations, table management, cooking modifiers.
 */
export function resolvePosMode(business?: any, localOverrideMode?: PosMode | null): PosModeResolution {
  // 1. Explicit local override if configured
  if (localOverrideMode) {
    const isRetail = localOverrideMode === 'retail'
    const isFnb = localOverrideMode === 'fnb'
    return {
      mode: localOverrideMode,
      isRetail,
      isFnb,
      enableProductionTickets: !isRetail
    }
  }

  // 2. Persistent local storage mode if user explicitly switched it
  if (typeof window !== 'undefined') {
    try {
      const savedLocal = localStorage.getItem('shapeup_pos_mode') as PosMode
      if (savedLocal && (savedLocal === 'retail' || savedLocal === 'fnb' || savedLocal === 'custom')) {
        const isRetail = savedLocal === 'retail'
        const isFnb = savedLocal === 'fnb'
        return {
          mode: savedLocal,
          isRetail,
          isFnb,
          enableProductionTickets: !isRetail
        }
      }
    } catch {}
  }

  // 3. Business pos_mode column from database
  const bizPosMode = (business?.pos_mode as PosMode) || undefined
  if (bizPosMode && (bizPosMode === 'retail' || bizPosMode === 'fnb' || bizPosMode === 'custom')) {
    const isRetail = bizPosMode === 'retail'
    const isFnb = bizPosMode === 'fnb'
    return {
      mode: bizPosMode,
      isRetail,
      isFnb,
      enableProductionTickets: !isRetail
    }
  }

  // 4. Smart Fallback via business.industry
  const industry = (business?.industry || '').toLowerCase().trim()
  if (FNB_INDUSTRIES.some(ind => industry.includes(ind))) {
    return {
      mode: 'fnb',
      isRetail: false,
      isFnb: true,
      enableProductionTickets: true
    }
  }

  // Default is strictly Retail (e.g. fashion retail store)
  return {
    mode: 'retail',
    isRetail: true,
    isFnb: false,
    enableProductionTickets: false
  }
}

export type PosFnbTemplate = 'classic' | 'quickboard'

const FNB_TEMPLATE_KEY_PREFIX = 'shapeup_pos_fnb_template_'

/**
 * Returns the selected F&B cashier workspace template for a specific business.
 * Defaults to 'classic' so existing F&B stores experience zero unexpected layout change.
 */
export function getFnbTemplate(businessId?: string): PosFnbTemplate {
  if (typeof window === 'undefined' || !businessId) return 'classic'
  try {
    const val = localStorage.getItem(`${FNB_TEMPLATE_KEY_PREFIX}${businessId}`)
    if (val === 'quickboard') return 'quickboard'
  } catch {}
  return 'classic'
}

export function setFnbTemplate(businessId: string | undefined, template: PosFnbTemplate): void {
  if (typeof window === 'undefined' || !businessId) return
  try {
    localStorage.setItem(`${FNB_TEMPLATE_KEY_PREFIX}${businessId}`, template)
    window.dispatchEvent(
      new CustomEvent('shapeup:pos-mode-changed', { detail: { fnbTemplate: template, businessId } })
    )
  } catch {}
}

export type PosRetailTemplate = 'classic' | 'quickboard'

const RETAIL_TEMPLATE_KEY_PREFIX = 'shapeup_pos_retail_template_'

/**
 * Returns the selected Retail cashier workspace template for a specific business.
 * Defaults to 'classic' so existing Retail/Fashion stores experience zero unexpected layout change.
 */
export function getRetailTemplate(businessId?: string): PosRetailTemplate {
  if (typeof window === 'undefined' || !businessId) return 'classic'
  try {
    const val = localStorage.getItem(`${RETAIL_TEMPLATE_KEY_PREFIX}${businessId}`)
    if (val === 'quickboard') return 'quickboard'
  } catch {}
  return 'classic'
}

export function setRetailTemplate(businessId: string | undefined, template: PosRetailTemplate): void {
  if (typeof window === 'undefined' || !businessId) return
  try {
    localStorage.setItem(`${RETAIL_TEMPLATE_KEY_PREFIX}${businessId}`, template)
    window.dispatchEvent(
      new CustomEvent('shapeup:pos-mode-changed', { detail: { retailTemplate: template, businessId } })
    )
  } catch {}
}

