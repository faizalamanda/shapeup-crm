"use client"

import { useEffect, useRef } from 'react'
import { Trash2, Edit3, Plus, Minus, Barcode, Tag } from './RetailIcons'

export interface RetailCartLine {
  product: any
  selectedVariant?: any | null
  selectedModifiers?: any[]
  quantity: number
  finalPrice: number
  discount: number
  note?: string
  authorization?: any
  isManualPriceOverride?: boolean
  isWholesale?: boolean
  appliedWholesaleMinQty?: number | null
}

interface RetailCartTableProps {
  cart: RetailCartLine[]
  selectedIndex: number | null
  onSelectIndex: (index: number) => void
  onUpdateQty: (index: number, delta: number) => void
  onEditItem: (index: number) => void
  onRemoveItem: (index: number) => void
  formatIDR: (val: number) => string
}

export default function RetailCartTable({
  cart,
  selectedIndex,
  onSelectIndex,
  onUpdateQty,
  onEditItem,
  onRemoveItem,
  formatIDR
}: RetailCartTableProps) {
  const activeRowRef = useRef<HTMLTableRowElement | null>(null)
  const activeCardRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (selectedIndex === null || selectedIndex < 0 || selectedIndex >= cart.length) return
    activeRowRef.current?.scrollIntoView?.({ block: 'nearest' })
    activeCardRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selectedIndex, cart.length])

  if (cart.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center bg-white">
        <div className="w-14 h-14 rounded-2xl bg-blue-50 border border-blue-100 flex items-center justify-center mb-3.5 text-blue-600">
          <Barcode className="w-7 h-7" />
        </div>
        <h3 className="text-sm font-bold text-slate-900">Siap Memindai Barcode</h3>
        <p className="text-xs text-slate-500 mt-1 max-w-sm leading-relaxed">
          Arahkan scanner barcode atau ketik nama / SKU barang di kolom atas. Gunakan awalan{' '}
          <span className="font-mono font-semibold text-blue-700 bg-blue-50 border border-blue-200 px-1.5 py-0.5 rounded">
            5*SKU
          </span>{' '}
          untuk input banyak sekaligus.
        </p>
        <div className="mt-4 hidden sm:flex flex-wrap items-center justify-center gap-2 text-[11px] text-slate-600">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-50 border border-slate-200">
            <kbd className="px-1 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F2
            </kbd>
            Fokus Scan
          </span>
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-50 border border-slate-200">
            <kbd className="px-1 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F6
            </kbd>
            Cek Harga
          </span>
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-50 border border-slate-200">
            <kbd className="px-1 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F10
            </kbd>
            Katalog
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-white">
      {/* Desktop High-Density Zoho/iPOS Table (>= 1024px) */}
      <table className="hidden lg:table w-full border-collapse text-left">
        <thead className="sticky top-0 z-10 bg-[#F8FAFC] border-b border-slate-200 text-xs font-semibold uppercase tracking-wider text-slate-600">
          <tr>
            <th className="py-2.5 pl-4 pr-2 w-10 text-center">#</th>
            <th className="hidden xl:table-cell py-2.5 px-2.5 w-32">SKU / Kode</th>
            <th className="py-2.5 px-2.5">Nama Produk</th>
            <th className="py-2.5 px-2 w-32 text-center">Qty</th>
            <th className="py-2.5 px-2 w-14 text-center">Sat.</th>
            <th className="py-2.5 px-2.5 w-28 text-right">Harga</th>
            <th className="py-2.5 px-2.5 w-24 text-right">Diskon</th>
            <th className="py-2.5 px-3 w-32 text-right">Subtotal</th>
            <th className="py-2.5 pr-3 pl-1 w-20 text-right">Aksi</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 text-sm">
          {cart.map((item, idx) => {
            const isSelected = selectedIndex === idx
            const sku = item.selectedVariant?.sku || item.product?.sku || '-'
            const unit = item.product?.unit || 'pcs'
            const lineGross = Number(item.finalPrice || 0) * Number(item.quantity || 0)
            const lineDiscount = Number(item.discount || 0) * Number(item.quantity || 0)
            const lineNet = Math.max(0, lineGross - lineDiscount)

            return (
              <tr
                key={`${item.product?.id || idx}-${item.selectedVariant?.id || 'base'}-${idx}`}
                ref={isSelected ? activeRowRef : null}
                onClick={() => onSelectIndex(idx)}
                onDoubleClick={() => onEditItem(idx)}
                className={`transition-colors cursor-pointer border-l-[3px] ${
                  isSelected
                    ? 'border-l-blue-600 bg-blue-50/75'
                    : idx % 2 === 1
                      ? 'border-l-transparent bg-slate-50/45 hover:bg-slate-50'
                      : 'border-l-transparent bg-white hover:bg-slate-50'
                }`}
              >
                <td className="py-2.5 pl-4 pr-2 text-center font-mono text-xs text-slate-600 tabular-nums align-middle">
                  <span
                    className={`inline-flex items-center justify-center w-6 h-6 rounded text-xs font-bold ${
                      isSelected ? 'bg-blue-600 text-white' : 'text-slate-600'
                    }`}
                  >
                    {idx + 1}
                  </span>
                </td>

                <td className="hidden xl:table-cell py-2.5 px-2.5 font-mono text-[13px] text-slate-600 align-middle">
                  <div className="truncate max-w-[125px]" title={sku}>
                    {sku}
                  </div>
                </td>

                <td className="py-2.5 px-2.5 align-middle min-w-0">
                  <div className="text-sm font-semibold text-slate-900 leading-snug break-words">
                    {item.product?.name}
                    {item.selectedVariant?.name && (
                      <span className="font-normal text-slate-600"> — {item.selectedVariant.name}</span>
                    )}
                  </div>
                  {(item.isWholesale || item.authorization) && (
                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                      {item.isWholesale && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[11px] font-bold">
                          <Tag className="w-3 h-3" />
                          Grosir{item.appliedWholesaleMinQty ? ` >=${item.appliedWholesaleMinQty}` : ''}
                        </span>
                      )}
                      {item.authorization && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[11px] font-bold">
                          Otorisasi
                        </span>
                      )}
                    </div>
                  )}
                  {item.note && (
                    <div className="mt-1 text-xs text-slate-700 bg-slate-100 px-2 py-1 rounded break-words whitespace-normal">
                      Catatan: {item.note}
                    </div>
                  )}
                </td>

                <td className="py-2 px-2 align-middle text-center" onClick={(e) => e.stopPropagation()}>
                  <div className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white overflow-hidden">
                    <button
                      type="button"
                      onClick={() => {
                        onSelectIndex(idx)
                        onUpdateQty(idx, -1)
                      }}
                      className="w-8 h-8 flex items-center justify-center text-slate-700 hover:bg-slate-100 active:bg-slate-200 cursor-pointer"
                      aria-label="Kurangi jumlah"
                    >
                      <Minus className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectIndex(idx)
                        onEditItem(idx)
                      }}
                      className="min-w-[36px] h-8 px-1.5 text-center font-mono text-sm font-bold text-slate-950 tabular-nums hover:bg-blue-50 cursor-pointer"
                      title="Klik untuk ubah jumlah / diskon (F4)"
                    >
                      {item.quantity}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectIndex(idx)
                        onUpdateQty(idx, 1)
                      }}
                      className="w-8 h-8 flex items-center justify-center text-slate-700 hover:bg-slate-100 active:bg-slate-200 cursor-pointer"
                      aria-label="Tambah jumlah"
                    >
                      <Plus className="w-4 h-4" />
                    </button>
                  </div>
                </td>

                <td className="py-2.5 px-2 text-center text-xs font-medium text-slate-600 align-middle whitespace-nowrap">
                  {unit}
                </td>

                <td className="py-2.5 px-2.5 text-right font-mono text-[13px] font-medium text-slate-800 tabular-nums align-middle whitespace-nowrap">
                  {formatIDR(item.finalPrice)}
                </td>

                <td className="py-2.5 px-2.5 text-right font-mono text-[13px] tabular-nums align-middle whitespace-nowrap">
                  {lineDiscount > 0 ? (
                    <span className="text-rose-600 font-semibold">-{formatIDR(lineDiscount)}</span>
                  ) : (
                    <span className="text-slate-400">—</span>
                  )}
                </td>

                <td className="py-2.5 px-3 text-right font-mono text-sm font-bold text-slate-950 tabular-nums align-middle whitespace-nowrap">
                  {formatIDR(lineNet)}
                </td>

                <td className="py-2 pr-3 pl-1 text-right align-middle" onClick={(e) => e.stopPropagation()}>
                  <div className="inline-flex items-center justify-end gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        onSelectIndex(idx)
                        onEditItem(idx)
                      }}
                      className="w-8 h-8 rounded-md flex items-center justify-center text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 cursor-pointer"
                      title="Edit item / diskon / catatan (F4)"
                      aria-label="Edit item"
                    >
                      <Edit3 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemoveItem(idx)}
                      className="w-8 h-8 rounded-md flex items-center justify-center text-slate-500 hover:bg-rose-100 hover:text-rose-600 cursor-pointer"
                      title="Hapus baris (Del)"
                      aria-label="Hapus baris"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>

      {/* Mobile & Tablet Proportional Compact Cards (< 1024px) */}
      <div className="lg:hidden divide-y divide-slate-100">
        {cart.map((item, idx) => {
          const isSelected = selectedIndex === idx
          const sku = item.selectedVariant?.sku || item.product?.sku || ''
          const unit = item.product?.unit || 'pcs'
          const lineGross = Number(item.finalPrice || 0) * Number(item.quantity || 0)
          const lineDiscount = Number(item.discount || 0) * Number(item.quantity || 0)
          const lineNet = Math.max(0, lineGross - lineDiscount)

          return (
            <div
              key={`m-${item.product?.id || idx}-${item.selectedVariant?.id || 'base'}-${idx}`}
              ref={isSelected ? activeCardRef : null}
              onClick={() => onSelectIndex(idx)}
              className={`px-3.5 py-3 ${isSelected ? 'bg-blue-50/80' : 'bg-white'}`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-slate-900 leading-snug break-words">
                    <span className="font-mono text-xs text-slate-400 mr-1.5">{idx + 1}.</span>
                    {item.product?.name}
                    {item.selectedVariant?.name && (
                      <span className="font-normal text-slate-600"> — {item.selectedVariant.name}</span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1 text-xs text-slate-600">
                    {sku && <span className="font-mono text-slate-500">{sku}</span>}
                    <span className="font-mono font-medium text-slate-700">
                      {formatIDR(item.finalPrice)}/{unit}
                    </span>
                    {item.isWholesale && (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[11px] font-bold">
                        Grosir
                      </span>
                    )}
                    {item.authorization && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[11px] font-bold">
                        Otorisasi
                      </span>
                    )}
                    {lineDiscount > 0 && (
                      <span className="text-rose-600 font-semibold">-{formatIDR(lineDiscount)}</span>
                    )}
                  </div>
                </div>
                <div className="text-right font-mono text-sm font-bold text-slate-950 tabular-nums shrink-0 pt-0.5">
                  {formatIDR(lineNet)}
                </div>
              </div>

              {item.note && (
                <div className="mt-1.5 text-[11px] text-slate-600 bg-slate-100 px-2 py-1 rounded break-words whitespace-normal">
                  Catatan: {item.note}
                </div>
              )}

              <div className="mt-2.5 flex items-center justify-between gap-2">
                <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onUpdateQty(idx, -1)
                    }}
                    className="w-9 h-9 flex items-center justify-center text-slate-700 active:bg-slate-100"
                    aria-label="Kurangi jumlah"
                  >
                    <Minus className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onEditItem(idx)
                    }}
                    className="min-w-[40px] h-9 px-2 font-mono text-xs font-bold text-slate-900 tabular-nums"
                  >
                    {item.quantity}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onUpdateQty(idx, 1)
                    }}
                    className="w-9 h-9 flex items-center justify-center text-slate-700 active:bg-slate-100"
                    aria-label="Tambah jumlah"
                  >
                    <Plus className="w-4 h-4" />
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onEditItem(idx)
                    }}
                    className="h-9 px-3 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onRemoveItem(idx)
                    }}
                    className="h-9 w-9 rounded-lg border border-rose-200 bg-rose-50 text-rose-600 flex items-center justify-center"
                    aria-label="Hapus baris"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
