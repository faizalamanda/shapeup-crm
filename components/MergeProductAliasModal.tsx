'use client'

import { useState, useEffect, useRef, useMemo } from 'react'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { ProductSelectCombobox, ProductComboboxItem } from '@/components/ProductSelectCombobox'
import { SupplierSelectCombobox, SupplierComboboxItem } from '@/components/SupplierSelectCombobox'
import { fetchAllBusinessProducts } from '@/lib/chunkedQueryHelper'
import { supabase } from '@/lib/supabase'
import { invalidatePosCatalogCache } from '@/lib/posCatalogStore'
import { invalidateProductAliasCache } from '@/lib/productAliasHelper'
import {
  getCachedPurchaseProducts,
  setCachedPurchaseProducts,
  getCachedPurchaseLookups,
} from '@/app/purchases/lib/purchaseCache'

export interface MergeSourceProduct {
  id: string
  name: string
  sku: string | null
  stock_quantity: number
  cost_price: number
}

interface MergeProductAliasModalProps {
  isOpen: boolean
  businessId: string
  sourceProduct: MergeSourceProduct | null
  onClose: () => void
  onSuccess: () => void
}

export function MergeProductAliasModal({
  isOpen,
  businessId,
  sourceProduct,
  onClose,
  onSuccess,
}: MergeProductAliasModalProps) {
  const prevIsOpenRef = useRef(false)

  const [targetProductId, setTargetProductId] = useState('')
  const [targetVariantId, setTargetVariantId] = useState<string | null>(null)
  const [targetProductName, setTargetProductName] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [aliasName, setAliasName] = useState('')
  const [aliasSku, setAliasSku] = useState('')
  const [conversionFactor, setConversionFactor] = useState('1')

  const [products, setProducts] = useState<ProductComboboxItem[]>([])
  const [suppliers, setSuppliers] = useState<SupplierComboboxItem[]>([])
  const [loadingLookup, setLoadingLookup] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useModalBackHandler(isOpen, onClose)

  // One-time transition guard (Rule 18)
  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current) {
      setTargetProductId('')
      setTargetVariantId(null)
      setTargetProductName('')
      setSupplierId('')
      setAliasName(sourceProduct?.name || '')
      setAliasSku(sourceProduct?.sku || '')
      setConversionFactor('1')
      setErrorMsg(null)
    }
    prevIsOpenRef.current = isOpen
  }, [isOpen, sourceProduct])

  // Load products & suppliers with 0ms Instant Cache Hydration + Background SWR
  useEffect(() => {
    if (!isOpen || !businessId) return
    let active = true

    const flattenRawProducts = (rawProds: any[]): ProductComboboxItem[] => {
      const flat: ProductComboboxItem[] = []
      for (const p of rawProds || []) {
        if (!p?.id) continue
        const vars = Array.isArray(p.product_variants) ? p.product_variants : []
        if (vars.length > 0) {
          for (const v of vars) {
            flat.push({
              id: p.id,
              variant_id: v.id,
              name: `${p.name} - ${v.name}`,
              price: Number(v.price ?? p.price ?? 0),
              sku: v.sku || p.sku || null,
              cost_price: Number(v.cost_price ?? p.cost_price ?? 0),
              stock_quantity: Number(v.stock_quantity ?? 0),
              stock_type: p.stock_type,
              is_variant: true,
            })
          }
        } else {
          flat.push({
            id: p.id,
            variant_id: null,
            name: p.name,
            price: Number(p.price ?? 0),
            sku: p.sku || null,
            cost_price: Number(p.cost_price ?? 0),
            stock_quantity: Number(p.stock_quantity ?? 0),
            stock_type: p.stock_type,
            is_variant: false,
          })
        }
      }
      return flat
    }

    const cachedProds = getCachedPurchaseProducts<any>(businessId)
    const cachedLookups = getCachedPurchaseLookups(businessId)
    if (cachedProds && cachedProds.length > 0) {
      setProducts(flattenRawProducts(cachedProds))
    }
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

    const hasWarmCache = Boolean(cachedProds && cachedProds.length > 0)
    if (!hasWarmCache) setLoadingLookup(true)

    Promise.all([
      fetchAllBusinessProducts<any>(supabase, businessId, {
        selectWithVariants: 'id, name, sku, price, cost_price, stock_quantity, stock_type, product_variants(id, name, sku, price, cost_price, stock_quantity)',
      }),
      fetch(`/api/suppliers?business_id=${encodeURIComponent(businessId)}`)
        .then(r => (r.ok ? r.json() : { suppliers: [] }))
        .catch(() => ({ suppliers: [] })),
    ])
      .then(([rawProds, supJson]) => {
        if (!active) return
        if (Array.isArray(rawProds)) {
          setProducts(flattenRawProducts(rawProds))
          setCachedPurchaseProducts(businessId, rawProds)
        }

        const supList = Array.isArray(supJson?.suppliers) ? supJson.suppliers : Array.isArray(supJson) ? supJson : []
        setSuppliers(
          supList.map((s: any) => ({
            id: s.id,
            name: s.name,
            phone: s.phone || null,
            email: s.email || null,
          }))
        )
      })
      .finally(() => {
        if (active) setLoadingLookup(false)
      })

    return () => {
      active = false
    }
  }, [isOpen, businessId])

  const selectableTargets = useMemo(() => {
    if (!sourceProduct?.id) return products
    return products.filter(p => p.id !== sourceProduct.id)
  }, [products, sourceProduct?.id])

  if (!isOpen || !sourceProduct) return null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!targetProductId) {
      setErrorMsg('Pilih Produk Utama tujuan terlebih dahulu.')
      return
    }
    if (!aliasName.trim()) {
      setErrorMsg('Nama alias wajib diisi.')
      return
    }

    const conv = Number(conversionFactor)
    if (!Number.isFinite(conv) || conv <= 0) {
      setErrorMsg('Faktor konversi harus lebih dari 0.')
      return
    }

    setSubmitting(true)
    setErrorMsg(null)

    try {
      const res = await fetch('/api/products/merge-alias', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: businessId,
          source_product_id: sourceProduct.id,
          target_product_id: targetProductId,
          target_variant_id: targetVariantId,
          supplier_id: supplierId || null,
          alias_name: aliasName.trim(),
          alias_sku: aliasSku.trim() || null,
          conversion_factor: conv,
        }),
      })

      const json = await res.json().catch(() => null)
      if (!res.ok) {
        setErrorMsg(json?.error || 'Gagal menggabungkan produk menjadi alias.')
        return
      }

      invalidateProductAliasCache(businessId)
      invalidatePosCatalogCache(businessId)
      onSuccess()
      onClose()
    } catch (err: any) {
      setErrorMsg(err?.message || 'Terjadi kesalahan jaringan.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[1100] flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4">
      <div className="bg-white rounded-xl shadow-xl border border-slate-200 w-full max-w-lg max-h-[92vh] flex flex-col overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-slate-900">Jadikan Alias Produk Lain</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Gabungkan <span className="font-medium text-slate-700">{sourceProduct.name}</span> ke produk utama agar stok &amp; HPP menyatu.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="text-slate-400 hover:text-slate-600 p-1 rounded-md cursor-pointer"
            aria-label="Tutup"
          >
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto flex-1">
          {errorMsg && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {errorMsg}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Produk Utama (Tujuan) <span className="text-red-500">*</span>
            </label>
            <ProductSelectCombobox
              products={selectableTargets}
              selectedProductId={targetProductId || null}
              selectedVariantId={targetVariantId}
              selectedProductName={targetProductName}
              disabled={loadingLookup || submitting}
              showCostPrice
              placeholder={loadingLookup ? 'Memuat produk...' : 'Cari & pilih produk utama...'}
              onSelectProduct={p => {
                setTargetProductId(p.id)
                setTargetVariantId(p.variant_id || null)
                setTargetProductName(p.name)
              }}
              onClearProduct={() => {
                setTargetProductId('')
                setTargetVariantId(null)
                setTargetProductName('')
              }}
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Vendor / Pemasok <span className="text-slate-400 font-normal">(Opsional)</span>
            </label>
            <SupplierSelectCombobox
              suppliers={suppliers}
              selectedSupplierId={supplierId}
              onSelectSupplier={id => setSupplierId(id)}
              disabled={loadingLookup || submitting}
              placeholder="Semua vendor (atau pilih pemasok spesifik)..."
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Nama Alias (di Pembelian) <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={aliasName}
                onChange={e => setAliasName(e.target.value)}
                disabled={submitting}
                className="w-full min-h-[38px] px-3 py-2 text-[13px] rounded-md border border-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500"
                placeholder="Nama produk versi vendor"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                SKU Alias <span className="text-slate-400 font-normal">(Opsional)</span>
              </label>
              <input
                type="text"
                value={aliasSku}
                onChange={e => setAliasSku(e.target.value)}
                disabled={submitting}
                className="w-full min-h-[38px] px-3 py-2 text-[13px] font-mono rounded-md border border-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500"
                placeholder="Kode SKU vendor"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Faktor Konversi ke Produk Utama
            </label>
            <input
              type="number"
              min="0.0001"
              step="any"
              value={conversionFactor}
              onChange={e => setConversionFactor(e.target.value)}
              disabled={submitting}
              className="w-36 min-h-[38px] px-3 py-2 text-[13px] tabular-nums rounded-md border border-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Biarkan <span className="font-medium">1</span> jika 1 unit {sourceProduct.name} sama dengan 1 unit produk utama.
            </p>
          </div>

          <div className="p-3 rounded-lg bg-amber-50 border border-amber-200/80 text-xs text-amber-900 space-y-1">
            <div className="font-semibold">Dampak Penggabungan:</div>
            <ul className="list-disc pl-4 space-y-0.5 text-[11.5px]">
              <li>
                Sisa stok <span className="font-semibold tabular-nums">{sourceProduct.stock_quantity}</span> unit dari{' '}
                <span className="font-semibold">{sourceProduct.name}</span> akan ditransfer ke{' '}
                <span className="font-semibold">{targetProductName || 'Produk Utama'}</span> dan HPP/WAC akan disesuaikan otomatis.
              </li>
              <li>
                PO yang masih terbuka (belum diterima penuh) akan diarahkan ke produk utama dengan tetap mempertahankan nama{' '}
                <span className="font-semibold">{aliasName || sourceProduct.name}</span>.
              </li>
              <li>
                <span className="font-semibold">{sourceProduct.name}</span> akan diarsipkan dan tidak lagi muncul di POS, Invoice, maupun Stock Opname.
              </li>
            </ul>
          </div>

          <div className="pt-2 flex items-center justify-end gap-2 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-4 py-2 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={submitting || !targetProductId}
              className="px-4 py-2 text-xs font-semibold text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Memproses...' : 'Gabungkan Jadi Alias'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

