"use client"

/**
 * ─── Client-Side Reactive Unified Contacts Directory Store ──────────────────
 *
 * Arsitektur 3-Lapis Direktori Kontak Terpadu (0ms Access + Dual-Cache Bridge):
 * 1. L1 Cache (In-Memory Map per businessId:role:archived): Akses 0ms lintas halaman.
 * 2. L2 Cache (sessionStorage `su_contact_dir_v1_${businessId}_${role}_${arch}`):
 *    Strict businessId namespacing (no 'default' fallback) + Quota Guard > 500 rows.
 * 3. Cross-Component & Cross-Tab Reactivity (Observer + BroadcastChannel):
 *    Memanggil `notifyContactDirectoryUpdate()` menyinkronkan seluruh tab Kontak
 *    SEKALIGUS menjembatani ke `notifyCustomerDirectoryUpdate()` & `invalidateSuppliersCache()`
 *    agar dropdown POS, Invoice, Pembelian, dan Pengeluaran ikut segar 0ms.
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { useUserContext } from '@/components/UserContext'
import {
  type ContactRoleFilter,
  type ContactDirectoryItem,
  type ContactAccessFlags,
  sanitizeContactRow,
  matchesContactQuery,
  normalizePhoneCanonical,
  buildPhoneSearchVariants
} from '@/lib/contactHelper'
import { notifyCustomerDirectoryUpdate } from '@/lib/customerDirectoryStore'
import { invalidateSuppliersCache } from '@/lib/services/supplierService'
import { isUuid } from '@/lib/utils'

export {
  type ContactRoleFilter,
  type ContactDirectoryItem,
  type ContactAccessFlags,
  matchesContactQuery,
  normalizePhoneCanonical,
  buildPhoneSearchVariants
}

const L1_STALE_MS = 60_000
const L2_TTL_MS = 5 * 60_000
const BROADCAST_CHANNEL_NAME = 'shapeup_contact_sync_v1'
const CUSTOM_EVENT_NAME = 'shapeup:contact_updated'

interface L1Entry {
  contacts: ContactDirectoryItem[]
  access?: ContactAccessFlags
  ts: number
}

const l1Store = new Map<string, L1Entry>()
const inFlightFetches = new Map<string, Promise<{ contacts: ContactDirectoryItem[]; access?: ContactAccessFlags }>>()
const listeners = new Set<(businessId: string) => void>()

function getStoreKey(businessId: string, role: ContactRoleFilter, includeArchived: boolean): string {
  return `${businessId}:${role}:${includeArchived ? '1' : '0'}`
}

function getL2Key(businessId: string, role: ContactRoleFilter, includeArchived: boolean): string {
  return `su_contact_dir_v1_${businessId}_${role}_${includeArchived ? '1' : '0'}`
}

function emitChange(businessId: string) {
  for (const listener of listeners) {
    try {
      listener(businessId)
    } catch (e) {
      console.error('[ContactDirectoryStore] Listener error:', e)
    }
  }
}

function readL2Cache(businessId: string, role: ContactRoleFilter, includeArchived: boolean): L1Entry | null {
  if (typeof window === 'undefined' || !businessId) return null
  try {
    const raw = sessionStorage.getItem(getL2Key(businessId, role, includeArchived))
    if (!raw) return null
    const parsed = JSON.parse(raw) as L1Entry
    if (!parsed || !Array.isArray(parsed.contacts)) return null
    if (Date.now() - parsed.ts > L2_TTL_MS) return null
    return parsed
  } catch {
    return null
  }
}

function writeL2Cache(
  businessId: string,
  role: ContactRoleFilter,
  includeArchived: boolean,
  contacts: ContactDirectoryItem[],
  access?: ContactAccessFlags,
  ts = Date.now()
) {
  if (typeof window === 'undefined' || !businessId) return
  const key = getL2Key(businessId, role, includeArchived)
  try {
    const slimContacts = contacts.length > 500
      ? contacts.map(({ metadata, ...rest }) => ({
          ...rest,
          metadata: metadata?.marketplace_profiles
            ? { marketplace_profiles: metadata.marketplace_profiles }
            : {}
        }))
      : contacts

    sessionStorage.setItem(key, JSON.stringify({ contacts: slimContacts, access, ts }))
  } catch {
    try {
      const compact = contacts.slice(0, 3000).map(c => ({
        id: c.id,
        business_id: c.business_id,
        is_customer: c.is_customer,
        is_vendor: c.is_vendor,
        is_other: c.is_other,
        contact_type: c.contact_type,
        name: c.name,
        phone: c.phone,
        email: c.email,
        tax_id: c.tax_id,
        payment_terms_days: c.payment_terms_days,
        bank_accounts: c.bank_accounts?.slice(0, 1) || [],
        archived_at: c.archived_at
      }))
      sessionStorage.setItem(key, JSON.stringify({ contacts: compact, access, ts }))
    } catch {
      // Ignore quota errors
    }
  }
}

function sortContactsByName(list: ContactDirectoryItem[]): ContactDirectoryItem[] {
  return [...list].sort((a, b) =>
    (a.name || '').localeCompare(b.name || '', 'id', { sensitivity: 'base' })
  )
}

function matchesRoleScope(contact: ContactDirectoryItem, role: ContactRoleFilter, includeArchived: boolean): boolean {
  if (!includeArchived && contact.archived_at) return false
  if (role === 'customer') return contact.is_customer
  if (role === 'vendor') return contact.is_vendor
  if (role === 'dual') return contact.is_customer && contact.is_vendor
  return true
}

function applyLocalMutation(
  businessId: string,
  action: 'upsert' | 'delete' | 'invalidate',
  rawContact?: any
) {
  if (action === 'invalidate') {
    const keysToDelete: string[] = []
    for (const k of l1Store.keys()) {
      if (!businessId || k.startsWith(`${businessId}:`)) {
        keysToDelete.push(k)
      }
    }
    keysToDelete.forEach(k => l1Store.delete(k))

    if (typeof window !== 'undefined') {
      try {
        const prefix = businessId ? `su_contact_dir_v1_${businessId}_` : 'su_contact_dir_v1_'
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const sk = sessionStorage.key(i)
          if (sk && sk.startsWith(prefix)) sessionStorage.removeItem(sk)
        }
      } catch {}
    }

    if (businessId) {
      emitChange(businessId)
    } else {
      const bizSet = new Set(keysToDelete.map(k => k.split(':')[0]).filter(Boolean))
      bizSet.forEach(bid => emitChange(bid))
    }
    return
  }

  const cleanContact = rawContact ? sanitizeContactRow(rawContact) : null
  if (!cleanContact?.id) {
    if (businessId) emitChange(businessId)
    return
  }

  const targetBizId = businessId || cleanContact.business_id
  if (!targetBizId) return

  const scopes: Array<{ role: ContactRoleFilter; includeArchived: boolean }> = [
    { role: 'all', includeArchived: false },
    { role: 'all', includeArchived: true },
    { role: 'customer', includeArchived: false },
    { role: 'vendor', includeArchived: false },
    { role: 'dual', includeArchived: false }
  ]

  const now = Date.now()
  for (const scope of scopes) {
    const storeKey = getStoreKey(targetBizId, scope.role, scope.includeArchived)
    const entry = l1Store.get(storeKey) || readL2Cache(targetBizId, scope.role, scope.includeArchived)
    if (!entry) continue

    let nextList = [...entry.contacts]
    const shouldInclude =
      action !== 'delete' && matchesRoleScope(cleanContact, scope.role, scope.includeArchived)

    if (!shouldInclude) {
      nextList = nextList.filter(c => c.id !== cleanContact.id)
    } else {
      const idx = nextList.findIndex(c => c.id === cleanContact.id)
      if (idx >= 0) {
        nextList[idx] = { ...nextList[idx], ...cleanContact }
      } else {
        nextList.push(cleanContact)
      }
      nextList = sortContactsByName(nextList)
    }

    l1Store.set(storeKey, { contacts: nextList, access: entry.access, ts: now })
    writeL2Cache(targetBizId, scope.role, scope.includeArchived, nextList, entry.access, now)
  }

  emitChange(targetBizId)
}

let broadcastChannel: BroadcastChannel | null = null
if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
  try {
    broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME)
    broadcastChannel.onmessage = (event) => {
      const data = event.data
      if (data && data.type === 'CONTACT_MUTATION') {
        applyLocalMutation(data.businessId || '', data.action || 'invalidate', data.contact)
      }
    }
  } catch {}
}

/**
 * Menyiarkan mutasi kontak ke seluruh tab `/contacts` SEKALIGUS menjembatani
 * pembaruan ke `customerDirectoryStore` (POS/Invoice) dan `supplierService` (Purchases/Expenses).
 */
