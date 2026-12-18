"use client"

import React, { useState, useEffect, useMemo } from 'react'
import { type ProductionStation } from '@/lib/pos/productionRoutingService'
import { type DevicePrinterEntry } from '@/lib/pos/devicePrinterRegistry'
import { type PrinterCategoryOption } from './PrinterListTab'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'

const STATION_ICONS = ['🍳', '🍹', '🥐', '🔥', '☕', '🍜', '📦']

interface Props {
  businessId?: string
  stations: ProductionStation[]
  categories: PrinterCategoryOption[]
  printers: DevicePrinterEntry[]
  onUpdatePrinters: (next: DevicePrinterEntry[]) => void
  onStationsChanged: () => void | Promise<void>
}

export default function ProductionStationsTab({
  businessId,
  stations,
  categories,
  printers,
  onUpdatePrinters,
  onStationsChanged
}: Props) {
  const [isMobileView, setIsMobileView] = useState(false)
  const [mobilePane, setMobilePane] = useState<'list' | 'detail' | 'add'>('list')
  const [desktopPane, setDesktopPane] = useState<'detail' | 'add'>('detail')
  const [selectedStationId, setSelectedStationId] = useState<string | null>(() => stations[0]?.id ?? null)

  // Add Station form state
  const [addName, setAddName] = useState('')
  const [addIcon, setAddIcon] = useState('🍳')
  const [isSaving, setIsSaving] = useState(false)

  // Detail Edit state
  const [editName, setEditName] = useState('')
  const [editIcon, setEditIcon] = useState('🍳')
  const [categorySearch, setCategorySearch] = useState('')
  const [optimisticCatMap, setOptimisticCatMap] = useState<Record<string, string | null>>({})
  const [savingCatId, setSavingCatId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null)

  useEffect(() => {
    const syncViewport = () => setIsMobileView(window.innerWidth < 768)
    syncViewport()
    window.addEventListener('resize', syncViewport)
    return () => window.removeEventListener('resize', syncViewport)
  }, [])

  useModalBackHandler(isMobileView && mobilePane !== 'list', () => {
    setMobilePane('list')
  })

  useEffect(() => {
    if (stations.length === 0) {
      if (selectedStationId !== null) setSelectedStationId(null)
      return
    }
    if (!selectedStationId || !stations.some((s) => s.id === selectedStationId)) {
      setSelectedStationId(stations[0].id)
    }
  }, [stations, selectedStationId])

  const selectedStation = useMemo(
    () => stations.find((s) => s.id === selectedStationId) || null,
    [stations, selectedStationId]
  )

  useEffect(() => {
    if (selectedStation) {
      setEditName(selectedStation.name || '')
      setEditIcon(selectedStation.icon || '🍳')
      setCategorySearch('')
    }
  }, [selectedStation?.id, selectedStation?.name, selectedStation?.icon])

  // Clear optimistic overrides once authoritative categories prop refreshes
  useEffect(() => {
    setOptimisticCatMap({})
  }, [categories])

  const getEffectiveCategoryStationId = (cat: PrinterCategoryOption): string | null => {
    if (Object.prototype.hasOwnProperty.call(optimisticCatMap, cat.id)) {
      return optimisticCatMap[cat.id] ?? null
    }
    return cat.production_station_id ?? null
  }

  const filteredCategories = useMemo(() => {
    const q = categorySearch.trim().toLowerCase()
    return q ? categories.filter((c) => (c.name || '').toLowerCase().includes(q)) : categories
  }, [categories, categorySearch])

  const buildHeaders = () => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (businessId) headers['x-business-id'] = businessId
    return headers
  }

  const getStationAssignedPrinter = (station: ProductionStation): DevicePrinterEntry | undefined => {
    return (
      printers.find((p) => p.roles.stationIds?.includes(station.id)) ||
      (station.printer_name
        ? printers.find((p) => p.name.trim().toLowerCase() === station.printer_name!.trim().toLowerCase())
        : undefined)
    )
  }

  const getStationCategories = (stationId: string) =>
    categories.filter((c) => getEffectiveCategoryStationId(c) === stationId)

  const openAddView = () => {
    setAddName('')
    setAddIcon('🍳')
    setFeedback(null)
    if (isMobileView) {
      setMobilePane('add')
    } else {
      setDesktopPane('add')
    }
  }

  const handleCreateStation = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    const cleanName = addName.trim()
    if (!cleanName) {
      setFeedback({ type: 'err', msg: 'Nama stasiun wajib diisi.' })
      return
    }
    setIsSaving(true)
    setFeedback(null)
    try {
      const code = cleanName
        .slice(0, 6)
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
      const res = await fetch('/api/pos/stations', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          action: 'save',
          name: cleanName,
          code: code || 'STN',
          icon: addIcon || '🍳',
          paper_size: '58mm',
          printer_connection_type: 'same_as_cashier',
          printer_name: null,
          category_ids: []
        })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        setFeedback({ type: 'err', msg: data?.error || 'Gagal menambah stasiun.' })
        return
      }
      await onStationsChanged()
      if (data?.station?.id) {
        setSelectedStationId(data.station.id)
      }
      setDesktopPane('detail')
      setMobilePane('detail')
      setFeedback({ type: 'ok', msg: `Stasiun "${cleanName}" ditambahkan. Pilih kategori menu dan printer tujuannya.` })
    } catch {
      setFeedback({ type: 'err', msg: 'Gagal terhubung ke server.' })
    } finally {
      setIsSaving(false)
    }
  }

  const handleSaveStationIdentity = async () => {
    if (!selectedStation) return
    const cleanName = editName.trim()
    if (!cleanName) {
      setFeedback({ type: 'err', msg: 'Nama stasiun tidak boleh kosong.' })
      return
    }
    setIsSaving(true)
    setFeedback(null)
    try {
      const res = await fetch('/api/pos/stations', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          action: 'save',
          id: selectedStation.id,
          name: cleanName,
          code:
            selectedStation.code ||
            cleanName
              .slice(0, 6)
              .toUpperCase()
              .replace(/[^A-Z0-9]/g, ''),
          icon: editIcon || '🍳',
          paper_size: selectedStation.paper_size || '58mm',
          printer_connection_type: selectedStation.printer_connection_type || 'same_as_cashier',
          printer_name: selectedStation.printer_name || null
        })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        setFeedback({ type: 'err', msg: data?.error || 'Gagal menyimpan perubahan stasiun.' })
        return
      }
      await onStationsChanged()
      setFeedback({ type: 'ok', msg: `Stasiun "${cleanName}" diperbarui.` })
    } finally {
      setIsSaving(false)
    }
  }

  const handleAssignPrinterToStation = async (station: ProductionStation, printerId: string) => {
    const chosenPrinter = printerId ? printers.find((p) => p.id === printerId) : undefined

    // Update local device mapping (supports multiple stations pointing to the same printer!)
    const nextPrinters = printers.map((p) => {
      const prevStationIds = p.roles.stationIds || []
      if (chosenPrinter && p.id === chosenPrinter.id) {
        const nextStationIds = Array.from(new Set([...prevStationIds, station.id]))
        return {
          ...p,
          roles: {
            ...p.roles,
            kitchenTicket: true,
            stationIds: nextStationIds
          }
        }
      }
      if (prevStationIds.includes(station.id)) {
        const remainingIds = prevStationIds.filter((id) => id !== station.id)
        const hasOtherCats = (p.roles.categoryIds || []).length > 0
        return {
          ...p,
          roles: {
            ...p.roles,
            kitchenTicket: remainingIds.length > 0 || hasOtherCats,
            stationIds: remainingIds
          }
        }
      }
      return p
    })
    onUpdatePrinters(nextPrinters)

    const connType = chosenPrinter
      ? chosenPrinter.connectionType === 'pdf'
        ? 'system'
        : chosenPrinter.connectionType
      : 'same_as_cashier'

    setIsSaving(true)
    setFeedback(null)
    try {
      const res = await fetch('/api/pos/stations', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          action: 'save',
          id: station.id,
          name: station.name,
          code: station.code,
          icon: station.icon || '🍳',
          paper_size: chosenPrinter?.paperSize || station.paper_size || '58mm',
          printer_connection_type: connType,
          printer_name: chosenPrinter ? chosenPrinter.name : null
        })
      })
      if (res.ok) {
        await onStationsChanged()
        setFeedback({
          type: 'ok',
          msg: chosenPrinter
            ? `Stasiun "${station.name}" diarahkan ke printer "${chosenPrinter.name}".`
            : `Stasiun "${station.name}" mengikuti printer kasir utama.`
        })
      }
    } finally {
      setIsSaving(false)
    }
  }

  const handleToggleStationCategory = async (stationId: string, cat: PrinterCategoryOption) => {
    if (savingCatId === cat.id) return
    const prevStationId = getEffectiveCategoryStationId(cat)
    const isCurrentlyAssigned = prevStationId === stationId
    const nextStationId = isCurrentlyAssigned ? null : stationId

    setFeedback(null)
    setSavingCatId(cat.id)
    setOptimisticCatMap((prev) => ({ ...prev, [cat.id]: nextStationId }))

    try {
      const res = await fetch('/api/pos/stations', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          action: 'update_category_station',
          category_id: cat.id,
          station_id: nextStationId
        })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        // Rollback optimistic change on failure and show server error
        setOptimisticCatMap((prev) => ({ ...prev, [cat.id]: prevStationId }))
        setFeedback({ type: 'err', msg: data?.error || 'Gagal memperbarui kategori stasiun.' })
        return
      }
      await onStationsChanged()
    } catch {
      setOptimisticCatMap((prev) => ({ ...prev, [cat.id]: prevStationId }))
      setFeedback({ type: 'err', msg: 'Gagal terhubung ke server.' })
    } finally {
      setSavingCatId(null)
    }
  }

  const handleDeleteStation = async (station: ProductionStation) => {
    setIsSaving(true)
    setFeedback(null)
    try {
      const res = await fetch('/api/pos/stations', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({ action: 'delete', id: station.id })
      })
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        setFeedback({ type: 'err', msg: data?.error || 'Gagal menghapus stasiun.' })
        return
      }

      const nextPrinters = printers.map((p) => {
        if (!p.roles.stationIds?.includes(station.id)) return p
        const remainingIds = p.roles.stationIds.filter((id) => id !== station.id)
        const hasOtherCats = (p.roles.categoryIds || []).length > 0
        return {
          ...p,
          roles: {
            ...p.roles,
            kitchenTicket: remainingIds.length > 0 || hasOtherCats,
            stationIds: remainingIds
          }
        }
      })
      onUpdatePrinters(nextPrinters)

      await onStationsChanged()
      if (isMobileView) {
        setMobilePane('list')
      }
      setFeedback({ type: 'ok', msg: `Stasiun "${station.name}" dihapus dari bisnis.` })
    } finally {
      setIsSaving(false)
    }
  }

  const renderMasterList = () => (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-900">Stasiun Produksi</h3>
          <p className="text-[11px] text-slate-500">Tersimpan di bisnis &amp; sinkron antar perangkat.</p>
        </div>
        <button
          type="button"
          onClick={openAddView}
          className="min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer shrink-0"
        >
          + Tambah
        </button>
      </div>

      {stations.length === 0 ? (
        <div className="bg-white border border-dashed border-slate-300 rounded-xl p-6 text-center space-y-2">
          <div className="text-xs font-semibold text-slate-700">Belum ada stasiun</div>
          <p className="text-[11px] text-slate-500">
            Default kosong. Tambahkan stasiun (mis. Dapur, Bar, Pastry) jika perlu memisah tiket produksi.
          </p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100 shadow-2xs">
          {stations.map((st) => {
            const isSelected = !isMobileView && desktopPane === 'detail' && selectedStationId === st.id
            const assignedPrinter = getStationAssignedPrinter(st)
            const catCount = getStationCategories(st.id).length
            return (
              <button
                key={st.id}
                type="button"
                onClick={() => {
                  setSelectedStationId(st.id)
                  setFeedback(null)
                  if (isMobileView) {
                    setMobilePane('detail')
                  } else {
                    setDesktopPane('detail')
                  }
                }}
                className={`w-full text-left px-3.5 py-3 min-h-[54px] flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                  isSelected ? 'bg-emerald-50/80' : 'hover:bg-slate-50 active:bg-slate-100'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="text-base shrink-0">{st.icon || '🍳'}</span>
                  <div className="min-w-0">
                    <div
                      className={`text-sm truncate ${
                        isSelected ? 'font-bold text-emerald-800' : 'font-semibold text-slate-900'
                      }`}
                    >
                      {st.name}
                    </div>
                    <div className="text-[11px] text-slate-500 truncate mt-0.5">
                      {catCount} kategori • {assignedPrinter ? assignedPrinter.name : 'Ikuti Printer Kasir'}
                    </div>
                  </div>
                </div>
                <span className={`text-base leading-none shrink-0 ${isSelected ? 'text-emerald-600' : 'text-slate-300'}`}>
                  ›
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )

  const renderAddPanel = () => (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {isMobileView && (
            <button
              type="button"
              onClick={() => setMobilePane('list')}
              className="min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 cursor-pointer"
            >
              ‹ Kembali
            </button>
          )}
          <div>
            <h4 className="text-sm font-bold text-slate-900">Tambah Stasiun</h4>
            <p className="text-[11px] text-slate-500">Berlaku otomatis untuk seluruh kasir di bisnis ini.</p>
          </div>
        </div>
        {!isMobileView && stations.length > 0 && (
          <button
            type="button"
            onClick={() => setDesktopPane('detail')}
            className="text-xs font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
          >
            Batal
          </button>
        )}
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3 shadow-2xs">
        <div>
          <label className="block text-xs font-semibold text-slate-700 mb-1.5">Ikon</label>
          <div className="flex flex-wrap gap-1.5">
            {STATION_ICONS.map((ic) => (
              <button
                key={ic}
                type="button"
                onClick={() => setAddIcon(ic)}
                className={`w-9 h-9 rounded-lg border text-base flex items-center justify-center cursor-pointer ${
                  addIcon === ic
                    ? 'border-emerald-600 bg-emerald-50 ring-1 ring-emerald-600'
                    : 'border-slate-200 bg-white hover:bg-slate-50'
                }`}
              >
                {ic}
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="block text-xs font-semibold text-slate-700 mb-1">Nama Stasiun</label>
          <input
            type="text"
            value={addName}
            onChange={(e) => setAddName(e.target.value)}
            placeholder="Mis. Dapur Utama, Bar Minuman, Pastry"
            className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
          />
        </div>

        <button
          type="button"
          disabled={isSaving}
          onClick={() => handleCreateStation()}
          className="w-full min-h-[40px] rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-50 cursor-pointer"
        >
          {isSaving ? 'Menyimpan...' : 'Simpan Stasiun'}
        </button>
      </div>
    </div>
  )

  const renderDetailPanel = () => {
    if (!selectedStation) {
      return (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-3">
          <div className="text-sm font-semibold text-slate-800">Belum Ada Stasiun Produksi</div>
          <p className="text-xs text-slate-500">
            Stasiun disimpan di database bisnis agar setting kategori menu tetap sama di semua HP, tablet, atau PC.
          </p>
          <button
            type="button"
            onClick={openAddView}
            className="px-4 py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
          >
            + Tambah Stasiun
          </button>
        </div>
      )
    }

    const assignedPrinter = getStationAssignedPrinter(selectedStation)
    const assignedCats = getStationCategories(selectedStation.id)
    const identityDirty =
      editName.trim() !== (selectedStation.name || '').trim() || editIcon !== (selectedStation.icon || '🍳')

    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {isMobileView && (
              <button
                type="button"
                onClick={() => setMobilePane('list')}
                className="min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 shrink-0 cursor-pointer"
              >
                ‹ Daftar
              </button>
            )}
            <div className="min-w-0">
              <h4 className="text-sm font-bold text-slate-900 truncate">
                {selectedStation.icon || '🍳'} {selectedStation.name}
              </h4>
              <div className="text-[11px] text-slate-500">
                {assignedCats.length} kategori • Sinkron di bisnis
              </div>
            </div>
          </div>
          {identityDirty && (
            <button
              type="button"
              disabled={isSaving}
              onClick={handleSaveStationIdentity}
              className="min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white cursor-pointer disabled:opacity-50 shrink-0"
            >
              Simpan Nama
            </button>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100 shadow-2xs">
          {/* Edit Name & Icon */}
          <div className="px-4 py-3 space-y-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {STATION_ICONS.map((ic) => (
                <button
                  key={ic}
                  type="button"
                  onClick={() => setEditIcon(ic)}
                  className={`w-8 h-8 rounded-lg border text-sm flex items-center justify-center cursor-pointer ${
                    editIcon === ic
                      ? 'border-emerald-600 bg-emerald-50 ring-1 ring-emerald-600'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  {ic}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                placeholder="Nama stasiun"
                className="flex-1 min-w-0 px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
              />
              {identityDirty && (
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={handleSaveStationIdentity}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white cursor-pointer shrink-0"
                >
                  Ubah
                </button>
              )}
            </div>
          </div>

          {/* Printer Selection for This Device */}
          <div className="px-4 py-3 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-slate-900">Printer di Perangkat Ini</div>
                <div className="text-[11px] text-slate-500">
                  2 stasiun di printer yang sama otomatis mencetak 2 tiket terpisah.
                </div>
              </div>
              <select
                value={assignedPrinter?.id || ''}
                onChange={(e) => handleAssignPrinterToStation(selectedStation, e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-slate-50 text-slate-800 font-medium max-w-full"
              >
                <option value="">Ikuti Printer Kasir</option>
                {printers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Category Mapping (Clean Vertical List, Synced in Business DB) */}
          <div className="px-4 py-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-slate-900">
                  Kategori Menu ({assignedCats.length} dipilih)
                </div>
                <p className="text-[11px] text-slate-500">
                  Otomatis tersimpan di bisnis &amp; berlaku di semua perangkat.
                </p>
              </div>
            </div>

            {categories.length > 6 && (
              <input
                type="text"
                value={categorySearch}
                onChange={(e) => setCategorySearch(e.target.value)}
                placeholder="Cari kategori..."
                className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
            )}

            {categories.length === 0 ? (
              <p className="text-xs text-slate-400">Belum ada kategori produk.</p>
            ) : (
              <div className="border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100 bg-white max-h-72 overflow-y-auto">
                {filteredCategories.map((cat) => {
                    const effectiveStId = getEffectiveCategoryStationId(cat)
                    const checked = effectiveStId === selectedStation.id
                    const otherStation =
                      !checked && effectiveStId
                        ? stations.find((s) => s.id === effectiveStId)
                        : null
                    const isBusy = savingCatId === cat.id
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleToggleStationCategory(selectedStation.id, cat)}
                        className={`w-full px-3.5 py-2.5 min-h-[44px] flex items-center justify-between gap-3 text-left transition-colors cursor-pointer disabled:opacity-60 ${
                          checked ? 'bg-emerald-50/60' : 'hover:bg-slate-50'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-slate-900 truncate">{cat.name}</div>
                          {otherStation && (
                            <div className="text-[11px] text-amber-700 truncate">
                              Dipakai di: {otherStation.icon || '🍳'} {otherStation.name}
                            </div>
                          )}
                        </div>
                        <span
                          className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                            checked
                              ? 'bg-emerald-600 border-emerald-600 text-white'
                              : 'bg-white border-slate-300 text-transparent'
                          }`}
                        >
                          <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                            <path
                              fillRule="evenodd"
                              d="M16.704 4.153a.75.75 0 01.143 1.052l-8 10.5a.75.75 0 01-1.127.075l-4.5-4.5a.75.75 0 011.06-1.06l3.894 3.893 7.48-9.817a.75.75 0 011.05-.143z"
                              clipRule="evenodd"
                            />
                          </svg>
                        </span>
                      </button>
                    )
                  })}
              </div>
            )}
          </div>
        </div>

        <div className="pt-1 flex justify-end">
          <button
            type="button"
            disabled={isSaving}
            onClick={() => handleDeleteStation(selectedStation)}
            className="min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold text-rose-600 hover:bg-rose-50 border border-rose-200/80 cursor-pointer disabled:opacity-50"
          >
            Hapus Stasiun
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {feedback && (
        <div
          className={`px-3 py-2 rounded-lg text-xs font-medium border ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : 'bg-rose-50 text-rose-800 border-rose-200'
          }`}
        >
          {feedback.msg}
        </div>
      )}

      {isMobileView ? (
        mobilePane === 'list' ? renderMasterList() : mobilePane === 'add' ? renderAddPanel() : renderDetailPanel()
      ) : (
        <div className="grid grid-cols-12 gap-4 items-start">
          <div className="col-span-5 lg:col-span-4">{renderMasterList()}</div>
          <div className="col-span-7 lg:col-span-8">
            {desktopPane === 'add' ? renderAddPanel() : renderDetailPanel()}
          </div>
        </div>
      )}
    </div>
  )
}

