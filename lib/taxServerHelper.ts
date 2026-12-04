import { getOrCreateDefaultAccounts } from '@/lib/accountHelper'
import { BusinessTaxRate, getCountryTaxPresets, TaxType } from '@/lib/taxEngine'
import { isUuid } from '@/lib/utils'

const TAX_CACHE_TTL_MS = 60_000

const g = globalThis as unknown as {
  __suBusinessTaxesCache?: Map<string, { data: BusinessTaxRate[]; expiresAt: number }>
  __suBusinessTaxesInFlight?: Map<string, Promise<BusinessTaxRate[]>>
}

const businessTaxesCache = (g.__suBusinessTaxesCache ??= new Map())
const inFlightTaxFetches = (g.__suBusinessTaxesInFlight ??= new Map())

export function invalidateBusinessTaxesCache(businessId?: string): void {
  if (!businessId) {
    businessTaxesCache.clear()
    return
  }
  businessTaxesCache.delete(businessId)
}

/**
 * Validates that a requested account_id belongs to the given business in `public.accounts`.
 * Falls back to default COA ('201200' for sales_tax, '105100' for withholding_tax) if missing/invalid.
 */
export async function resolveValidatedTaxAccountId(
  businessId: string,
  requestedAccountId: any,
  taxType: TaxType,
  supabaseAdmin: any
): Promise<string | null> {
  if (isUuid(requestedAccountId)) {
    const { data: acc } = await supabaseAdmin
      .from('accounts')
      .select('id')
      .eq('id', requestedAccountId)
      .eq('business_id', businessId)
      .maybeSingle()

    if (acc?.id) {
      return acc.id
    }
  }

  const accountMap = await getOrCreateDefaultAccounts(businessId, supabaseAdmin).catch(
    () => ({} as Record<string, string>)
  )
  const defaultCode = taxType === 'withholding_tax' ? '105100' : '201200'
  return accountMap[defaultCode] || null
}

/**
 * Fetches all configured taxes for a business with 60s L0 cache & single-flight deduplication.
 * Auto-seeds country presets (default Indonesia: PPN 11%, PB1 10%, PPh 23 2%)
 * when the business has zero tax rows yet.
 */
export async function getOrSeedBusinessTaxes(
  businessId: string,
  supabaseAdmin: any
): Promise<BusinessTaxRate[]> {
  if (!businessId) return []

  const now = Date.now()
  const cached = businessTaxesCache.get(businessId)
  if (cached && cached.expiresAt > now) {
    return cached.data
  }

  const existingInFlight = inFlightTaxFetches.get(businessId)
  if (existingInFlight) {
    return await existingInFlight
  }

  const fetchPromise = (async (): Promise<BusinessTaxRate[]> => {
    try {
      const { data: existing, error } = await supabaseAdmin
        .from('business_taxes')
        .select('*')
        .eq('business_id', businessId)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true })

      if (error) {
        return []
      }

      if (Array.isArray(existing) && existing.length > 0) {
        const normalized = existing.map((t: any) => ({
          ...t,
          rate: Number(t.rate) || 0
        }))
        businessTaxesCache.set(businessId, {
          data: normalized,
          expiresAt: Date.now() + TAX_CACHE_TTL_MS
        })
        return normalized
      }

      const [{ data: biz }, accountMap] = await Promise.all([
        supabaseAdmin
          .from('businesses')
          .select('country_code')
          .eq('id', businessId)
          .maybeSingle(),
        getOrCreateDefaultAccounts(businessId, supabaseAdmin).catch(
          () => ({} as Record<string, string>)
        )
      ])

      const countryCode = String(biz?.country_code || 'ID').toUpperCase()
      const presets = getCountryTaxPresets(countryCode)
      if (presets.length === 0) return []

      const rowsToInsert = presets.map(p => ({
        business_id: businessId,
        name: p.name,
        short_code: p.short_code,
        rate: p.rate,
        tax_type: p.tax_type,
        is_inclusive_default: p.is_inclusive_default,
        is_default: p.is_default,
        is_active: p.is_active,
        account_id: accountMap[p.default_account_code] || null,
        country_code: countryCode,
        sort_order: p.sort_order
      }))

      const { data: inserted, error: insErr } = await supabaseAdmin
        .from('business_taxes')
        .insert(rowsToInsert)
        .select('*')

      if (insErr || !Array.isArray(inserted)) {
        // Re-fetch in case a concurrent process seeded just before this insert
        const { data: retryRows } = await supabaseAdmin
          .from('business_taxes')
          .select('*')
          .eq('business_id', businessId)
          .order('sort_order', { ascending: true })
          .order('created_at', { ascending: true })

        if (Array.isArray(retryRows) && retryRows.length > 0) {
          const normalized = retryRows.map((t: any) => ({ ...t, rate: Number(t.rate) || 0 }))
          businessTaxesCache.set(businessId, {
            data: normalized,
            expiresAt: Date.now() + TAX_CACHE_TTL_MS
          })
          return normalized
        }
        return []
      }

      const normalized = inserted
        .map((t: any) => ({
          ...t,
          rate: Number(t.rate) || 0
        }))
        .sort((a: any, b: any) => (a.sort_order || 0) - (b.sort_order || 0))

      if (normalized.length > 0) {
        businessTaxesCache.set(businessId, {
          data: normalized,
          expiresAt: Date.now() + TAX_CACHE_TTL_MS
        })
      }
      return normalized
    } catch (err) {
      console.warn('[taxServerHelper] getOrSeedBusinessTaxes warning:', err)
      return []
    } finally {
      inFlightTaxFetches.delete(businessId)
    }
  })()

  inFlightTaxFetches.set(businessId, fetchPromise)
  return await fetchPromise
}
