"use client"

import React, { useState, useMemo, useEffect } from 'react'
import * as XLSX from 'xlsx'
import { StockReportItem, StockMove, InventoryReportMetrics } from '../types'
import { calculateValuation } from '../inventoryHelper'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { downloadWorkbook } from '@/lib/fileExporter'
import type { ProductValuationDetail, ValuationMethod } from '@/lib/costing'

interface ValuationTabProps {
  stockItems: StockReportItem[]
  moves: StockMove[]
  loading: boolean
  metrics?: InventoryReportMetrics | null
  businessId?: string | null
}

type ViewMode = 'ledger' | 'simulation'
type LedgerMethodFilter = 'ALL' | ValuationMethod

type LedgerSortField =
  | 'productName'
  | 'valuationMethod'
  | 'onHandQty'
  | 'unitCost'
  | 'totalValue'

type SimSortField =
  | 'productName'
  | 'qtyOnHand'
  | 'standardCost'
  | 'unitCostCalculated'
  | 'totalValueCalculated'
  | 'varianceVsStandard'

const formatCurrency = (val: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(Math.round(val || 0))

const formatQty = (val: number) =>
  new Intl.NumberFormat('id-ID', { maximumFractionDigits: 2 }).format(Number(val || 0))

const formatDateShort = (iso?: string | null) => {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' })
}

function MethodBadge({ method }: { method: ValuationMethod }) {
  if (method === 'FIFO') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-emerald-50/80 text-emerald-700 border border-emerald-200/70">
        FIFO
      </span>
    )
  }
  if (method === 'LIFO') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-amber-50/80 text-amber-800 border border-amber-200/70">
        LIFO
      </span>
    )
  }
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-[#F3F3EF] text-[#575750] border border-[#E2E2DC]">
      AVERAGE
    </span>
  )
}

