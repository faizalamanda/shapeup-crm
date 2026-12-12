"use client"

import { useState } from 'react'
import Link from 'next/link'
import {
  BusinessTaxRate,
  PurchaseTaxCalculationResult,
  TaxMode,
  TaxType
} from '@/lib/taxEngine'

interface PurchaseTaxControlsProps {
  businessId: string
  availableTaxes: BusinessTaxRate[]
  selectedTaxIds: string[]
  taxMode: TaxMode
  taxCreditable: boolean
  taxCalc: PurchaseTaxCalculationResult
  contextLabel?: 'Pembelian' | 'Pengeluaran'
  disabled?: boolean
  defaultExpanded?: boolean
  onChangeSelectedTaxIds: (ids: string[]) => void
  onChangeTaxMode: (mode: TaxMode) => void
  onChangeTaxCreditable: (creditable: boolean) => void
  onTaxCreated: (newTax: BusinessTaxRate) => void
}

const formatIDR = (value: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(Number(value) || 0)

export function PurchaseTaxControls({
  businessId,
  availableTaxes,
  selectedTaxIds,
  taxMode,
  taxCreditable,
  taxCalc,
  contextLabel = 'Pembelian',
  disabled = false,
  defaultExpanded = false,
  onChangeSelectedTaxIds,
  onChangeTaxMode,
  onChangeTaxCreditable,
  onTaxCreated
}: PurchaseTaxControlsProps) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [showQuickAdd, setShowQuickAdd] = useState(false)
  const [newName, setNewName] = useState('')
  const [newRate, setNewRate] = useState('11')
  const [newType, setNewType] = useState<TaxType>('sales_tax')
  const [creating, setCreating] = useState(false)
  const [createErr, setCreateErr] = useState('')

  const selectedSet = new Set(selectedTaxIds)
  const visibleTaxes = (availableTaxes || []).filter(
    t => (t.is_active !== false && t.applies_to !== 'sales') || selectedSet.has(t.id)
  )

  // Keep UI completely hidden if business disabled all tax rates and none is selected
  if (visibleTaxes.length === 0 && selectedTaxIds.length === 0) {
    return null
  }

  const isPanelVisible = expanded || selectedTaxIds.length > 0
  const hasSalesTaxSelected = visibleTaxes.some(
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
    if (!businessId || creating || disabled) return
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
        throw new Error(json?.error || 'Gagal membuat tarif pajak')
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

  if (!isPanelVisible) {
    return (
      <div className="flex items-center justify-between bg-slate-50/70 border border-dashed border-slate-200 rounded-lg px-3 py-2">
        <span className="text-[11px] font-semibold text-slate-500">
          Tanpa pajak (non-PKP / nota biasa)
        </span>
        <button
          type="button"
          disabled={disabled}
          onClick={() => setExpanded(true)}
          className="text-[11px] font-bold text-blue-600 hover:text-blue-700 uppercase tracking-wider cursor-pointer disabled:opacity-50"
        >
          + Tambah Pajak / Faktur (Opsional)
        </button>
      </div>
    )
  }

  return (
    <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-black uppercase tracking-wider text-slate-600">
            🏛️ Pajak {contextLabel} (Opsional)
          </span>
          <Link
            href="/settings/taxes"
            className="text-[10px] font-bold text-blue-600 hover:underline"
          >
            Atur Tarif
          </Link>
        </div>
        <div className="flex items-center gap-2">
          {!disabled && (
            <button
              type="button"
              onClick={() => setShowQuickAdd(prev => !prev)}
              className="text-[10px] font-bold text-blue-600 hover:underline cursor-pointer"
            >
              {showQuickAdd ? 'Tutup Form Tarif' : '+ Tarif Baru'}
            </button>
          )}
          {!disabled && selectedTaxIds.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onChangeSelectedTaxIds([])
                setExpanded(false)
              }}
              className="text-[10px] font-bold text-slate-400 hover:text-rose-600 cursor-pointer"
            >
              Reset
            </button>
          )}
          {!disabled && selectedTaxIds.length === 0 && (
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="text-[10px] font-bold text-slate-400 hover:text-slate-600 cursor-pointer"
            >
              Sembunyikan
            </button>
          )}
        </div>
      </div>

      {/* Tax Toggle Chips */}
      <div className="flex flex-wrap gap-1.5">
        {visibleTaxes.map(tax => {
          const active = selectedSet.has(tax.id)
          const isWithholding = tax.tax_type === 'withholding_tax'
          return (
            <button
              key={tax.id}
              type="button"
              disabled={disabled}
              onClick={() => toggleTax(tax.id)}
              className={`px-2.5 py-1 rounded-md text-[11px] font-bold border transition-all cursor-pointer disabled:opacity-50 ${
                active
                  ? isWithholding
                    ? 'bg-amber-50 border-amber-500 text-amber-800'
                    : 'bg-blue-600 border-blue-600 text-white'
                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100'
              }`}
            >
              {active ? '✓ ' : ''}
              {tax.name}
              <span className="ml-1 opacity-80">
                ({isWithholding ? `Potong -${tax.rate}%` : `+${tax.rate}%`})
              </span>
            </button>
          )
        })}
      </div>

      {/* Inline Quick Create Tax Rate */}
      {showQuickAdd && !disabled && (
        <div className="bg-white border border-slate-200 rounded-lg p-2.5 space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              type="text"
              placeholder="Nama (mis: PPh 4(2))"
              value={newName}
              onChange={e => setNewName(e.target.value)}
              className="px-2.5 py-1.5 text-xs border border-slate-200 rounded bg-white outline-none focus:border-blue-500"
            />
            <div className="flex items-center border border-slate-200 rounded bg-white px-2">
              <input
                type="number"
                min="0"
                max="100"
                step="0.1"
                value={newRate}
                onChange={e => setNewRate(e.target.value)}
                className="w-full py-1.5 text-xs outline-none"
              />
              <span className="text-xs font-bold text-slate-400">%</span>
            </div>
            <select
              value={newType}
              onChange={e => setNewType(e.target.value as TaxType)}
              className="px-2 py-1.5 text-xs border border-slate-200 rounded bg-white outline-none focus:border-blue-500"
            >
              <option value="sales_tax">PPN / Pajak Masukan (+)</option>
              <option value="withholding_tax">PPh Potong Vendor (-)</option>
            </select>
          </div>
          {createErr && <p className="text-[11px] font-semibold text-rose-600">{createErr}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowQuickAdd(false)}
              className="px-2.5 py-1 text-[11px] font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              Batal
            </button>
            <button
              type="button"
              disabled={creating}
              onClick={handleQuickCreate}
              className="px-3 py-1 bg-blue-600 text-white rounded text-[11px] font-bold hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
            >
              {creating ? 'Menyimpan...' : 'Simpan & Pilih'}
            </button>
          </div>
        </div>
      )}

      {/* Mode & PKP Creditable Options when sales_tax selected */}
      {hasSalesTaxSelected && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
          <div className="bg-white border border-slate-200 rounded-lg p-2.5 space-y-1.5">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Cara Hitung Harga
            </span>
            <div className="inline-flex w-full rounded-md border border-slate-200 overflow-hidden bg-slate-50">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChangeTaxMode('exclusive')}
                className={`flex-1 py-1 text-[10px] font-bold cursor-pointer disabled:opacity-50 ${
                  taxMode === 'exclusive'
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-600 hover:bg-white'
                }`}
              >
                Eksklusif (+Pajak)
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChangeTaxMode('inclusive')}
                className={`flex-1 py-1 text-[10px] font-bold cursor-pointer disabled:opacity-50 ${
                  taxMode === 'inclusive'
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-600 hover:bg-white'
                }`}
              >
                Inklusif (Termasuk)
              </button>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-2.5 space-y-1.5">
            <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Perlakuan PPN Masukan
            </span>
            <div className="inline-flex w-full rounded-md border border-slate-200 overflow-hidden bg-slate-50">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChangeTaxCreditable(true)}
                className={`flex-1 py-1 text-[10px] font-bold cursor-pointer disabled:opacity-50 ${
                  taxCreditable
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-600 hover:bg-white'
                }`}
              >
                PKP (Dikreditkan)
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChangeTaxCreditable(false)}
                className={`flex-1 py-1 text-[10px] font-bold cursor-pointer disabled:opacity-50 ${
                  !taxCreditable
                    ? 'bg-amber-600 text-white'
                    : 'text-slate-600 hover:bg-white'
                }`}
              >
                Non-PKP (Ke Biaya)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Breakdown Preview */}
      {selectedTaxIds.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-[11px] space-y-1">
          <div className="flex justify-between text-slate-500 font-semibold">
            <span>DPP (Nilai Murni Sebelum Pajak):</span>
            <span className="text-slate-800 font-bold">{formatIDR(taxCalc.dppAmount)}</span>
          </div>
          {taxCalc.taxLines.map((line, i) => (
            <div
              key={`${line.tax_id || line.name}-${i}`}
              className={`flex justify-between font-semibold ${
                line.tax_type === 'withholding_tax' ? 'text-amber-700' : 'text-blue-700'
              }`}
            >
              <span>
                {line.tax_type === 'withholding_tax'
                  ? `− ${line.name} (${line.rate}% → Hutang Pajak 201200):`
                  : `+ ${line.name} (${line.rate}% → ${line.is_creditable ? '105100 Pajak Dimuka' : 'Masuk HPP/Beban'}):`}
              </span>
              <span className="font-bold">
                {line.tax_type === 'withholding_tax' ? `-${formatIDR(line.tax_amount)}` : `+${formatIDR(line.tax_amount)}`}
              </span>
            </div>
          ))}
          {taxCalc.otherFees > 0 && (
            <div className="flex justify-between text-slate-500 font-semibold">
              <span>+ Ongkir / Biaya Lainnya:</span>
              <span className="text-slate-800 font-bold">+{formatIDR(taxCalc.otherFees)}</span>
            </div>
          )}
          <div className="flex justify-between border-t border-slate-100 pt-1 font-black text-slate-900">
            <span>Net Tagihan ke {contextLabel === 'Pembelian' ? 'Pemasok' : 'Vendor'}:</span>
            <span>{formatIDR(taxCalc.grandTotal)}</span>
          </div>
          {taxCalc.rawGrandTotalBeforeClamp < 0 && (
            <p className="text-[10px] font-bold text-rose-600 pt-0.5">
              ⚠️ Potongan pajak melebihi total tagihan.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

