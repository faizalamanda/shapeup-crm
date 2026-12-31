"use client"

import { useState, useEffect, useRef } from 'react'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { X, Plus } from './RetailIcons'

interface RetailCustomItemModalProps {
  isOpen: boolean
  onClose: () => void
  onAddCustomItem: (name: string, price: number) => void
  formatIDR: (val: number) => string
}

const QUICK_LABELS = ['Biaya Lain', 'Ongkos Kirim', 'Kantong / Packing', 'Jasa']

export default function RetailCustomItemModal({
  isOpen,
  onClose,
  onAddCustomItem,
  formatIDR
}: RetailCustomItemModalProps) {
  const [itemName, setItemName] = useState('')
  const [amountStr, setAmountStr] = useState('0')

  const amountInputRef = useRef<HTMLInputElement | null>(null)
  const prevIsOpenRef = useRef(false)

  useModalBackHandler(isOpen, onClose)

  // One-time transition guard (prevIsOpenRef invariant)
  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen
    if (!isTransitionToOpen) return

    setItemName('')
    setAmountStr('0')

    const timer = setTimeout(() => {
      if (typeof window !== 'undefined' && window.innerWidth >= 768) {
        amountInputRef.current?.focus()
        amountInputRef.current?.select()
      }
    }, 50)
    return () => clearTimeout(timer)
  }, [isOpen])

  if (!isOpen) return null

  const numericAmount = Math.max(0, Math.round(Number(amountStr || 0)))

  const handleKeypadPress = (val: string) => {
    if (val === 'C') {
      setAmountStr('0')
    } else if (val === 'BS') {
      setAmountStr((prev) => (prev.length <= 1 ? '0' : prev.slice(0, -1)))
    } else if (val === '000') {
      setAmountStr((prev) => (prev === '0' ? '0' : `${prev}000`.slice(0, 12)))
    } else {
      setAmountStr((prev) => (prev === '0' ? val : `${prev}${val}`.slice(0, 12)))
    }
  }

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault()
    if (numericAmount <= 0) return
    onAddCustomItem(itemName.trim() || 'Item Manual / Custom', numericAmount)
    onClose()
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="su-modal-dialog fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-xl bg-white border border-slate-200 p-4 sm:p-5 space-y-3.5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-slate-900">Tambah Biaya Lain / Item Manual</h3>
            <p className="text-[11px] text-slate-500">
              Ketik nominal di keyboard atau gunakan keypad sentuh (F7)
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center cursor-pointer shrink-0"
            aria-label="Tutup"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          {/* Quick Label Chips */}
          <div className="flex flex-wrap gap-1.5">
            {QUICK_LABELS.map((lbl) => (
              <button
                key={lbl}
                type="button"
                onClick={() => setItemName(lbl)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border cursor-pointer transition-colors ${
                  itemName === lbl
                    ? 'bg-blue-600 text-white border-blue-600'
                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          {/* Label Input */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              Keterangan Biaya / Item (opsional)
            </label>
            <input
              type="text"
              maxLength={48}
              value={itemName}
              onChange={(e) => setItemName(e.target.value)}
              placeholder="Default: Item Manual / Custom"
              className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-base sm:text-xs font-medium text-slate-900 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-500/15"
            />
          </div>

          {/* Amount Input & Formatted Preview */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              Nominal (Rp)
            </label>
            <div className="relative">
              <input
                ref={amountInputRef}
                type="text"
                inputMode="numeric"
                value={amountStr === '0' ? '' : amountStr}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, '').slice(0, 12)
                  setAmountStr(digits || '0')
                }}
                placeholder="0"
                className="w-full px-3.5 py-2.5 rounded-lg border-[1.5px] border-blue-500 bg-[#F8FAFF] focus:bg-white text-right font-mono text-xl font-extrabold text-slate-950 tabular-nums outline-none focus:border-blue-600"
              />
            </div>
            <div className="mt-1 text-right text-[11px] font-mono font-semibold text-blue-700 tabular-nums">
              {formatIDR(numericAmount)}
            </div>
          </div>

          {/* Touch Keypad (aligned with legacy POSWorkspace keypad) */}
          <div className="grid grid-cols-3 gap-1.5">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '000'].map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => handleKeypadPress(key)}
                className={`h-11 rounded-lg border text-sm font-bold cursor-pointer active:scale-[0.98] ${
                  key === 'C'
                    ? 'bg-rose-50 hover:bg-rose-100 border-rose-200 text-rose-700'
                    : 'bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-900 font-mono'
                }`}
              >
                {key}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => handleKeypadPress('BS')}
              className="h-11 px-3.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold cursor-pointer"
            >
              Hapus
            </button>
            <button
              type="submit"
              disabled={numericAmount <= 0}
              className={`flex-1 h-11 px-4 rounded-lg text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors ${
                numericAmount <= 0
                  ? 'bg-slate-100 border border-slate-200 text-slate-400 cursor-not-allowed'
                  : 'bg-blue-600 hover:bg-blue-700 text-white cursor-pointer'
              }`}
            >
              <Plus className="w-4 h-4" />
              <span>Masukkan ke Keranjang</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