export default function ValuationTab({ stockItems, moves, loading, metrics, businessId }: ValuationTabProps) {
  // Primary mode: Active GL Valuation (default) vs Comparison Simulation
  const [viewMode, setViewMode] = useState<ViewMode>('ledger')

  // Ledger mode state
  const [methodFilter, setMethodFilter] = useState<LedgerMethodFilter>('ALL')
  const [ledgerSortField, setLedgerSortField] = useState<LedgerSortField>('totalValue')
  const [ledgerSortOrder, setLedgerSortOrder] = useState<'asc' | 'desc'>('desc')

  // Simulation mode state (preserves existing 4-method comparison)
  const [selectedSimMethod, setSelectedSimMethod] = useState<'FIFO' | 'LIFO' | 'AVCO' | 'STANDARD'>('FIFO')
  const [simSortField, setSimSortField] = useState<SimSortField>('totalValueCalculated')
  const [simSortOrder, setSimSortOrder] = useState<'asc' | 'desc'>('desc')

  // On-demand Layer Drill-Down modal state (Unconditional Hooks Invariant)
  const [inspectProduct, setInspectProduct] = useState<StockReportItem | null>(null)
  const [inspectVariantId, setInspectVariantId] = useState<string>('')
  const [layerDetail, setLayerDetail] = useState<ProductValuationDetail | null>(null)
  const [layerLoading, setLayerLoading] = useState(false)
  const [layerError, setLayerError] = useState<string | null>(null)
  const [layerRetryTick, setLayerRetryTick] = useState(0)

  // Fetch authoritative layer breakdown on-demand when modal opens (Rule #17 business_id scope)
  useEffect(() => {
    if (!inspectProduct) {
      setLayerDetail(null)
      setLayerError(null)
      return
    }

    let cancelled = false
    const fetchLayers = async () => {
      setLayerLoading(true)
      setLayerError(null)
      try {
        const params = new URLSearchParams()
        if (inspectVariantId) params.set('variant_id', inspectVariantId)
        if (businessId) params.set('business_id', businessId)
        const qs = params.toString() ? `?${params.toString()}` : ''
        const res = await fetch(
          `/api/products/${encodeURIComponent(inspectProduct.productId)}/valuation${qs}`,
          businessId ? { headers: { 'x-business-id': businessId } } : undefined
        )
        const json = await res.json().catch(() => null)
        const resolvedDetail: ProductValuationDetail | null = json?.valuation || json?.data || null
        if (!cancelled) {
          if (!res.ok || !resolvedDetail) {
            setLayerError(json?.error || 'Gagal memuat rincian layer persediaan. Silakan coba lagi.')
            setLayerDetail(null)
          } else {
            setLayerDetail(resolvedDetail)
          }
        }
      } catch (err: any) {
        if (!cancelled) {
          const rawMsg = String(err?.message || '')
          const friendly =
            rawMsg.toLowerCase().includes('failed to fetch') || rawMsg.toLowerCase().includes('network')
              ? 'Koneksi internet terputus. Periksa jaringan Anda lalu klik Coba Lagi.'
              : rawMsg || 'Gagal menghubungi server. Silakan coba lagi.'
          setLayerError(friendly)
          setLayerDetail(null)
        }
      } finally {
        if (!cancelled) setLayerLoading(false)
      }
    }

    fetchLayers()
    return () => {
      cancelled = true
    }
  }, [inspectProduct, inspectVariantId, businessId, layerRetryTick])

  // Active Ledger Summary Metrics
  const ledgerSummary = useMemo(() => {
    let totalLedgerValue = 0
    let totalQty = 0
    let countAverage = 0
    let countFifo = 0
    let countLifo = 0

    for (const item of stockItems) {
      const m: ValuationMethod = item.valuationMethod || 'AVERAGE'
      totalLedgerValue += Number(item.totalValue || 0)
      totalQty += Number(item.onHandQty || 0)
      if (m === 'FIFO') countFifo++
      else if (m === 'LIFO') countLifo++
      else countAverage++
    }

    return {
      totalLedgerValue,
      totalQty,
      totalSku: stockItems.length,
      countAverage,
      countFifo,
      countLifo
    }
  }, [stockItems])

  const sortedLedgerItems = useMemo(() => {
    const filtered = methodFilter === 'ALL'
      ? stockItems
      : stockItems.filter(it => (it.valuationMethod || 'AVERAGE') === methodFilter)

    return [...filtered].sort((a, b) => {
      if (ledgerSortField === 'productName') {
        const va = (a.productName || '').toLowerCase()
        const vb = (b.productName || '').toLowerCase()
        return ledgerSortOrder === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va)
      }
      if (ledgerSortField === 'valuationMethod') {
        const va = a.valuationMethod || 'AVERAGE'
        const vb = b.valuationMethod || 'AVERAGE'
        return ledgerSortOrder === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va)
      }
      const va = Number(a[ledgerSortField] || 0)
      const vb = Number(b[ledgerSortField] || 0)
      return ledgerSortOrder === 'asc' ? va - vb : vb - va
    })
  }, [stockItems, methodFilter, ledgerSortField, ledgerSortOrder])

  // Simulation Mode Calculations (computed only when user switches to Simulation tab)
  const allValuations = useMemo(() => {
    if (viewMode !== 'simulation') return null
    return {
      fifo: calculateValuation('FIFO', stockItems, moves),
      lifo: calculateValuation('LIFO', stockItems, moves),
      avco: calculateValuation('AVCO', stockItems, moves),
      standard: calculateValuation('STANDARD', stockItems, moves)
    }
  }, [viewMode, stockItems, moves])

  const simResult = allValuations
    ? allValuations[selectedSimMethod.toLowerCase() as 'fifo' | 'lifo' | 'avco' | 'standard']
    : null

  const sortedSimBreakdown = useMemo(() => {
    if (!simResult) return []
    return [...simResult.itemBreakdown].sort((a, b) => {
      let valA: any = a[simSortField]
      let valB: any = b[simSortField]
      if (typeof valA === 'string') {
        valA = valA.toLowerCase()
        valB = (valB || '').toString().toLowerCase()
        return simSortOrder === 'asc' ? valA.localeCompare(valB) : valB.localeCompare(valA)
      }
      return simSortOrder === 'asc' ? Number(valA || 0) - Number(valB || 0) : Number(valB || 0) - Number(valA || 0)
    })
  }, [simResult, simSortField, simSortOrder])

  const handleLedgerSort = (field: LedgerSortField) => {
    if (ledgerSortField === field) {
      setLedgerSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'))
    } else {
      setLedgerSortField(field)
      setLedgerSortOrder(field === 'productName' ? 'asc' : 'desc')
    }
  }

  const handleSimSort = (field: SimSortField) => {
    if (simSortField === field) {
      setSimSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'))
    } else {
      setSimSortField(field)
      setSimSortOrder(field === 'productName' ? 'asc' : 'desc')
    }
  }

  const openLayerInspector = (item: StockReportItem) => {
    setInspectProduct(item)
    setInspectVariantId(item.variants && item.variants.length > 0 ? item.variants[0].id : '')
  }

  const handleExportLedgerExcel = async () => {
    const rows = sortedLedgerItems.map(item => ({
      'Nama Produk': item.productName,
      SKU: item.sku || '',
      Kategori: item.categoryName || '',
      'Metode HPP': item.valuationMethod || 'AVERAGE',
      'Stok Fisik': Number(item.onHandQty || 0),
      Satuan: item.unit || 'Pcs',
      'HPP Buku (Rp)': Math.round(Number(item.unitCost || 0)),
      'Harga Beli Terakhir (Rp)': item.lastPurchaseCost !== null && item.lastPurchaseCost !== undefined
        ? Math.round(Number(item.lastPurchaseCost))
        : '',
      'Total Nilai Persediaan (Rp)': Math.round(Number(item.totalValue || 0))
    }))

    const ws = XLSX.utils.json_to_sheet(rows)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Valuasi Buku Besar')
    const today = new Date().toISOString().slice(0, 10)
    await downloadWorkbook(wb, `valuasi-persediaan-${today}.xlsx`)
  }

  const handleExportProductLayersExcel = async () => {
    if (!inspectProduct || !layerDetail) return
    const rows = (layerDetail.active_layers || []).map((layer, idx) => ({
      Urutan: idx + 1,
      'Tanggal Masuk': formatDateShort(layer.received_at),
      Referensi: layer.reference || layer.source_type,
      Sumber: layer.source_type,
      'Qty Awal': Number(layer.qty_initial || 0),
      'Sisa Qty': Number(layer.qty_remaining || 0),
      'Harga Modal / Unit (Rp)': Math.round(Number(layer.unit_cost || 0)),
      'Nilai Sisa (Rp)': Math.round(Number(layer.total_value || 0))
    }))

    const ws = XLSX.utils.json_to_sheet(rows.length > 0 ? rows : [{ Keterangan: 'Belum ada layer aktif' }])
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Rincian Layer')
    const safeSku = (inspectProduct.sku || inspectProduct.productName || 'produk').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)
    await downloadWorkbook(wb, `layer-${layerDetail.valuation_method.toLowerCase()}-${safeSku}.xlsx`)
  }

  const renderSortIcon = (active: boolean, order: 'asc' | 'desc') => {
    if (!active) return <span className="ml-1 text-[#B8B8B0]">↕</span>
    return <span className="ml-1 text-blue-600">{order === 'asc' ? '↑' : '↓'}</span>
  }

  return (
    <div className="space-y-5 min-w-0">
      {/* Top Toolbar: Calm Segmented Mode Switcher + Export CTA */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center p-1 rounded-lg bg-[#F2F2EE] border border-[#E2E2DC]">
          <button
            type="button"
            onClick={() => setViewMode('ledger')}
            className={`px-3.5 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer ${
              viewMode === 'ledger'
                ? 'bg-white text-[#1C1C1A] shadow-2xs border border-[#E2E2DC]/80'
                : 'text-[#6B6B63] hover:text-[#1C1C1A]'
            }`}
          >
            Buku Besar Aktif
          </button>
          <button
            type="button"
            onClick={() => setViewMode('simulation')}
            className={`px-3.5 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer ${
              viewMode === 'simulation'
                ? 'bg-white text-[#1C1C1A] shadow-2xs border border-[#E2E2DC]/80'
                : 'text-[#6B6B63] hover:text-[#1C1C1A]'
            }`}
          >
            Simulasi Perbandingan
          </button>
        </div>

        {viewMode === 'ledger' && (
          <button
            type="button"
            onClick={handleExportLedgerExcel}
            disabled={loading || sortedLedgerItems.length === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-white border border-[#E2E2DC] text-[#1C1C1A] hover:bg-[#F7F7F5] disabled:opacity-50 transition-colors cursor-pointer"
          >
            <svg className="w-3.5 h-3.5 text-[#6B6B63]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" x2="12" y1="15" y2="3" />
            </svg>
            Export Excel
          </button>
        )}
      </div>

      {/* ===================================================================== */}
      {/* MODE 1: BUKU BESAR AKTIF (100% Sesuai Neraca Akun 102000)              */}
      {/* ===================================================================== */}
      {viewMode === 'ledger' && (
        <>
          {/* 60-30-10 KPI Strip (page-layout-ux compliant: sm:grid-cols-2 xl:grid-cols-4) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <div className="bg-white border border-[#E2E2DC] rounded-xl p-4 min-w-0 overflow-hidden">
              <div className="text-[11px] font-medium text-[#6B6B63]">Total Nilai Buku Persediaan</div>
              <div
                className="text-lg xl:text-xl font-semibold text-[#1C1C1A] tabular-nums truncate mt-1.5"
                title={formatCurrency(metrics ? metrics.totalValuation : ledgerSummary.totalLedgerValue)}
              >
                {formatCurrency(metrics ? metrics.totalValuation : ledgerSummary.totalLedgerValue)}
              </div>
              <div className="text-[11px] text-[#82827A] mt-1">Sinkron dengan akun Neraca 102000</div>
            </div>

            <div className="bg-white border border-[#E2E2DC] rounded-xl p-4 min-w-0 overflow-hidden">
              <div className="text-[11px] font-medium text-[#6B6B63]">Total Unit Fisik</div>
              <div className="text-lg xl:text-xl font-semibold text-[#1C1C1A] tabular-nums truncate mt-1.5">
                {formatQty(metrics ? metrics.totalStockQty : ledgerSummary.totalQty)}
              </div>
              <div className="text-[11px] text-[#82827A] mt-1">
                {metrics ? metrics.totalProducts : ledgerSummary.totalSku} SKU aktif dinilai
              </div>
            </div>

            <div className="bg-white border border-[#E2E2DC] rounded-xl p-4 min-w-0 overflow-hidden">
              <div className="text-[11px] font-medium text-[#6B6B63]">Komposisi Metode HPP</div>
              <div className="flex flex-wrap items-center gap-2 mt-2">
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-[#F3F3EF] text-[#575750] border border-[#E2E2DC] tabular-nums">
                  AVG {ledgerSummary.countAverage}
                </span>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-emerald-50/80 text-emerald-700 border border-emerald-200/70 tabular-nums">
                  FIFO {ledgerSummary.countFifo}
                </span>
                {ledgerSummary.countLifo > 0 && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-amber-50/80 text-amber-800 border border-amber-200/70 tabular-nums">
                    LIFO {ledgerSummary.countLifo}
                  </span>
                )}
              </div>
              <div className="text-[11px] text-[#82827A] mt-1.5">
                {metrics && metrics.totalProducts > stockItems.length
                  ? `Pada ${stockItems.length} SKU halaman ini`
                  : 'Per produk sesuai pengaturan'}
              </div>
            </div>

            <div className="bg-white border border-[#E2E2DC] rounded-xl p-4 min-w-0 overflow-hidden">
              <div className="text-[11px] font-medium text-[#6B6B63]">Filter Metode</div>
              <div className="flex flex-wrap gap-1.5 mt-2">
                {(['ALL', 'AVERAGE', 'FIFO', 'LIFO'] as LedgerMethodFilter[]).map(m => {
                  const active = methodFilter === m
                  return (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setMethodFilter(m)}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                        active
                          ? 'bg-blue-600 text-white'
                          : 'bg-[#F7F7F5] text-[#6B6B63] hover:text-[#1C1C1A] border border-[#E2E2DC]'
                      }`}
                    >
                      {m === 'ALL' ? 'Semua' : m}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          {/* Subtle Non-PSAK Tax Note only if active LIFO products exist */}
          {ledgerSummary.countLifo > 0 && (
            <div className="bg-white border border-[#E2E2DC] border-l-2 border-l-amber-500 rounded-lg px-4 py-2.5 text-xs text-[#575750] leading-relaxed">
              <span className="font-medium text-[#1C1C1A]">Catatan Pelaporan Pajak:</span> Terdapat{' '}
              <span className="font-medium tabular-nums">{ledgerSummary.countLifo}</span> produk bermetode{' '}
              <span className="font-medium">LIFO</span>. Metode LIFO ditujukan untuk analisa internal dan tidak diakui untuk pelaporan SPT/PSAK 202 di Indonesia.
            </div>
          )}

          {/* Active Ledger Table */}
          <div className="bg-white border border-[#E2E2DC] rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E2E2DC] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-[14px] font-semibold text-[#1C1C1A] tracking-[-0.01em]">
                  Rincian Valuasi Persediaan ({sortedLedgerItems.length}
                  {metrics && metrics.totalProducts > sortedLedgerItems.length && methodFilter === 'ALL'
                    ? ` dari ${metrics.totalProducts}`
                    : ''}{' '}
                  SKU)
                </h3>
                <p className="text-xs text-[#6B6B63] mt-0.5">
                  Klik <span className="font-medium text-[#1C1C1A]">Rincian Layer</span> pada produk FIFO/LIFO untuk melihat tumpukan harga beli aktif.
                </p>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12.5px] text-[#2D2D2A]">
                <thead className="bg-[#F7F7F5] text-[#6B6B63] text-[11px] font-medium border-b border-[#E2E2DC]">
                  <tr>
                    <th
                      onClick={() => handleLedgerSort('productName')}
                      className="py-3 px-5 cursor-pointer hover:text-[#1C1C1A] transition-colors select-none"
                    >
                      Nama Produk & SKU {renderSortIcon(ledgerSortField === 'productName', ledgerSortOrder)}
                    </th>
                    <th
                      onClick={() => handleLedgerSort('valuationMethod')}
                      className="py-3 px-4 cursor-pointer hover:text-[#1C1C1A] transition-colors select-none"
                    >
                      Metode {renderSortIcon(ledgerSortField === 'valuationMethod', ledgerSortOrder)}
                    </th>
                    <th
                      onClick={() => handleLedgerSort('onHandQty')}
                      className="py-3 px-4 text-right cursor-pointer hover:text-[#1C1C1A] transition-colors select-none"
                    >
                      Stok Fisik {renderSortIcon(ledgerSortField === 'onHandQty', ledgerSortOrder)}
                    </th>
                    <th
                      onClick={() => handleLedgerSort('unitCost')}
                      className="py-3 px-4 text-right cursor-pointer hover:text-[#1C1C1A] transition-colors select-none"
                    >
                      HPP Buku {renderSortIcon(ledgerSortField === 'unitCost', ledgerSortOrder)}
                    </th>
                    <th
                      onClick={() => handleLedgerSort('totalValue')}
                      className="py-3 px-4 text-right cursor-pointer hover:text-[#1C1C1A] transition-colors select-none"
                    >
                      Total Nilai Buku {renderSortIcon(ledgerSortField === 'totalValue', ledgerSortOrder)}
                    </th>
                    <th className="py-3 px-5 text-right select-none">Layer</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#ECECE7]">
                  {loading ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-[#82827A]">
                        <div className="flex items-center justify-center gap-2">
                          <div className="w-4 h-4 border-2 border-slate-300 border-t-blue-600 rounded-full animate-spin" />
                          <span>Memuat valuasi persediaan...</span>
                        </div>
                      </td>
                    </tr>
                  ) : sortedLedgerItems.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-[#82827A]">
                        Tidak ada produk pada filter metode ini.
                      </td>
                    </tr>
                  ) : (
                    sortedLedgerItems.map(item => {
                      const method: ValuationMethod = item.valuationMethod || 'AVERAGE'
                      const isLayered = method === 'FIFO' || method === 'LIFO'
                      return (
                        <tr key={item.productId} className="hover:bg-[#FAFAF8] transition-colors">
                          <td className="py-3.5 px-5">
                            <div className="font-medium text-[#1C1C1A]">{item.productName}</div>
                            <div className="text-[11px] text-[#82827A] mt-0.5">
                              {item.sku ? `SKU: ${item.sku}` : item.categoryName || 'Tanpa SKU'}
                            </div>
                          </td>
                          <td className="py-3.5 px-4">
                            <MethodBadge method={method} />
                          </td>
                          <td className="py-3.5 px-4 text-right tabular-nums text-[#1C1C1A] font-medium">
                            {formatQty(item.onHandQty)}{' '}
                            <span className="text-[11px] font-normal text-[#82827A]">{item.unit || 'Pcs'}</span>
                          </td>
                          <td className="py-3.5 px-4 text-right tabular-nums text-[#575750]">
                            {formatCurrency(item.unitCost)}
                          </td>
                          <td className="py-3.5 px-4 text-right tabular-nums font-semibold text-[#1C1C1A]">
                            {formatCurrency(item.totalValue)}
                          </td>
                          <td className="py-3.5 px-5 text-right">
                            <button
                              type="button"
                              onClick={() => openLayerInspector(item)}
                              className={`text-xs font-medium transition-colors cursor-pointer ${
                                isLayered
                                  ? 'text-blue-600 hover:text-blue-700'
                                  : 'text-[#6B6B63] hover:text-[#1C1C1A]'
                              }`}
                            >
                              {isLayered ? 'Rincian Layer' : 'Detail'}
                            </button>
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* ===================================================================== */}
      {/* MODE 2: SIMULASI PERBANDINGAN (Refined 60-30-10 Calm Layout)          */}
      {/* ===================================================================== */}
      {viewMode === 'simulation' && allValuations && simResult && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {[
              { key: 'FIFO', name: 'Simulasi FIFO', sub: 'First-In, First-Out (PSAK 202)', val: allValuations.fifo.totalValuation },
              { key: 'AVCO', name: 'Simulasi Average', sub: 'Rata-rata Tertimbang (PSAK 202)', val: allValuations.avco.totalValuation },
              { key: 'LIFO', name: 'Simulasi LIFO', sub: 'Last-In, First-Out (Non-PSAK)', val: allValuations.lifo.totalValuation },
              { key: 'STANDARD', name: 'Harga Modal Tetap', sub: 'Nilai buku saat ini', val: allValuations.standard.totalValuation }
            ].map(m => {
              const isSelected = selectedSimMethod === m.key
              return (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => setSelectedSimMethod(m.key as any)}
                  className={`p-4 rounded-xl border text-left transition-colors cursor-pointer min-w-0 overflow-hidden ${
                    isSelected
                      ? 'bg-white border-blue-600 ring-1 ring-blue-600/20'
                      : 'bg-white border-[#E2E2DC] hover:border-[#C8C8BE]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#1C1C1A]">{m.name}</span>
                    {isSelected && (
                      <span className="w-2 h-2 rounded-full bg-blue-600 shrink-0" />
                    )}
                  </div>
                  <div className="text-[11px] text-[#6B6B63] mt-0.5 truncate">{m.sub}</div>
                  <div
                    className="text-lg xl:text-xl font-semibold text-[#1C1C1A] tabular-nums truncate mt-3"
                    title={formatCurrency(m.val)}
                  >
                    {formatCurrency(m.val)}
                  </div>
                </button>
              )
            })}
          </div>

          <div className="bg-white border border-[#E2E2DC] rounded-xl px-5 py-4 flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[#1C1C1A]">
                Mode Simulasi: {simResult.methodName}
              </div>
              <p className="text-xs text-[#6B6B63] mt-1 max-w-3xl leading-relaxed">
                {simResult.description} Simulasi ini hanya untuk analisa perbandingan dan tidak mengubah saldo Buku Besar.
              </p>
            </div>
            <div className="text-right shrink-0 bg-[#F7F7F5] px-4 py-2.5 rounded-lg border border-[#E2E2DC]">
              <div className="text-[11px] font-medium text-[#6B6B63]">Estimasi Total Simulasi</div>
              <div className="text-lg font-semibold tabular-nums text-[#1C1C1A] mt-0.5">
                {formatCurrency(simResult.totalValuation)}
              </div>
            </div>
          </div>

          <div className="bg-white border border-[#E2E2DC] rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E2E2DC]">
              <h3 className="text-[14px] font-semibold text-[#1C1C1A] tracking-[-0.01em]">
                Perbandingan Simulasi Per Produk ({simResult.itemBreakdown.length} SKU)
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12.5px] text-[#2D2D2A]">
                <thead className="bg-[#F7F7F5] text-[#6B6B63] text-[11px] font-medium border-b border-[#E2E2DC]">
                  <tr>
                    <th onClick={() => handleSimSort('productName')} className="py-3 px-5 cursor-pointer hover:text-[#1C1C1A] select-none">
                      Nama Produk & SKU {renderSortIcon(simSortField === 'productName', simSortOrder)}
                    </th>
                    <th onClick={() => handleSimSort('qtyOnHand')} className="py-3 px-4 text-right cursor-pointer hover:text-[#1C1C1A] select-none">
                      Stok Fisik {renderSortIcon(simSortField === 'qtyOnHand', simSortOrder)}
                    </th>
                    <th onClick={() => handleSimSort('standardCost')} className="py-3 px-4 text-right cursor-pointer hover:text-[#1C1C1A] select-none">
                      HPP Buku {renderSortIcon(simSortField === 'standardCost', simSortOrder)}
                    </th>
                    <th onClick={() => handleSimSort('unitCostCalculated')} className="py-3 px-4 text-right cursor-pointer hover:text-[#1C1C1A] select-none">
                      Unit Cost {simResult.method} {renderSortIcon(simSortField === 'unitCostCalculated', simSortOrder)}
                    </th>
                    <th onClick={() => handleSimSort('totalValueCalculated')} className="py-3 px-4 text-right cursor-pointer hover:text-[#1C1C1A] select-none">
                      Nilai {simResult.method} {renderSortIcon(simSortField === 'totalValueCalculated', simSortOrder)}
                    </th>
                    <th onClick={() => handleSimSort('varianceVsStandard')} className="py-3 px-5 text-right cursor-pointer hover:text-[#1C1C1A] select-none">
                      Selisih {renderSortIcon(simSortField === 'varianceVsStandard', simSortOrder)}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#ECECE7]">
                  {loading ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-[#82827A]">
                        Menghitung simulasi persediaan...
                      </td>
                    </tr>
                  ) : sortedSimBreakdown.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-[#82827A]">
                        Tidak ada item persediaan untuk disimulasikan.
                      </td>
                    </tr>
                  ) : (
                    sortedSimBreakdown.map(item => (
                      <tr key={item.productId} className="hover:bg-[#FAFAF8] transition-colors">
                        <td className="py-3.5 px-5">
                          <div className="font-medium text-[#1C1C1A]">{item.productName}</div>
                          {item.sku && <div className="text-[11px] text-[#82827A] mt-0.5">SKU: {item.sku}</div>}
                        </td>
                        <td className="py-3.5 px-4 text-right tabular-nums font-medium text-[#1C1C1A]">{formatQty(item.qtyOnHand)}</td>
                        <td className="py-3.5 px-4 text-right tabular-nums text-[#6B6B63]">{formatCurrency(item.standardCost)}</td>
                        <td className="py-3.5 px-4 text-right tabular-nums text-[#1C1C1A]">{formatCurrency(item.unitCostCalculated)}</td>
                        <td className="py-3.5 px-4 text-right tabular-nums font-semibold text-[#1C1C1A]">{formatCurrency(item.totalValueCalculated)}</td>
                        <td className={`py-3.5 px-5 text-right tabular-nums font-medium ${item.varianceVsStandard >= 0 ? 'text-emerald-700' : 'text-amber-700'}`}>
                          {item.varianceVsStandard > 0 ? `+${formatCurrency(item.varianceVsStandard)}` : formatCurrency(item.varianceVsStandard)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* ===================================================================== */}
      {/* DRILL-DOWN MODAL: Rincian Layer Aktif (mobile-modal-ux compliant)     */}
      {/* ===================================================================== */}
      <FullScreenModal
        isOpen={Boolean(inspectProduct)}
        onClose={() => setInspectProduct(null)}
        title={inspectProduct ? `${inspectProduct.productName}${inspectProduct.sku ? ` (${inspectProduct.sku})` : ''}` : 'Rincian Layer Persediaan'}
        desktopSize="lg"
        footer={
          <div className="flex items-center justify-between gap-3 w-full">
            <button
              type="button"
              onClick={handleExportProductLayersExcel}
              disabled={!layerDetail || (layerDetail.active_layers || []).length === 0}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium bg-white border border-[#E2E2DC] text-[#1C1C1A] hover:bg-[#F7F7F5] disabled:opacity-45 transition-colors cursor-pointer"
            >
              Export Excel Layer
            </button>
            <button
              type="button"
              onClick={() => setInspectProduct(null)}
              className="px-4 py-2 rounded-lg text-xs font-medium bg-[#1C1C1A] text-white hover:bg-[#2F2F2B] transition-colors cursor-pointer"
            >
              Tutup
            </button>
          </div>
        }
      >
        <div className="p-5 space-y-5">
          {/* Variant switcher if product has variants */}
          {inspectProduct?.variants && inspectProduct.variants.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-[#6B6B63]">Varian:</span>
              {inspectProduct.variants.map(v => (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => setInspectVariantId(v.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                    inspectVariantId === v.id
                      ? 'bg-blue-600 text-white'
                      : 'bg-[#F7F7F5] text-[#575750] border border-[#E2E2DC] hover:text-[#1C1C1A]'
                  }`}
                >
                  {v.name}
                </button>
              ))}
            </div>
          )}

          {layerLoading ? (
            <div className="py-12 text-center text-xs text-[#6B6B63] flex items-center justify-center gap-2">
              <div className="w-4 h-4 border-2 border-slate-300 border-t-blue-600 rounded-full animate-spin" />
              <span>Memuat rincian layer dari buku besar...</span>
            </div>
          ) : layerError ? (
            <div className="p-4 rounded-xl border border-[#E2E2DC] bg-[#F7F7F5] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-[#575750] leading-relaxed">{layerError}</div>
              <button
                type="button"
                onClick={() => setLayerRetryTick(t => t + 1)}
                className="shrink-0 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-white border border-[#E2E2DC] text-[#1C1C1A] hover:bg-[#F2F2EE] transition-colors cursor-pointer"
              >
                Coba Lagi
              </button>
            </div>
          ) : layerDetail ? (
            <>
              {/* Status Row */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#ECECE7]">
                <div className="flex items-center gap-2">
                  <MethodBadge method={layerDetail.valuation_method} />
                  <span className="text-xs text-[#6B6B63]">
                    {layerDetail.is_locked ? 'Metode terkunci (sudah ada mutasi stok)' : 'Belum terkunci'}
                  </span>
                </div>
                <span className="text-xs text-[#6B6B63] tabular-nums">
                  Stok aktif: <span className="font-semibold text-[#1C1C1A]">{formatQty(layerDetail.total_qty)}</span>
                </span>
              </div>

              {layerDetail.open_shortage_qty > 0 && (
                <div className="bg-white border border-[#E2E2DC] border-l-2 border-l-amber-500 rounded-lg px-3.5 py-2.5 text-xs text-[#575750] leading-relaxed">
                  Terdapat <span className="font-medium text-[#1C1C1A] tabular-nums">{formatQty(layerDetail.open_shortage_qty)}</span> unit stok minus (shortage) yang akan otomatis dilunasi dan disesuaikan HPP-nya saat pembelian berikutnya masuk.
                </div>
              )}

              {/* 3 Key Metrics */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                <div className="p-3.5 rounded-xl bg-[#F7F7F5] border border-[#E2E2DC] min-w-0">
                  <div className="text-[11px] font-medium text-[#6B6B63]">HPP Penjualan Berikutnya</div>
                  <div className="text-base font-semibold text-[#1C1C1A] tabular-nums mt-1 truncate">
                    {formatCurrency(layerDetail.next_cogs_cost)}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-[#F7F7F5] border border-[#E2E2DC] min-w-0">
                  <div className="text-[11px] font-medium text-[#6B6B63]">Harga Beli Terakhir</div>
                  <div className="text-base font-semibold text-[#1C1C1A] tabular-nums mt-1 truncate">
                    {layerDetail.last_purchase_cost > 0
                      ? formatCurrency(layerDetail.last_purchase_cost)
                      : '—'}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-[#F7F7F5] border border-[#E2E2DC] min-w-0">
                  <div className="text-[11px] font-medium text-[#6B6B63]">Rata-rata Sisa Layer</div>
                  <div className="text-base font-semibold text-[#1C1C1A] tabular-nums mt-1 truncate">
                    {formatCurrency(layerDetail.effective_unit_cost)}
                  </div>
                </div>
              </div>

              {/* Active Layers Table (for FIFO/LIFO) or Clean Explanation (for AVERAGE) */}
              {layerDetail.valuation_method === 'AVERAGE' ? (
                <div className="p-4 rounded-xl bg-[#F7F7F5] border border-[#E2E2DC] text-xs text-[#575750] leading-relaxed">
                  Produk ini menggunakan metode <span className="font-medium text-[#1C1C1A]">Rata-rata Tertimbang (AVERAGE)</span>. Seluruh stok dinilai pada satu harga modal rata-rata bergerak tanpa pemisahan tumpukan batch.
                </div>
              ) : (
                <div className="border border-[#E2E2DC] rounded-xl overflow-hidden">
                  <div className="px-4 py-3 bg-[#F7F7F5] border-b border-[#E2E2DC] flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#1C1C1A]">
                      Tumpukan Layer Aktif ({layerDetail.active_layers.length})
                    </span>
                    <span className="text-[11px] text-[#6B6B63]">
                      {layerDetail.valuation_method === 'FIFO'
                        ? 'Urutan terpakai: paling lama di atas'
                        : 'Urutan terpakai: paling baru di atas'}
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs text-[#2D2D2A] min-w-[540px]">
                      <thead className="bg-white text-[#6B6B63] text-[11px] font-medium border-b border-[#E2E2DC]">
                        <tr>
                          <th className="py-2.5 px-4">Tanggal Masuk</th>
                          <th className="py-2.5 px-4">Referensi</th>
                          <th className="py-2.5 px-4 text-right">Qty Awal</th>
                          <th className="py-2.5 px-4 text-right">Sisa Qty</th>
                          <th className="py-2.5 px-4 text-right">Modal / Unit</th>
                          <th className="py-2.5 px-4 text-right">Nilai Sisa</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#ECECE7]">
                        {layerDetail.active_layers.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="py-8 text-center text-[#82827A]">
                              Tidak ada sisa layer aktif untuk produk ini.
                            </td>
                          </tr>
                        ) : (
                          layerDetail.active_layers.map(layer => (
                            <tr key={layer.id} className="hover:bg-[#FAFAF8]">
                              <td className="py-2.5 px-4 whitespace-nowrap text-[#575750]">
                                {formatDateShort(layer.received_at)}
                              </td>
                              <td className="py-2.5 px-4">
                                <div className="font-medium text-[#1C1C1A]">{layer.reference || layer.source_type}</div>
                                <div className="text-[10.5px] text-[#82827A]">{layer.source_type}</div>
                              </td>
                              <td className="py-2.5 px-4 text-right tabular-nums text-[#6B6B63]">
                                {formatQty(layer.qty_initial)}
                              </td>
                              <td className="py-2.5 px-4 text-right tabular-nums font-medium text-[#1C1C1A]">
                                {formatQty(layer.qty_remaining)}
                              </td>
                              <td className="py-2.5 px-4 text-right tabular-nums text-[#575750]">
                                {formatCurrency(layer.unit_cost)}
                              </td>
                              <td className="py-2.5 px-4 text-right tabular-nums font-semibold text-[#1C1C1A]">
                                {formatCurrency(layer.total_value)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          ) : null}
        </div>
      </FullScreenModal>
    </div>
  )
}
