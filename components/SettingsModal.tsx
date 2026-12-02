"use client"

import React, { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useBodyScrollLock } from '@/hooks/useBodyScrollLock'

export interface SettingsModalTab {
  id: string
  label: string
  icon?: React.ReactNode
}

interface SettingsModalProps {
  open: boolean
  onClose: () => void
  title: string
  subtitle?: string
  tabs: SettingsModalTab[]
  activeTab: string
  onTabChange: (tabId: string) => void
  onSubmit?: (e: React.FormEvent) => void
  footer?: React.ReactNode
  maxWidthClass?: string
  children: React.ReactNode
}

export default function SettingsModal({
  open,
  onClose,
  title,
  subtitle,
  tabs,
  activeTab,
  onTabChange,
  onSubmit,
  footer,
  maxWidthClass = 'max-w-5xl',
  children
}: SettingsModalProps) {
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  useBodyScrollLock(open)

  if (!open || !mounted) return null

  const bodyContent = (
    <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
      {/* Left Minimalist Tab Sidebar */}
      <aside className="md:w-52 shrink-0 bg-slate-50/90 border-b md:border-b-0 md:border-r border-gray-200 p-2 md:p-3 flex md:flex-col gap-1 overflow-x-auto md:overflow-x-visible">
        {tabs.map(tab => {
          const isActive = tab.id === activeTab
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onTabChange(tab.id)}
              className={`flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs whitespace-nowrap transition-colors cursor-pointer text-left shrink-0 md:shrink ${
                isActive
                  ? 'bg-slate-200/80 text-slate-900 font-bold'
                  : 'text-slate-600 hover:bg-slate-100 font-medium'
              }`}
            >
              {tab.icon && (
                <span className="text-sm leading-none shrink-0 flex items-center justify-center w-4">
                  {tab.icon}
                </span>
              )}
              <span className="truncate">{tab.label}</span>
            </button>
          )
        })}
      </aside>

      {/* Right Scrollable Content Panel (only scrollable area) */}
      <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain p-5 sm:p-6">
        {children}
      </div>
    </div>
  )

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-5 bg-slate-900/60 backdrop-blur-sm overscroll-contain">
      <div
        className={`w-full ${maxWidthClass} h-[min(88vh,740px)] bg-white border border-gray-200 rounded-2xl shadow-2xl overflow-hidden flex flex-col animate-in fade-in zoom-in-95 duration-150`}
      >
        {/* Fixed Header */}
        <div className="bg-gray-50 border-b border-gray-200 px-6 py-4 flex justify-between items-center shrink-0">
          <div>
            <h3 className="font-extrabold text-sm uppercase text-gray-900 tracking-tight">
              {title}
            </h3>
            {subtitle && (
              <p className="text-[11px] font-medium text-slate-500 mt-0.5">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-lg flex items-center justify-center text-gray-400 hover:text-gray-700 hover:bg-gray-200/60 font-bold text-xs cursor-pointer transition-colors"
            aria-label="Tutup modal"
          >
            ✕
          </button>
        </div>

        {/* Form or Plain Container */}
        {onSubmit ? (
          <form onSubmit={onSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {bodyContent}
            {footer && (
              <div className="shrink-0 bg-gray-50 border-t border-gray-200 px-6 py-3.5">
                {footer}
              </div>
            )}
          </form>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {bodyContent}
            {footer && (
              <div className="shrink-0 bg-gray-50 border-t border-gray-200 px-6 py-3.5">
                {footer}
              </div>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}

