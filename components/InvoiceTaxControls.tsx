"use client"

import { useState } from 'react'
import {
  BusinessTaxRate,
  InvoiceTaxCalculationResult,
  TaxMode,
  TaxType
} from '@/lib/taxEngine'

interface InvoiceTaxControlsProps {
  businessId: string
  availableTaxes: BusinessTaxRate[]
  selectedTaxIds: string[]
  taxMode: TaxMode
  taxCalc: InvoiceTaxCalculationResult
  disabled?: boolean
  onChangeSelectedTaxIds: (ids: string[]) => void
  onChangeTaxMode: (mode: TaxMode) => void
  onTaxCreated: (newTax: BusinessTaxRate) => void
  onClearAndHide?: () => void
}

const formatIDR = (value: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(value)

export function InvoiceTaxControls({
  businessId,
  availableTaxes,
  selectedTaxIds,
  taxMode,
  taxCalc,
  disabled = false,
  onChangeSelectedTaxIds,
  onChangeTaxMode,
  onTaxCreated,
  onClearAndHide
}: InvoiceTaxControlsProps) {
  const [showQuickAdd, setShowQuickAdd] = useState(false)
  const [newName, setNewName] = useState('')
  const [newRate, setNewRate] = useState('11')
  const [newType, setNewType] = useState<TaxType>('sales_tax')
  const [creating, setCreating] = useState(false)
  const [createErr, setCreateErr] = useState('')

  const selectedSet = new Set(selectedTaxIds)
  const visibleTaxes = (availableTaxes || []).filter(
    t => (t.is_active !== false && t.applies_to !== 'purchase') || selectedSet.has(t.id)
  )

  const selectedSalesTaxSelected = visibleTaxes.some(
    t => selectedSet.has(t.id) && t.tax_type === 'sales_tax'
  )

  const toggleTax = (taxId: string) => {
    if (disabled) return
    if (selectedSet.has(taxId)) {
      onChangeSelectedTaxIds(selectedTaxIds.filter(id => id !== taxId))
    } else {
      onChangeSelectedTaxIds([...selectedTaxIds, taxId])
    }
  }

  const handleQuickCreate = async () => {
    if (!businessId || creating) return
    const cleanName = newName.trim()
    const numRate = Number(newRate)
    if (!cleanName) {
      setCreateErr('Nama pajak wajib diisi.')
      return
    }
    if (!Number.isFinite(numRate) || numRate < 0 || numRate > 100) {
      setCreateErr('Tarif harus 0% - 100%.')
      return
    }

    setCreating(true)
    setCreateErr('')
    try {
      const res = await fetch('/api/taxes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: businessId,
          name: cleanName,
          short_code: cleanName.slice(0, 12),
          rate: numRate,
          tax_type: newType,
          is_active: true
        })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success || !json?.tax) {
        throw new Error(json?.error || 'Gagal membuat pajak')
      }

      onTaxCreated(json.tax as BusinessTaxRate)
      onChangeSelectedTaxIds([...selectedTaxIds, json.tax.id])
      setNewName('')
      setNewRate('11')
      setNewType('sales_tax')
      setShowQuickAdd(false)
    } catch (err: any) {
      setCreateErr(err.message || 'Gagal menambah pajak')
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="py-2.5 space-y-2.5">
      {/* Header + Quick Add + Close */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-bold text-[#55554F] uppercase tracking-wider">
          Pajak Invoice
        </span>
        {!disabled && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setCreateErr('')
                setShowQuickAdd(prev => !prev)
              }}
              className="text-[10px] font-bold text-blue-600 hover:text-blue-700 cursor-pointer"
            >
              {showQuickAdd ? 'Tutup Form' : '+ Buat Pajak Baru'}
            </button>
            {onClearAndHide && (
              <button
                type="button"
                onClick={onClearAndHide}
                className="text-gray-400 hover:text-rose-500 text-xs font-bold cursor-pointer"
                title="Hapus & sembunyikan pajak"
              >
                ✕
              </button>
            )}
          </div>
        )}
      </div>

      {/* Selectable Tax Chips */}
      <div className="flex flex-wrap gap-1.5">
        {visibleTaxes.length === 0 ? (
          <span className="text-[11px] text-[#8C8C82] italic">
            Belum ada tarif pajak aktif. Klik &ldquo;+ Buat Pajak Baru&rdquo;.
          </span>
        ) : (
          visibleTaxes.map(tax => {
            const active = selectedSet.has(tax.id)
            const isWithholding = tax.tax_type === 'withholding_tax'
            return (
              <button
                key={tax.id}
                type="button"
                disabled={disabled}
                onClick={() => toggleTax(tax.id)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition flex items-center gap-1 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                  active
                    ? isWithholding
                      ? 'bg-amber-50 border-amber-400 text-amber-800'
                      : 'bg-blue-50 border-blue-500 text-blue-700'
                    : 'bg-white border-[#EBEBEA] text-[#6B6B63] hover:bg-[#F7F7F5]'
                }`}
              >
                <span>{active ? '✓' : '+'}</span>
                <span>{tax.name}</span>
              </button>
            )
          })
        )}
      </div>

      {/* Inline Quick-Create Wave Style */}
      {showQuickAdd && !disabled && (
        <div className="p-2.5 bg-[#F9F9F8] border border-[#E2E2DC] rounded-xl space-y-2">
          <div className="grid grid-cols-12 gap-1.5">
            <input
              type="text"
              placeholder="Nama (mis. PPN 11%)"
              value={newName}
              onChange={e => setNewName(e.target.value)}
              className="col-span-6 px-2 py-1.5 text-[11px] rounded-lg border border-[#E2E2DC] bg-white focus:outline-none"
            />
            <input
              type="number"
              step="0.01"
              min="0"
              max="100"
              placeholder="%"
              value={newRate}
              onChange={e => setNewRate(e.target.value)}
              className="col-span-3 px-2 py-1.5 text-[11px] rounded-lg border border-[#E2E2DC] bg-white focus:outline-none text-right"
            />
            <select
              value={newType}
              onChange={e => setNewType(e.target.value as TaxType)}
              className="col-span-3 px-1.5 py-1.5 text-[10px] font-semibold rounded-lg border border-[#E2E2DC] bg-white focus:outline-none"
            >
              <option value="sales_tax">+ Tagih</option>
              <option value="withholding_tax">− Potong</option>
            </select>
          </div>
          {createErr && <div className="text-[10px] text-rose-600 font-semibold">{createErr}</div>}
          <div className="flex justify-end">
            <button
              type="button"
              disabled={creating}
              onClick={handleQuickCreate}
              className="px-3 py-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-[10px] font-bold rounded-lg cursor-pointer"
            >
              {creating ? 'Menyimpan...' : 'Simpan & Pasang'}
            </button>
          </div>
        </div>
      )}

      {/* Human-Friendly Inclusive vs Exclusive Mode Selector */}
      {selectedSalesTaxSelected && (
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChangeTaxMode('exclusive')}
            className={`px-2 py-1.5 rounded-lg text-[10px] font-bold border text-center transition cursor-pointer disabled:opacity-60 ${
              taxMode === 'exclusive'
                ? 'bg-slate-800 border-slate-800 text-white'
                : 'bg-white border-[#EBEBEA] text-[#6B6B63] hover:bg-[#F7F7F5]'
            }`}
          >
            Belum termasuk pajak (+pajak)
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChangeTaxMode('inclusive')}
            className={`px-2 py-1.5 rounded-lg text-[10px] font-bold border text-center transition cursor-pointer disabled:opacity-60 ${
              taxMode === 'inclusive'
                ? 'bg-slate-800 border-slate-800 text-white'
                : 'bg-white border-[#EBEBEA] text-[#6B6B63] hover:bg-[#F7F7F5]'
            }`}
          >
            Sudah termasuk pajak (inklusif)
          </button>
        </div>
      )}

      {/* Live Tax Breakdown Rows */}
      {taxCalc.taxLines.length > 0 && (() => {
        const customRatioLine = taxCalc.taxLines.find(
          l => typeof l.dpp_ratio === 'number' && l.dpp_ratio > 0 && l.dpp_ratio < 0.9999
        )
        const showDppRow =
          (taxCalc.isInclusive && taxCalc.salesTaxTotal > 0) || Boolean(customRatioLine)
        const primaryDpp = customRatioLine ? customRatioLine.taxable_amount : taxCalc.netRevenueSubtotal
        const dppLabelSuffix = customRatioLine
          ? Math.abs((customRatioLine.dpp_ratio ?? 1) - 11 / 12) < 0.001
            ? ' (11/12)'
            : ` (${Math.round((customRatioLine.dpp_ratio ?? 1) * 1000) / 10}%)`
          : ''

        return (
          <div className="space-y-1.5 pt-1 text-xs">
            {showDppRow && primaryDpp > 0 && (
              <div className="flex justify-between text-[#6B6B63]">
                <span>DPP (Dasar Pengenaan Pajak){dppLabelSuffix}</span>
                <span className="font-semibold text-[#1C1C1A]">
                  {formatIDR(primaryDpp)}
                </span>
              </div>
            )}

          {taxCalc.taxLines.map((line, idx) => {
            const isWithholding = line.tax_type === 'withholding_tax'
            return (
              <div
                key={`${line.tax_id || line.name}-${idx}`}
                className={`flex justify-between ${
                  isWithholding ? 'text-amber-700' : 'text-[#6B6B63]'
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <span>{isWithholding ? `${line.name} (Potong)` : line.name}</span>
                  {!isWithholding && line.is_inclusive && (
                    <span className="text-[9px] px-1.5 py-0.5 bg-purple-50 text-purple-700 border border-purple-200 rounded font-bold">
                      Inklusif
                    </span>
                  )}
                </span>
                <span className={`font-bold ${isWithholding ? 'text-amber-700' : 'text-[#1C1C1A]'}`}>
                  {isWithholding
                    ? `-${formatIDR(line.tax_amount)}`
                    : line.is_inclusive
                    ? formatIDR(line.tax_amount)
                    : `+${formatIDR(line.tax_amount)}`}
                </span>
              </div>
            )
          })}
          </div>
        )
      })()}
    </div>
  )
}

