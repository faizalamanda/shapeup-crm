"use client"

import { useState, useEffect, useRef } from 'react'
import { FullScreenModal } from '@/components/ui/FullScreenModal'

interface CustomItemModalProps {
  isOpen: boolean
  onClose: () => void
  onAddCustomItem: (name: string, price: number) => void
  formatIDR?: (val: number) => string
}

function defaultFormatIDR(val: number): string {
  return `Rp ${Math.round(Number(val) || 0).toLocaleString('id-ID')}`
}

/**
 * Shared Reusable POS Custom Item / Biaya Lain Modal.
 * Compliant with mobile-modal-ux (FullScreenModal), Zoho Crisp 60-30-10,
 * Legacy Device Armor (zero bg-gradient / backdrop-blur), and prevIsOpenRef guard.
 */
export default function CustomItemModal({
  isOpen,
  onClose,
  onAddCustomItem,
  formatIDR = defaultFormatIDR
}: CustomItemModalProps) {
  const [itemName, setItemName] = useState('')
  const [amountStr, setAmountStr] = useState('')

  const amountInputRef = useRef<HTMLInputElement | null>(null)
  const prevIsOpenRef = useRef(false)

  // One-time transition guard (prevIsOpenRef invariant)
  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen
    if (!isTransitionToOpen) return

    setItemName('')
    setAmountStr('')

    const timer = setTimeout(() => {
      amountInputRef.current?.focus()
    }, 60)
    return () => clearTimeout(timer)
  }, [isOpen])

  if (!isOpen) return null

  const numericAmount = Math.max(0, Math.round(Number(amountStr || 0)))

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault()
    if (numericAmount <= 0) return
    onAddCustomItem(itemName.trim() || 'Item Manual / Custom', numericAmount)
    onClose()
  }

  return (
    <FullScreenModal
      isOpen={isOpen}
      onClose={onClose}
      desktopSize="sm"
      title="Biaya Lain / Item Manual"
      description="Tambahkan biaya tambahan atau item non-katalog ke transaksi"
      footer={
        <div className="flex items-center gap-2.5 w-full">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-2.5 px-4 rounded-xl border border-slate-200 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
          >
            Batal
          </button>
          <button
            type="button"
            disabled={numericAmount <= 0}
            onClick={() => handleSubmit()}
            className={`flex-1 py-2.5 px-4 rounded-xl text-xs font-bold transition-colors ${
              numericAmount <= 0
                ? 'bg-slate-100 border border-slate-200 text-slate-400 cursor-not-allowed'
                : 'bg-blue-600 hover:bg-blue-700 text-white cursor-pointer'
            }`}
          >
            Tambahkan
          </button>
        </div>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="block text-xs font-bold text-slate-700 mb-1.5">
            Nominal (Rp)
          </label>
          <div className="relative">
            <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-sm font-bold text-slate-500 pointer-events-none">
              Rp
            </span>
            <input
              ref={amountInputRef}
              type="text"
              inputMode="numeric"
              value={amountStr}
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, '').slice(0, 12)
                setAmountStr(digits)
              }}
              placeholder="0"
              className="w-full pl-10 pr-4 py-2.5 rounded-xl border-[1.5px] border-blue-500 bg-[#F8FAFF] focus:bg-white text-right font-mono text-lg font-extrabold text-slate-950 tabular-nums outline-none focus:border-blue-600"
            />
          </div>
          {numericAmount > 0 && (
            <div className="mt-1 text-right text-[11px] font-mono font-semibold text-blue-700 tabular-nums">
              {formatIDR(numericAmount)}
            </div>
          )}
        </div>

        <div>
          <label className="block text-xs font-bold text-slate-700 mb-1.5">
            Keterangan (opsional)
          </label>
          <input
            type="text"
            maxLength={48}
            value={itemName}
            onChange={(e) => setItemName(e.target.value)}
            placeholder="Contoh: Ongkir, Kantong Plastik, Jasa..."
            className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white text-base sm:text-sm font-medium text-slate-900 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-500/15"
          />
        </div>

        {/* Hidden submit button so pressing Enter inside either input submits the form */}
        <button type="submit" className="hidden" aria-hidden="true" />
      </form>
    </FullScreenModal>
  )
}
