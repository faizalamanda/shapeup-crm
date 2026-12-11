/**
 * ─── Universal Unified Contacts Helper & L0 Server Cache ────────────────────
 *
 * Single Source of Truth (SSOT) untuk pengambilan, pencarian simetris (08 <-> 628),
 * pembatasan akses granular (Customer vs Vendor), serta L0 Server Cache
 * ber-kardinalitas tinggi (> 1.000 baris) pada tabel `public.contacts`.
 *
 * Standar Arsitektur:
 * 1. Bypass PostgREST 1.000-Row Ceiling: Chunked Range Fetching (.range(from, to))
 *    dengan tie-breaker deterministik (.order('name').order('id')).
 * 2. Role-Scoped L0 Server Cache (TTL 60s + Single-Flight Deduplication):
 *    Key `${businessId}:${role}:${includeArchived}` agar dropdown vendor yang
 *    hanya puluhan baris tidak pernah mengunduh ribuan pelanggan.
 * 3. Defense-in-Depth RBAC & Vendor Field Masking.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isUuid } from '@/lib/utils'
import {
  normalizePhoneCanonical,
  buildPhoneSearchVariants,
  invalidateCustomerCache
} from '@/lib/customerHelper'
import {
  CONTACTS_BETA_OWNER_ADMIN_ONLY,
  canAccessCustomerContacts,
  canAccessVendorContacts
} from '@/lib/permissions'

export type ContactRoleFilter = 'all' | 'customer' | 'vendor' | 'dual'
export type ContactType = 'individual' | 'company'

export interface ContactBankAccount {
  bank_name: string
  account_number: string
  account_holder: string
  is_primary?: boolean
}

export interface ContactDirectoryItem {
  id: string
  business_id: string
  is_customer: boolean
  is_vendor: boolean
  is_other: boolean
  contact_type: ContactType
  parent_contact_id: string | null
  name: string
  phone: string
  email: string | null
  category: string
  address_text: string | null
  address_data: any
  metadata: any
  tax_id: string | null
  payment_terms_days: number
  credit_limit: number
  bank_accounts: ContactBankAccount[]
  default_ar_account_id: string | null
  default_ap_account_id: string | null
  legacy_customer_id: string | null
  legacy_supplier_id: string | null
  archived_at: string | null
  created_at?: string
  updated_at?: string
}

export interface ContactAccessFlags {
  isOwner: boolean
  isAdmin: boolean
  canAccessContacts: boolean
  canViewCustomers: boolean
  canViewVendors: boolean
}

interface ServerContactCacheEntry {
  contacts: ContactDirectoryItem[]
  timestamp: number
}

interface ServerAccessCacheEntry {
  access: ContactAccessFlags
  timestamp: number
}

const CACHE_TTL_MS = 60_000
const CHUNK_SIZE = 1000

const CONTACT_SELECT_COLS = [
  'id',
  'business_id',
  'is_customer',
  'is_vendor',
  'is_other',
  'contact_type',
  'parent_contact_id',
  'name',
  'phone',
  'email',
  'category',
  'address_text',
  'address_data',
  'metadata',
  'tax_id',
  'payment_terms_days',
  'credit_limit',
  'bank_accounts',
  'default_ar_account_id',
  'default_ap_account_id',
  'legacy_customer_id',
  'legacy_supplier_id',
  'archived_at',
  'created_at',
  'updated_at'
].join(', ')

const globalRef = globalThis as unknown as {
  __suContactDirCache?: Map<string, ServerContactCacheEntry>
  __suContactDirInFlight?: Map<string, Promise<ContactDirectoryItem[]>>
  __suContactAccessCache?: Map<string, ServerAccessCacheEntry>
}

const contactCache = globalRef.__suContactDirCache ?? new Map<string, ServerContactCacheEntry>()
if (!globalRef.__suContactDirCache) globalRef.__suContactDirCache = contactCache

const contactInFlight = globalRef.__suContactDirInFlight ?? new Map<string, Promise<ContactDirectoryItem[]>>()
if (!globalRef.__suContactDirInFlight) globalRef.__suContactDirInFlight = contactInFlight

const accessCache = globalRef.__suContactAccessCache ?? new Map<string, ServerAccessCacheEntry>()
if (!globalRef.__suContactAccessCache) globalRef.__suContactAccessCache = accessCache

export { normalizePhoneCanonical, buildPhoneSearchVariants }

export function sanitizeContactRow(row: any): ContactDirectoryItem {
  const bankArr = Array.isArray(row?.bank_accounts) ? row.bank_accounts : []
  return {
    id: String(row?.id || ''),
    business_id: String(row?.business_id || ''),
    is_customer: Boolean(row?.is_customer),
    is_vendor: Boolean(row?.is_vendor),
    is_other: Boolean(row?.is_other),
    contact_type: row?.contact_type === 'company' ? 'company' : 'individual',
    parent_contact_id: row?.parent_contact_id || null,
    name: row?.name ? String(row.name).trim() : 'Tanpa Nama',
    phone: row?.phone ? String(row.phone).trim() : '',
    email: row?.email ? String(row.email).trim() : null,
    category: row?.category ? String(row.category).trim() : 'General',
    address_text: row?.address_text ? String(row.address_text).trim() : null,
    address_data: row?.address_data ?? null,
    metadata: row?.metadata && typeof row.metadata === 'object' ? row.metadata : {},
    tax_id: row?.tax_id ? String(row.tax_id).trim() : null,
    payment_terms_days: Number.isFinite(Number(row?.payment_terms_days)) ? Number(row.payment_terms_days) : 0,
    credit_limit: Number.isFinite(Number(row?.credit_limit)) ? Number(row.credit_limit) : 0,
    bank_accounts: bankArr
      .filter((b: any) => b && (b.bank_name || b.account_number))
      .map((b: any) => ({
        bank_name: String(b.bank_name || '').trim(),
        account_number: String(b.account_number || '').trim(),
        account_holder: String(b.account_holder || '').trim(),
        is_primary: Boolean(b.is_primary)
      })),
    default_ar_account_id: row?.default_ar_account_id || null,
    default_ap_account_id: row?.default_ap_account_id || null,
    legacy_customer_id: row?.legacy_customer_id || null,
    legacy_supplier_id: row?.legacy_supplier_id || null,
    archived_at: row?.archived_at || null,
    created_at: row?.created_at,
    updated_at: row?.updated_at
  }
}

export function maskVendorFields(contact: ContactDirectoryItem): ContactDirectoryItem {
  return {
    ...contact,
    // tax_id (NPWP/NIK) is a universal tax identity and is intentionally NOT masked
    payment_terms_days: 0,
    bank_accounts: [],
    default_ap_account_id: null,
    legacy_supplier_id: null
  }
}

export function matchesContactQuery(
  contact: Partial<ContactDirectoryItem>,
  rawQuery: string
): boolean {
  const q = String(rawQuery || '').trim().toLowerCase()
  if (!q) return true

  if (String(contact.name || '').toLowerCase().includes(q)) return true
  if (String(contact.email || '').toLowerCase().includes(q)) return true
  if (String(contact.tax_id || '').toLowerCase().includes(q)) return true
  if (String(contact.address_text || '').toLowerCase().includes(q)) return true

  const meta = contact.metadata
  if (meta && typeof meta === 'object') {
    if (String(meta.company || '').toLowerCase().includes(q)) return true
    if (Array.isArray(meta.tags)) {
      for (const tag of meta.tags) {
        if (String(tag || '').toLowerCase().includes(q)) return true
      }
    }
    const mk = meta.marketplace_profiles
    if (mk && typeof mk === 'object') {
      for (const val of Object.values(mk)) {
        if (typeof val === 'string' && val.toLowerCase().includes(q)) return true
      }
    }
  }

  const rawPhone = String(contact.phone || '').toLowerCase()
  if (rawPhone && rawPhone.includes(q)) return true

  const phoneDigits = rawPhone.replace(/\D/g, '')
  if (phoneDigits) {
    const variants = buildPhoneSearchVariants(q)
    for (const v of variants) {
      if (phoneDigits.includes(v)) return true
    }
  }

  return false
}

export async function resolveContactAccessForUser(
  userId: string,
  businessId: string,
  supabaseAdmin: SupabaseClient
): Promise<ContactAccessFlags> {
  if (!userId || !businessId) {
    return {
      isOwner: false,
      isAdmin: false,
      canAccessContacts: false,
      canViewCustomers: false,
      canViewVendors: false
    }
  }

  const cacheKey = `${userId}:${businessId}`
  const cached = accessCache.get(cacheKey)
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.access
  }

  const [{ data: owned }, { data: staff }] = await Promise.all([
    supabaseAdmin
      .from('businesses')
      .select('id')
      .eq('id', businessId)
      .eq('owner_id', userId)
      .maybeSingle(),
    supabaseAdmin
      .from('business_staff')
      .select('role, permissions')
      .eq('business_id', businessId)
      .eq('profile_id', userId)
      .maybeSingle()
  ])

  let access: ContactAccessFlags
  if (owned?.id) {
    access = {
      isOwner: true,
      isAdmin: true,
      canAccessContacts: true,
      canViewCustomers: true,
      canViewVendors: true
    }
  } else if (staff) {
    const role = staff.role || 'staff'
    const permissions = Array.isArray(staff.permissions) ? staff.permissions : []
    const isAdmin = role === 'admin' || permissions.includes('full_access')
    const canViewCustomers = canAccessCustomerContacts({ role, permissions })
    const canViewVendors = canAccessVendorContacts({ role, permissions })
    const canAccessContacts = CONTACTS_BETA_OWNER_ADMIN_ONLY
      ? isAdmin
      : (canViewCustomers || canViewVendors)

    access = {
      isOwner: false,
      isAdmin,
      canAccessContacts,
      canViewCustomers,
      canViewVendors
    }
  } else {
    access = {
      isOwner: false,
      isAdmin: false,
      canAccessContacts: false,
      canViewCustomers: false,
      canViewVendors: false
    }
  }

  accessCache.set(cacheKey, { access, timestamp: Date.now() })
  return access
}

function getDirCacheKey(businessId: string, role: ContactRoleFilter, includeArchived: boolean): string {
  return `${businessId}:${role}:${includeArchived ? '1' : '0'}`
}

export function invalidateContactCache(businessId: string): void {
  if (!businessId) return
  const prefix = `${businessId}:`
  for (const key of contactCache.keys()) {
    if (key.startsWith(prefix)) {
      contactCache.delete(key)
    }
  }
  invalidateCustomerCache(businessId)
}

export async function fetchAllBusinessContacts(
  businessId: string,
  supabaseAdmin: SupabaseClient,
  options?: {
    role?: ContactRoleFilter
    includeArchived?: boolean
    forceRefresh?: boolean
  }
): Promise<ContactDirectoryItem[]> {
  if (!businessId) return []

  const role: ContactRoleFilter = options?.role || 'all'
  const includeArchived = Boolean(options?.includeArchived)
  const forceRefresh = Boolean(options?.forceRefresh)
  const cacheKey = getDirCacheKey(businessId, role, includeArchived)

  if (!forceRefresh) {
    const cached = contactCache.get(cacheKey)
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      return cached.contacts
    }
  }

  const inflight = contactInFlight.get(cacheKey)
  if (inflight && !forceRefresh) {
    return inflight
  }

  const fetchPromise = (async () => {
    try {
      const allRows: ContactDirectoryItem[] = []
      let offset = 0

      while (true) {
        let q = supabaseAdmin
          .from('contacts')
          .select(CONTACT_SELECT_COLS)
          .eq('business_id', businessId)

        if (!includeArchived) {
          q = q.is('archived_at', null)
        }

        if (role === 'customer') {
          q = q.eq('is_customer', true)
        } else if (role === 'vendor') {
          q = q.eq('is_vendor', true)
        } else if (role === 'dual') {
          q = q.eq('is_customer', true).eq('is_vendor', true)
        }

        const { data, error } = await q
          .order('name', { ascending: true })
          .order('id', { ascending: true })
          .range(offset, offset + CHUNK_SIZE - 1)

        if (error) throw error
        if (!data || data.length === 0) break

        for (const row of data) {
          allRows.push(sanitizeContactRow(row))
        }

        if (data.length < CHUNK_SIZE) break
        offset += CHUNK_SIZE
        if (offset >= 50_000) break
      }

      contactCache.set(cacheKey, {
        contacts: allRows,
        timestamp: Date.now()
      })

      return allRows
    } finally {
      contactInFlight.delete(cacheKey)
    }
  })()

  contactInFlight.set(cacheKey, fetchPromise)
  return fetchPromise
}

export async function queryBusinessContacts(
  businessId: string,
  supabaseAdmin: SupabaseClient,
  options?: {
    role?: ContactRoleFilter
    search?: string
    limit?: number
    includeId?: string | null
    includeArchived?: boolean
    forceRefresh?: boolean
  }
): Promise<{ contacts: ContactDirectoryItem[]; total: number }> {
  const role: ContactRoleFilter = options?.role || 'all'
  const rawSearch = (options?.search || '').trim()
  const includeArchived = Boolean(options?.includeArchived)
  const includeId = isUuid(options?.includeId) ? options!.includeId!.trim() : null
  const limit = options?.limit && Number.isFinite(options.limit) && options.limit > 0
    ? Math.min(10_000, options.limit)
    : 0

  const fullList = await fetchAllBusinessContacts(businessId, supabaseAdmin, {
    role,
    includeArchived,
    forceRefresh: options?.forceRefresh
  })

  const filtered = rawSearch
    ? fullList.filter(c => matchesContactQuery(c, rawSearch))
    : fullList

  let result = limit > 0 ? filtered.slice(0, limit) : filtered

  if (includeId && !result.some(c => c.id === includeId)) {
    const matchInFull = fullList.find(c => c.id === includeId)
    if (matchInFull) {
      result = [matchInFull, ...result]
    } else {
      const { data: directRow } = await supabaseAdmin
        .from('contacts')
        .select(CONTACT_SELECT_COLS)
        .eq('business_id', businessId)
        .eq('id', includeId)
        .maybeSingle()
      if (directRow) {
        result = [sanitizeContactRow(directRow), ...result]
      }
    }
  }

  return {
    contacts: result,
    total: filtered.length
  }
}