export function notifyContactDirectoryUpdate(
  contact?: any,
  action: 'upsert' | 'delete' | 'invalidate' = 'upsert',
  explicitBusinessId?: string
): void {
  const businessId = explicitBusinessId || contact?.business_id || ''

  applyLocalMutation(businessId, action, contact)

  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage({
        type: 'CONTACT_MUTATION',
        businessId,
        action,
        contact
      })
    } catch {}
  }

  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENT_NAME, {
          detail: { businessId, action, contact }
        })
      )
    } catch {}
  }

  // Dual-Cache Bridge to legacy customer & supplier stores
  if (action === 'invalidate') {
    notifyCustomerDirectoryUpdate(undefined, 'invalidate', businessId)
    if (businessId) invalidateSuppliersCache(businessId)
    return
  }

  if (contact) {
    const clean = sanitizeContactRow(contact)
    const custId = clean.legacy_customer_id || clean.id
    if (clean.is_customer && !clean.archived_at && action !== 'delete') {
      notifyCustomerDirectoryUpdate(
        {
          id: custId,
          business_id: businessId || clean.business_id,
          name: clean.name,
          phone: clean.phone,
          email: clean.email,
          category: clean.category,
          address_data: clean.address_data,
          metadata: clean.metadata
        },
        'upsert',
        businessId || clean.business_id
      )
    } else if (custId) {
      notifyCustomerDirectoryUpdate({ id: custId }, 'delete', businessId || clean.business_id)
    }

    if (businessId || clean.business_id) {
      invalidateSuppliersCache(businessId || clean.business_id)
    }
  }
}

