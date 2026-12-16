"use client"

import React, { useEffect, useState, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useBodyScrollLock } from '@/hooks/useBodyScrollLock'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'

export interface SettingsModalTab {
  id: string
  label: string
  icon?: React.ReactNode
  subtitle?: string
  badge?: string
  group?: string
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
  const [mobileView, setMobileView] = useState<'list' | 'detail'>('list')
  const [isMobileViewport, setIsMobileViewport] = useState(false)
  const prevOpenRef = useRef(false)

  useEffect(() => {
    setMounted(true)
    const checkViewport = () => {
      setIsMobileViewport(window.innerWidth < 768)
    }
    checkViewport()
    window.addEventListener('resize', checkViewport)
    return () => window.removeEventListener('resize', checkViewport)
  }, [])

  // Reset mobile drill-down to grouped menu list whenever modal transitions open
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (justOpened) {
      setMobileView('list')
    }
  }, [open])

  useBodyScrollLock(open)
  useModalBackHandler(open, onClose)
  useModalBackHandler(open && isMobileViewport && mobileView === 'detail', () => {
    setMobileView('list')
  })

  // Group tabs by optional `group` key while preserving order
  const groupedTabs = useMemo(() => {
    const groups: Array<{ groupName: string | null; items: SettingsModalTab[] }> = []
    const groupMap = new Map<string, SettingsModalTab[]>()

    for (const tab of tabs) {
      const key = tab.group || '__default__'
      if (!groupMap.has(key)) {
        const arr: SettingsModalTab[] = []
        groupMap.set(key, arr)
        groups.push({ groupName: tab.group || null, items: arr })
      }
      groupMap.get(key)!.push(tab)
    }
    return groups
  }, [tabs])

  const activeTabObj = useMemo(
    () => tabs.find((t) => t.id === activeTab) || tabs[0],
    [tabs, activeTab]
  )

  if (!open || !mounted) return null

  const handleSelectTab = (tabId: string) => {
    onTabChange(tabId)
    if (isMobileViewport) {
      setMobileView('detail')
    }
  }

  const renderGroupedMenu = (compact: boolean) => (
    <div className="space-y-4">
      {groupedTabs.map((grp, gIdx) => (
        <div key={grp.groupName || `grp-${gIdx}`} className="space-y-1.5">
          {grp.groupName && (
            <div className="px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              {grp.groupName}
            </div>
          )}
          <div className="bg-white border border-slate-200/90 rounded-xl overflow-hidden divide-y divide-slate-100 shadow-2xs">
            {grp.items.map((tab) => {
              const isActive = tab.id === activeTab
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleSelectTab(tab.id)}
                  className={`w-full flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                    compact ? 'px-3 py-2.5' : 'px-4 py-3.5 min-h-[52px]'
                  } ${
                    !isMobileViewport && isActive
                      ? 'bg-blue-50/80 text-blue-700'
                      : 'bg-white hover:bg-slate-50 active:bg-slate-100 text-slate-800'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    {tab.icon && (
                      <span
                        className={`w-7 h-7 rounded-lg flex items-center justify-center text-sm shrink-0 ${
                          !isMobileViewport && isActive
                            ? 'bg-blue-100 text-blue-700'
                            : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {tab.icon}
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <div
                        className={`text-[13px] truncate ${
                          !isMobileViewport && isActive ? 'font-semibold text-blue-700' : 'font-medium text-slate-800'
                        }`}
                      >
                        {tab.label}
                      </div>
                      {tab.subtitle && (
                        <div className="text-[11px] text-slate-500 truncate mt-0.5">
                          {tab.subtitle}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {tab.badge && (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-600">
                        {tab.badge}
                      </span>
                    )}
                    <svg
                      className={`w-4 h-4 ${
                        !isMobileViewport && isActive ? 'text-blue-500' : 'text-slate-400'
                      }`}
                      viewBox="0 0 20 20"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <path
                        fillRule="evenodd"
                        d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z"
                        clipRule="evenodd"
                      />
                    </svg>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )

  const bodyContent = (
    <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden bg-slate-50/70">
      {/* Left Sidebar (Tablet & Desktop >= 768px) */}
      <aside className="hidden md:block md:w-64 lg:w-68 shrink-0 bg-slate-50/90 border-r border-slate-200 p-3.5 overflow-y-auto overscroll-contain">
        {renderGroupedMenu(true)}
      </aside>

      {/* Mobile View 1: iOS/Zoho Grouped List */}
      {isMobileViewport && mobileView === 'list' ? (
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 bg-slate-50">
          {renderGroupedMenu(false)}
        </div>
      ) : (
        /* Tablet/Desktop Content OR Mobile View 2: Detail Panel */
        <div className="flex-1 min-w-0 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-6 bg-white md:bg-slate-50/40">
          {children}
        </div>
      )}
    </div>
  )

  const showMobileDetailHeader = isMobileViewport && mobileView === 'detail'

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-0 md:p-4 bg-slate-900/55 backdrop-blur-xs overscroll-contain">
      <div
        role="dialog"
        aria-modal="true"
        className={`w-full ${maxWidthClass} h-[100dvh] md:h-[min(88vh,740px)] bg-white md:border md:border-slate-200 md:rounded-2xl shadow-2xl overflow-hidden flex flex-col animate-in fade-in duration-150`}
        style={{
          paddingTop: isMobileViewport ? 'env(safe-area-inset-top, 0px)' : undefined,
          paddingBottom: isMobileViewport ? 'env(safe-area-inset-bottom, 0px)' : undefined
        }}
      >
        {/* Fixed Header */}
        <div className="bg-white border-b border-slate-200 px-4 sm:px-6 py-3.5 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {showMobileDetailHeader && (
              <button
                type="button"
                onClick={() => setMobileView('list')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 -ml-1 rounded-lg text-xs font-semibold text-blue-600 hover:bg-blue-50 active:bg-blue-100 cursor-pointer shrink-0"
              >
                <svg className="w-4 h-4" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                  <path
                    fillRule="evenodd"
                    d="M12.79 5.23a.75.75 0 01-.02 1.06L8.832 10l3.938 3.71a.75.75 0 11-1.04 1.08l-4.5-4.25a.75.75 0 010-1.08l4.5-4.25a.75.75 0 011.06.02z"
                    clipRule="evenodd"
                  />
                </svg>
                Menu
              </button>
            )}
            <div className="min-w-0">
              <h3 className="font-bold text-sm sm:text-[15px] text-slate-900 tracking-tight truncate">
                {showMobileDetailHeader ? activeTabObj?.label || title : title}
              </h3>
              {!showMobileDetailHeader && subtitle && (
                <p className="text-[11px] font-medium text-slate-500 mt-0.5 truncate">{subtitle}</p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 font-semibold text-sm cursor-pointer transition-colors shrink-0"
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
              <div className="shrink-0 bg-white border-t border-slate-200 px-4 sm:px-6 py-3">
                {footer}
              </div>
            )}
          </form>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {bodyContent}
            {footer && (
              <div className="shrink-0 bg-white border-t border-slate-200 px-4 sm:px-6 py-3">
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
