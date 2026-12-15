'use client'

import { useState, useEffect, useCallback } from 'react'
import { SupplierSelectCombobox, SupplierComboboxItem } from '@/components/SupplierSelectCombobox'
import {
  ProductAlias,
  fetchProductAliases,
  getCachedProductAliases,
  invalidateProductAliasCache,
} from '@/lib/productAliasHelper'
import { getCachedPurchaseLookups } from '@/app/purchases/lib/purchaseCache'

interface ProductAliasSectionProps {
  businessId: string
  productId: string
  productName: string
  variants?: { id?: string; name: string }[]
  onOpenMergeModal?: () => void
}

const formatIDR = (v: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(v)

export function ProductAliasSection({
  businessId,
  productId,
  productName,
  variants = [],
  onOpenMergeModal,
}: ProductAliasSectionProps) {
  const [aliases, setAliases] = useState<ProductAlias[]>([])
  const [suppliers, setSuppliers] = useState<SupplierComboboxItem[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [aliasName, setAliasName] = useState('')
  const [aliasSku, setAliasSku] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [variantId, setVariantId] = useState('')
  const [lastUnitPrice, setLastUnitPrice] = useState('')

  const loadAliases = useCallback(async () => {
    if (!businessId || !productId) return
    const cachedAll = getCachedProductAliases(businessId)
    if (cachedAll) {
      setAliases(cachedAll.filter(a => a.product_id === productId))
    } else {
      setLoading(true)
    }
    try {
      const list = await fetchProductAliases(businessId, { productId, forceRefresh: true })
      setAliases(list)
    } finally {
      setLoading(false)
    }
  }, [businessId, productId])

  useEffect(() => {
    loadAliases()
  }, [loadAliases])

  useEffect(() => {
    if (!businessId) return
    const cachedLookups = getCachedPurchaseLookups(businessId)
    if (cachedLookups?.suppliers && cachedLookups.suppliers.length > 0) {
      setSuppliers(
        cachedLookups.suppliers.map((s: any) => ({
          id: s.id,
          name: s.name,
          phone: s.phone || null,
          email: s.email || null,
        }))
      )
    }
    fetch(`/api/suppliers?business_id=${encodeURIComponent(businessId)}`)
      .then(r => (r.ok ? r.json() : { suppliers: [] }))
      .then(json => {
        const list = Array.isArray(json?.suppliers) ? json.suppliers : Array.isArray(json) ? json : []
        setSuppliers(list.map((s: any) => ({ id: s.id, name: s.name, phone: s.phone || null, email: s.email || null })))
      })
      .catch(() => {})
  }, [businessId])

  const handleAddAlias = async () => {
    if (!aliasName.trim()) {
      setErrorMsg('Nama alias wajib diisi.')
      return
    }
    setSaving(true)
    setErrorMsg(null)

    try {
      const res = await fetch('/api/products/aliases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: businessId,
          product_id: productId,
          variant_id: variantId || null,
          supplier_id: supplierId || null,
          alias_name: aliasName.trim(),
          alias_sku: aliasSku.trim() || null,
          last_unit_price: lastUnitPrice !== '' ? Number(lastUnitPrice) : null,
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        setErrorMsg(json?.error || 'Gagal menambah alias.')
        return
      }

      invalidateProductAliasCache(businessId)
      setAliasName('')
      setAliasSku('')
      setSupplierId('')
      setVariantId('')
      setLastUnitPrice('')
      await loadAliases()
    } catch {
      setErrorMsg('Terjadi kesalahan saat menyimpan alias.')
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteAlias = async (id: string) => {
    try {
      const res = await fetch(`/api/products/aliases?id=${encodeURIComponent(id)}&business_id=${encodeURIComponent(businessId)}`, {
        method: 'DELETE',
      })
      if (res.ok) {
        invalidateProductAliasCache(businessId)
        setAliases(prev => prev.filter(a => a.id !== id))
      }
    } catch {}
  }

  const variantNameMap = new Map(variants.filter(v => v.id).map(v => [v.id!, v.name]))

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-2 border-b border-slate-100">
        <div>
          <h4 className="text-sm font-semibold text-slate-900">Alias Pembelian &amp; Vendor</h4>
          <p className="text-xs text-slate-500">
            Tambahkan nama lain dari <span className="font-medium text-slate-700">{productName}</span> yang dipakai di nota/katalog suplier. Alias hanya muncul di modul Pembelian.
          </p>
        </div>
        {onOpenMergeModal && (
          <button
            type="button"
            onClick={onOpenMergeModal}
            className="px-3 py-1.5 text-xs font-medium text-indigo-700 bg-indigo-50 border border-indigo-200 rounded-lg hover:bg-indigo-100 shrink-0 cursor-pointer"
          >
            Jadikan Produk Ini Alias Lain...
          </button>
        )}
      </div>

      {errorMsg && (
        <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
          {errorMsg}
        </div>
      )}

      {/* Add new alias form */}
      <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200/80 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">
              Nama Alias (Versi Vendor) *
            </label>
            <input
              type="text"
              value={aliasName}
              onChange={e => setAliasName(e.target.value)}
              placeholder="Contoh: A1 / Produk Suplier X"
              className="w-full min-h-[36px] px-3 py-1.5 text-[13px] bg-white rounded-md border border-slate-200 focus:outline-none focus:border-blue-500"
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">
              SKU Alias (Opsional)
            </label>
            <input
              type="text"
              value={aliasSku}
              onChange={e => setAliasSku(e.target.value)}
              placeholder="Kode SKU di vendor"
              className="w-full min-h-[36px] px-3 py-1.5 text-[13px] font-mono bg-white rounded-md border border-slate-200 focus:outline-none focus:border-blue-500"
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">
              Vendor / Pemasok (Opsional)
            </label>
            <SupplierSelectCombobox
              suppliers={suppliers}
              selectedSupplierId={supplierId}
              onSelectSupplier={id => setSupplierId(id)}
              placeholder="Umum (Semua Vendor)"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            {variants.some(v => v.id) && (
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">
                  Varian Target
                </label>
                <select
                  value={variantId}
                  onChange={e => setVariantId(e.target.value)}
                  className="w-full min-h-[36px] px-2.5 py-1.5 text-[13px] bg-white rounded-md border border-slate-200"
                >
                  <option value="">Induk Produk</option>
                  {variants
                    .filter(v => v.id)
                    .map(v => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                </select>
              </div>
            )}
            <div className={variants.some(v => v.id) ? '' : 'col-span-2'}>
              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                Harga Beli Referensi (Rp)
              </label>
              <input
                type="number"
                min="0"
                value={lastUnitPrice}
                onChange={e => setLastUnitPrice(e.target.value)}
                placeholder="Opsional"
                className="w-full min-h-[36px] px-3 py-1.5 text-[13px] tabular-nums bg-white rounded-md border border-slate-200 focus:outline-none focus:border-blue-500"
              />
            </div>
          </div>
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={handleAddAlias}
            disabled={saving || !aliasName.trim()}
            className="px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
          >
            {saving ? 'Menyimpan...' : '+ Tambah Alias'}
          </button>
        </div>
      </div>

      {/* Existing aliases list */}
      {loading ? (
        <div className="text-xs text-slate-400 py-4 text-center">Memuat alias...</div>
      ) : aliases.length === 0 ? (
        <div className="text-xs text-slate-400 py-6 text-center border border-dashed border-slate-200 rounded-lg">
          Belum ada alias pembelian untuk produk ini.
        </div>
      ) : (
        <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 overflow-hidden">
          {aliases.map(a => (
            <div key={a.id} className="px-3.5 py-2.5 flex items-center justify-between gap-3 bg-white hover:bg-slate-50/70">
              <div className="min-w-0">
                <div className="flex items-center flex-wrap gap-1.5">
                  <span className="text-[13px] font-medium text-slate-800">{a.alias_name}</span>
                  {a.alias_sku && (
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                      {a.alias_sku}
                    </span>
                  )}
                  {a.variant_id && variantNameMap.get(a.variant_id) && (
                    <span className="text-[11px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700">
                      Varian: {variantNameMap.get(a.variant_id)}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5 flex items-center gap-2">
                  <span>Vendor: {a.supplier_name || 'Umum (Semua Vendor)'}</span>
                  {a.last_unit_price !== null && (
                    <span className="tabular-nums">• Ref. Harga: {formatIDR(Number(a.last_unit_price))}</span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleDeleteAlias(a.id)}
                className="text-xs text-red-500 hover:text-red-700 px-2 py-1 rounded hover:bg-red-50 shrink-0 cursor-pointer"
              >
                Hapus
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