async function fetchContactsFromApi(
  businessId: string,
  role: ContactRoleFilter,
  includeArchived: boolean,
  forceRefresh = false,
  includeContactId?: string | null
): Promise<{ contacts: ContactDirectoryItem[]; access?: ContactAccessFlags }> {
  const storeKey = getStoreKey(businessId, role, includeArchived)

  if (!forceRefresh) {
    const inflight = inFlightFetches.get(storeKey)
    if (inflight) return inflight
  }

  const params = new URLSearchParams({
    business_id: businessId,
    role
  })
  if (includeArchived) params.set('include_archived', '1')
  if (forceRefresh) params.set('refresh', '1')
  if (includeContactId && isUuid(includeContactId)) {
    params.set('include_id', includeContactId)
  }

  const fetchPromise = (async () => {
    try {
      const res = await fetch(`/api/contacts?${params.toString()}`, {
        headers: { 'x-business-id': businessId }
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        const err: any = new Error(json?.error || `HTTP ${res.status}`)
        err.status = res.status
        throw err
      }

      const list: ContactDirectoryItem[] = Array.isArray(json.contacts)
        ? json.contacts.map(sanitizeContactRow)
        : []
      const access: ContactAccessFlags | undefined = json.access

      const now = Date.now()
      l1Store.set(storeKey, { contacts: list, access, ts: now })
      writeL2Cache(businessId, role, includeArchived, list, access, now)
      emitChange(businessId)

      return { contacts: list, access }
    } finally {
      inFlightFetches.delete(storeKey)
    }
  })()

  inFlightFetches.set(storeKey, fetchPromise)
  return fetchPromise
}

export function useContactDirectory(options?: {
  businessId?: string | null
  role?: ContactRoleFilter
  includeContactId?: string | null
  includeArchived?: boolean
}) {
  const { activeBusiness } = useUserContext()
  const targetBizId = options?.businessId || activeBusiness?.id || ''
  const role: ContactRoleFilter = options?.role || 'all'
  const includeArchived = Boolean(options?.includeArchived)
  const includeContactId = isUuid(options?.includeContactId) ? options!.includeContactId! : null

  const storeKey = targetBizId ? getStoreKey(targetBizId, role, includeArchived) : ''

  const [contacts, setContacts] = useState<ContactDirectoryItem[]>(() => {
    if (!targetBizId) return []
    const l1 = l1Store.get(storeKey)
    if (l1) return l1.contacts
    const l2 = readL2Cache(targetBizId, role, includeArchived)
    if (l2) {
      l1Store.set(storeKey, l2)
      return l2.contacts
    }
    return []
  })
  const [access, setAccess] = useState<ContactAccessFlags | undefined>(() => {
    if (!targetBizId) return undefined
    return l1Store.get(storeKey)?.access || readL2Cache(targetBizId, role, includeArchived)?.access
  })
  const [loading, setLoading] = useState<boolean>(() => {
    if (!targetBizId) return false
    return !l1Store.has(storeKey) && !readL2Cache(targetBizId, role, includeArchived)
  })
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!targetBizId) {
      setContacts([])
      setLoading(false)
      return
    }

    const syncFromCache = () => {
      if (!mountedRef.current) return
      const l1 = l1Store.get(storeKey)
      if (l1) {
        setContacts(l1.contacts)
        if (l1.access) setAccess(l1.access)
      }
    }

    const handleListener = (changedBizId: string) => {
      if (!changedBizId || changedBizId === targetBizId) {
        syncFromCache()
      }
    }

    listeners.add(handleListener)

    const l1 = l1Store.get(storeKey)
    const l2 = !l1 ? readL2Cache(targetBizId, role, includeArchived) : null
    const cachedEntry = l1 || l2

    if (l2 && !l1) {
      l1Store.set(storeKey, l2)
    }

    if (cachedEntry) {
      setContacts(cachedEntry.contacts)
      if (cachedEntry.access) setAccess(cachedEntry.access)
      setLoading(false)
      setError(null)
    } else {
      setLoading(true)
    }

    const isMissingIncluded =
      Boolean(includeContactId) &&
      !cachedEntry?.contacts.some(c => c.id === includeContactId)

    const isStale = !cachedEntry || Date.now() - cachedEntry.ts > L1_STALE_MS || isMissingIncluded

    if (isStale) {
      fetchContactsFromApi(targetBizId, role, includeArchived, false, includeContactId)
        .then(res => {
          if (!mountedRef.current) return
          setContacts(res.contacts)
          if (res.access) setAccess(res.access)
          setError(null)
        })
        .catch((err: any) => {
          if (!mountedRef.current) return
          setError(err?.message || 'Gagal memuat direktori kontak')
        })
        .finally(() => {
          if (mountedRef.current) setLoading(false)
        })
    }

    return () => {
      listeners.delete(handleListener)
    }
  }, [targetBizId, storeKey, role, includeArchived, includeContactId])

  const refresh = useCallback(async () => {
    if (!targetBizId) return
    setLoading(true)
    try {
      const res = await fetchContactsFromApi(targetBizId, role, includeArchived, true, includeContactId)
      if (mountedRef.current) {
        setContacts(res.contacts)
        if (res.access) setAccess(res.access)
        setError(null)
      }
    } catch (err: any) {
      if (mountedRef.current) {
        setError(err?.message || 'Gagal memuat ulang kontak')
      }
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [targetBizId, role, includeArchived, includeContactId])

  const searchServer = useCallback(
    async (query: string): Promise<ContactDirectoryItem[]> => {
      const clean = query.trim()
      if (!targetBizId || clean.length < 2) return []
      try {
        const params = new URLSearchParams({
          business_id: targetBizId,
          role,
          search: clean,
          limit: '50'
        })
        if (includeArchived) params.set('include_archived', '1')

        const res = await fetch(`/api/contacts?${params.toString()}`, {
          headers: { 'x-business-id': targetBizId }
        })
        if (!res.ok) return []
        const json = await res.json().catch(() => ({}))
        const found: ContactDirectoryItem[] = Array.isArray(json.contacts)
          ? json.contacts.map(sanitizeContactRow)
          : []
        if (found.length > 0) {
          found.forEach(c => applyLocalMutation(targetBizId, 'upsert', c))
        }
        return found
      } catch {
        return []
      }
    },
    [targetBizId, role, includeArchived]
  )

  return {
    contacts,
    loading,
    error,
    access,
    refresh,
    searchServer
  }
}

