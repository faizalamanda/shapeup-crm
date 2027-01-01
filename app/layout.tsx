"use client"
import { Inter } from 'next/font/google'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { logoutAction } from '@/app/auth/actions'
import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { supabase } from '@/lib/supabase'
import { canAccessPath } from '@/lib/permissions'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import "./globals.css"
import BusinessOnboarding from '@/components/BusinessOnboarding'
import { UserProvider, UserContextType } from '@/components/UserContext'
import { useMobileBackToHome } from '@/hooks/useMobileBackToHome'
import {
  shouldShowBusinessLoadErrorScreen,
  shouldShowBusinessOnboarding,
} from '@/lib/localCacheGuards'
import {
  shouldRedirectToBillingPayment,
  shouldShowGracePeriodBanner,
} from '@/lib/subscriptionHelper'
import { shouldRedirectPurePartnerToPortal } from '@/lib/partnerHelper'

const inter = Inter({ subsets: ['latin'] })

type MenuItem = {
  name: string
  href: string
  icon: React.ReactNode
  group: number
  children?: { name: string; href: string }[]
}

function getGlobalActiveChildHref(items: MenuItem[], pathname: string): string | null {
  let bestMatch: string | null = null
  for (const item of items) {
    if (!item.children || item.children.length === 0) continue
    for (const child of item.children) {
      const isExact = pathname === child.href
      const isPrefix = child.href !== '/' && pathname.startsWith(`${child.href}/`)
      if (isExact || isPrefix) {
        if (!bestMatch || child.href.length > bestMatch.length) {
          bestMatch = child.href
        }
      }
    }
  }
  return bestMatch
}

function getActiveChildHref(
  children: { name: string; href: string }[] | undefined,
  pathname: string,
  globalBestMatch?: string | null
): string | null {
  if (!children || children.length === 0) return null
  if (globalBestMatch !== undefined) {
    if (!globalBestMatch) return null
    return children.some(child => child.href === globalBestMatch) ? globalBestMatch : null
  }
  let bestMatch: string | null = null
  for (const child of children) {
    const isExact = pathname === child.href
    const isPrefix = child.href !== '/' && pathname.startsWith(`${child.href}/`)
    if (isExact || isPrefix) {
      if (!bestMatch || child.href.length > bestMatch.length) {
        bestMatch = child.href
      }
    }
  }
  return bestMatch
}

const Icons = {
  onboarding: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10"/>
      <polygon points="12 8 8 16 16 16 12 8"/>
    </svg>
  ),
  overview: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/>
      <rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>
    </svg>
  ),
  customers: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
      <circle cx="9" cy="7" r="4"/>
      <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
      <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
    </svg>
  ),
  contacts: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/>
      <circle cx="12" cy="9" r="2.5"/>
      <path d="M8.5 15a3.5 3.5 0 0 1 7 0"/>
    </svg>
  ),
  employees: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
      <circle cx="9" cy="7" r="4"/>
      <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
      <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
    </svg>
  ),
  orders: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/>
      <line x1="3" y1="6" x2="21" y2="6"/>
      <path d="M16 10a4 4 0 0 1-8 0"/>
    </svg>
  ),
  marketing: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>
    </svg>
  ),
  input: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
    </svg>
  ),
  business: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/>
    </svg>
  ),
  products: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>
      <polyline points="3.27 6.96 12 12.01 20.73 6.96"/>
      <line x1="12" y1="22.08" x2="12" y2="12"/>
    </svg>
  ),
  settings: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3"/>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
    </svg>
  ),
  logout: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
      <polyline points="16 17 21 12 16 7"/>
      <line x1="21" y1="12" x2="9" y2="12"/>
    </svg>
  ),
  menu: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>
    </svg>
  ),
  close: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
    </svg>
  ),
  chevronDown: (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="6 9 12 15 18 9"/>
    </svg>
  ),
  pemasukan: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="12" y1="1" x2="12" y2="23"/>
      <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
    </svg>
  ),
  expenses: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="5" width="20" height="14" rx="2"/>
      <line x1="2" y1="10" x2="22" y2="10"/>
    </svg>
  ),
  inbox: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
    </svg>
  ),
  accounting: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="20" x2="18" y2="10"/>
      <line x1="12" y1="20" x2="12" y2="4"/>
      <line x1="6" y1="20" x2="6" y2="14"/>
    </svg>
  ),
  pipeline: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="5" height="18" rx="1"/>
      <rect x="11" y="3" width="5" height="12" rx="1"/>
      <rect x="19" y="3" width="5" height="8" rx="1"/>
    </svg>
  ),
  reports: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 3v18h18"/>
      <path d="m19 9-5 5-4-4-3 3"/>
    </svg>
  ),
  purchases: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="9" cy="21" r="1"/>
      <circle cx="20" cy="21" r="1"/>
      <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/>
    </svg>
  ),
  inventory: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M22 8.35V20a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8.35A2 2 0 0 1 3.26 6.5l8-3.2a2 2 0 0 1 1.48 0l8 3.2A2 2 0 0 1 22 8.35Z"/>
      <path d="M6 18h12"/>
      <path d="M6 14h12"/>
      <rect width="12" height="12" x="6" y="10"/>
    </svg>
  ),
}

const menuItems: MenuItem[] = [
  // Group 1 — Beranda & Laporan
  { name: 'Onboarding', href: '/onboarding', icon: Icons.onboarding, group: 1 },
  {
    name: 'Laporan', href: '/dashboard', icon: Icons.reports, group: 1,
    children: [
      { name: 'Overview',            href: '/dashboard' },
      { name: 'Profit Dashboard',    href: '/reports/profit' },
      { name: 'Cash Flow Dashboard', href: '/reports/cash-flow' },
      { name: 'Revenue',             href: '/reports/revenue' },
      { name: 'Orders',              href: '/reports/orders' },
      { name: 'Pelanggan',           href: '/reports/customers' },
      { name: 'Retensi Pelanggan',   href: '/reports/customer-retention' },
      { name: 'Product Performance', href: '/reports/product-performance' },
      { name: 'Laporan Laba Rugi',   href: '/accounting/profit-loss' },
      { name: 'Neraca Keuangan',     href: '/accounting/balance-sheet' },
      { name: 'Laporan Arus Kas',    href: '/accounting/cash-flow' },
    ],
  },

  // Group 2 — Operasional Inti
  {
    name: 'Penjualan', href: '/orders', icon: Icons.pemasukan, group: 2,
    children: [
      { name: 'Orders',   href: '/orders' },
      { name: 'Invoices', href: '/orders/invoices' },
      { name: 'POS',      href: '/pos' },
    ],
  },
  {
    name: 'Pembelian', href: '/purchases', icon: Icons.purchases, group: 2,
    children: [
      { name: 'Daftar Pembelian',     href: '/purchases' },
      { name: 'Pembayaran Pembelian', href: '/purchases/payments' },
      { name: 'Pemasok (Suppliers)',  href: '/suppliers' },
    ],
  },
  { name: 'Biaya (Pengeluaran)', href: '/expenses', icon: Icons.expenses, group: 2 },
  {
    name: 'Stok & Gudang', href: '/inventory/reports', icon: Icons.inventory, group: 2,
    children: [
      { name: 'Stok & Mutasi', href: '/inventory/reports' },
      { name: 'Stock Opname',  href: '/stock-opname' },
      { name: 'Retur & RMA',   href: '/products/rma' },
    ],
  },

  // Group 3 — Data Master, Keuangan & Tim
  {
    name: 'Produk', href: '/products', icon: Icons.products, group: 3,
    children: [
      { name: 'Daftar Produk',        href: '/products' },
      { name: 'Impor Produk & Resep', href: '/products/import' },
    ],
  },
  { name: 'Kontak (Beta)', href: '/contacts', icon: Icons.contacts, group: 3 },
  {
    name: 'Customer', href: '/customers', icon: Icons.customers, group: 3,
    children: [
      { name: 'Customer List',     href: '/customers' },
      { name: 'Returning Cohort',  href: '/customers/cohorts/returning' },
      { name: 'Product Retention', href: '/customers/product-retention' },
      { name: '⭐ Loyalty Program', href: '/customers/loyalty' },
    ],
  },
  {
    name: 'Akuntansi', href: '/accounting/transactions', icon: Icons.accounting, group: 3,
    children: [
      { name: 'Pembayaran & Kas',   href: '/accounting/payments' },
      { name: 'Pajak & Setoran',    href: '/accounting/taxes' },
      { name: 'Transaksi & Jurnal', href: '/accounting/transactions' },
      { name: 'Bagan Akun (COA)',   href: '/accounting/coa' },
    ],
  },
  { name: 'Karyawan & Gaji', href: '/employees', icon: Icons.employees, group: 3 },

  // Group 4 — Pertumbuhan & Komunikasi
  { name: 'Marketing', href: '/marketing', icon: Icons.marketing, group: 4 },
  { name: 'Pipeline',  href: '/pipeline',  icon: Icons.pipeline,  group: 4 },
  {
    name: 'Inbox / Chat', href: '/inbox', icon: Icons.inbox, group: 4,
    children: [
      { name: 'WABA Official', href: '/inbox' },
      { name: 'kirim.dev',     href: '/inbox/kirimdev' },
    ],
  },
]

import { AppUserProvider, useUserContext } from '@/components/UserContext'

const SUPABASE_PRECONNECT_ORIGIN = (() => {
  try {
    const raw = process.env.NEXT_PUBLIC_SUPABASE_URL
    return raw ? new URL(raw).origin : null
  } catch {
    return null
  }
})()

function PWAHead() {
  return (
    <head>
      <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
      {SUPABASE_PRECONNECT_ORIGIN && (
        <>
          <link rel="preconnect" href={SUPABASE_PRECONNECT_ORIGIN} crossOrigin="" />
          <link rel="dns-prefetch" href={SUPABASE_PRECONNECT_ORIGIN} />
        </>
      )}
      <link rel="manifest" href="/manifest.json" />
      <meta name="theme-color" content="#18181b" />
      <meta name="mobile-web-app-capable" content="yes" />
      <meta name="apple-mobile-web-app-capable" content="yes" />
      <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
      <meta name="apple-mobile-web-app-title" content="ShapeUp CRM" />
      <link rel="apple-touch-icon" href="/icon-192.png" />
    </head>
  )
}

function LayoutContent({ children }: { children: React.ReactNode }) {
  const {
    userProfile,
    activeBusiness,
    businesses,
    currentUserRole,
    currentUserPermissions,
    isOwner,
    hasStaffAssignment,
    hasPartnerProfile,
    isWabaActive,
    subscription,
    subscriptionVerified,
    bizLoading,
    businessLoadStatus,
    businessLoadError,
    isLoggingOut,
    isOffline,
    refreshProfile,
    handleLogout,
    handleSwitchBusiness,
  } = useUserContext()

  const pathname = usePathname()
  const noSidebar = [
    "/login",
    "/register",
    "/",
    "/forgot-password",
    "/reset-password",
    "/offline",
    "/billing",
    "/partner",
  ].includes(pathname) ||
    pathname.startsWith("/billing/") ||
    pathname.startsWith("/partner/") ||
    pathname.startsWith("/pos") ||
    pathname === "/orders/pos"

  const isSuperadmin = isPlatformSuperadmin(userProfile?.email)

  const allowCreateBusinessFromPartner =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('create_business') === '1'

  const mustRedirectPurePartner = shouldRedirectPurePartnerToPortal({
    businessLoadStatus,
    businessesCount: businesses.length,
    hasPartnerProfile,
    isOffline,
    isLoggingOut,
    pathname,
    allowCreateBusiness: allowCreateBusinessFromPartner,
  })

  useEffect(() => {
    if (mustRedirectPurePartner && typeof window !== 'undefined') {
      window.location.replace('/partner')
    }
  }, [mustRedirectPurePartner])

  const mustRedirectToPayment = shouldRedirectToBillingPayment({
    pathname,
    isOffline,
    isLoggingOut,
    bizLoading,
    subscriptionVerified,
    hasUserProfile: Boolean(userProfile),
    isSuperadmin,
    subscription,
  })

  useEffect(() => {
    if (mustRedirectToPayment && typeof window !== 'undefined') {
      window.location.replace('/billing')
    }
  }, [mustRedirectToPayment])

  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false)
  const [expandedMenus, setExpandedMenus] = useState<Record<string, boolean>>({})
  const [isDropdownOpen, setIsDropdownOpen] = useState(false)
  const [retryingBizLoad, setRetryingBizLoad] = useState(false)

  const canAccessOverviewRef = useRef(false)
  canAccessOverviewRef.current = canAccessPath('/dashboard', {
    role: currentUserRole,
    permissions: currentUserPermissions,
    isWabaActive,
  })

  // Enable native mobile back button navigation to onboarding hub and parent routes
  useMobileBackToHome()

  // Register App Shell Service Worker safely (updateViaCache: 'none') & idle pre-warm core routes
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return
    let cancelled = false

    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .catch(() => {
        // Ignore registration errors in restricted WebViews or private mode
      })

    if (businesses.length === 0 || isOffline) return

    // W3C Storage API: protect POS IndexedDB outbox & App Shell cache from low-disk eviction
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist().catch(() => {})
    }

    const sendPrewarm = () => {
      if (cancelled || navigator.onLine === false) return
      navigator.serviceWorker.ready
        .then((reg) => {
          const worker = reg.active || navigator.serviceWorker.controller
          if (worker) {
            worker.postMessage({
              type: 'PREWARM_ROUTES',
              routes: canAccessOverviewRef.current
                ? ['/onboarding', '/pos', '/dashboard']
                : ['/onboarding', '/pos'],
            })
          }
        })
        .catch(() => {})
    }

    if ('requestIdleCallback' in window) {
      const handle = (window as any).requestIdleCallback(sendPrewarm, { timeout: 4000 })
      return () => {
        cancelled = true
        if ('cancelIdleCallback' in window) {
          (window as any).cancelIdleCallback(handle)
        }
      }
    }
    const timer = setTimeout(sendPrewarm, 2500)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [businesses.length, isOffline])

  // Forward recovery flow hash (#access_token=...&type=recovery) to /reset-password if landed on other routes (e.g. root /)
  useEffect(() => {
    if (typeof window !== 'undefined' && pathname !== '/reset-password') {
      const hash = window.location.hash
      if (hash && (hash.includes('type=recovery') || (hash.includes('access_token=') && hash.includes('type=recovery')))) {
        window.location.replace(`/reset-password${hash}`)
      }
    }
  }, [pathname])

  // Prevent background scrolling when mobile menu is open
  useEffect(() => {
    if (isMobileMenuOpen) {
      document.body.style.overflow = 'hidden'
      document.documentElement.style.overflow = 'hidden'
    } else {
      document.body.style.overflow = ''
      document.documentElement.style.overflow = ''
    }
    return () => {
      document.body.style.overflow = ''
      document.documentElement.style.overflow = ''
    }
  }, [isMobileMenuOpen])

  useEffect(() => {
    const updated: Record<string, boolean> = {}
    const globalBestChildHref = getGlobalActiveChildHref(menuItems, pathname)
    menuItems.forEach(item => {
      if (item.children) {
        const activeChildHref = getActiveChildHref(item.children, pathname, globalBestChildHref)
        if (activeChildHref) {
          updated[item.name] = true
        }
      }
    })
    setExpandedMenus(prev => ({ ...prev, ...updated }))
    setIsMobileMenuOpen(false)
  }, [pathname])

  // Close switcher dropdown on click outside
  useEffect(() => {
    if (!isDropdownOpen) return
    const closeDropdown = () => setIsDropdownOpen(false)
    window.addEventListener('click', closeDropdown)
    return () => window.removeEventListener('click', closeDropdown)
  }, [isDropdownOpen])

  // Dynamic menu filtering based on permissions using centralized canAccessPath
  const allowedMenuItems = useMemo(() => {
    const fullList = menuItems.map(item => {
      if (item.children) {
        const validChildren = item.children.filter(child =>
          canAccessPath(child.href, {
            role: currentUserRole,
            permissions: currentUserPermissions,
            isWabaActive,
          })
        )
        return { ...item, children: validChildren }
      }
      return item
    })

    return fullList.filter(item => {
      if (item.children) {
        return item.children.length > 0
      }
      return canAccessPath(item.href, {
        role: currentUserRole,
        permissions: currentUserPermissions,
        isWabaActive,
      })
    })
  }, [currentUserRole, currentUserPermissions, isWabaActive])

  // Route protection path check using centralized canAccessPath
  const isAllowedPath = useMemo(() => {
    if (noSidebar || isLoggingOut) return true
    if (bizLoading && (!userProfile || !currentUserRole)) return false
    return canAccessPath(pathname, {
      role: currentUserRole,
      permissions: currentUserPermissions,
      isWabaActive,
      email: userProfile?.email,
      isOwner,
      hasStaffAssignment,
      hasExistingPartnerProfile: hasPartnerProfile,
    })
  }, [pathname, currentUserRole, currentUserPermissions, noSidebar, bizLoading, isLoggingOut, isWabaActive, userProfile?.email, isOwner, hasStaffAssignment, hasPartnerProfile])

  const accessDeniedScreen = (
    <div className="min-h-[70vh] bg-[#f4f1ea] p-4 md:p-8 text-[#2e2e2e] flex items-center justify-center">
      <div className="bg-white border-4 border-black p-10 text-center space-y-6 shadow-[8px_8px_0px_0px_rgba(0,0,0,1)] max-w-xl">
        <div className="w-16 h-16 bg-red-100 border-4 border-black flex items-center justify-center text-3xl mx-auto rounded-full">
          🚫
        </div>
        <h2 className="text-3xl font-black uppercase italic tracking-tight text-slate-900 leading-none">
          Akses Ditolak
        </h2>
        <p className="text-sm font-bold text-slate-600 uppercase tracking-widest leading-relaxed">
          Anda tidak memiliki hak akses (izin) untuk membuka modul ini.
        </p>
        <div className="pt-4">
          <Link 
            href={currentUserPermissions.includes('manage_employees_salary') ? "/employees" : "/onboarding"} 
            className="inline-block bg-black text-white font-black uppercase text-xs tracking-widest px-8 py-4 border-4 border-black hover:bg-yellow-200 hover:text-black transition-all shadow-[4px_4px_0px_0px_rgba(0,0,0,1)] hover:shadow-none hover:translate-x-[4px] hover:translate-y-[4px]"
          >
            Kembali ke Halaman Utama
          </Link>
        </div>
      </div>
    </div>
  )

  if (mustRedirectToPayment) {
    return (
      <html lang="en" suppressHydrationWarning>
        <PWAHead />
        <body className={inter.className} style={{ background: '#0F172A', color: '#FFFFFF' }}>
          <div className="min-h-screen flex flex-col items-center justify-center p-6 text-center">
            <div className="w-14 h-14 bg-amber-500 rounded-2xl flex items-center justify-center text-slate-950 font-black text-2xl shadow-lg mb-5">
              💳
            </div>
            <h2 className="text-lg font-extrabold text-white tracking-tight mb-2">
              Masa Langganan Berakhir
            </h2>
            <p className="text-sm text-slate-300 max-w-sm">
              Mengarahkan Anda ke halaman pembayaran untuk memperpanjang akses akun...
            </p>
          </div>
        </body>
      </html>
    )
  }

  if (noSidebar) {
    return (
      <html lang="en" suppressHydrationWarning>
        <PWAHead />
        <body className={inter.className}>
          {children}
        </body>
      </html>
    )
  }

  // Intercept layout to display logout screen during logout
  if (isLoggingOut) {
    return (
      <html lang="en" suppressHydrationWarning>
        <PWAHead />
        <body className={inter.className} style={{ background: '#0F172A', color: '#FFFFFF' }}>
          <div className="min-h-screen flex flex-col items-center justify-center p-6 text-center">
            <div className="w-14 h-14 bg-gradient-to-br from-red-500 to-amber-500 rounded-2xl flex items-center justify-center text-white font-black text-2xl shadow-xl shadow-red-500/20 mb-6 animate-pulse">
              👋
            </div>
            <h2 className="text-xl font-extrabold text-slate-100 tracking-tight mb-2">
              ShapeUp CRM
            </h2>
            <p className="text-sm text-slate-400 font-medium tracking-wide flex items-center justify-center gap-2">
              <svg className="w-4 h-4 animate-spin text-red-500" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
              </svg>
              <span>Sedang keluar dari akun...</span>
            </p>
          </div>
        </body>
      </html>
    )
  }

  // Intercept layout to display loading screen on initial login when cache is empty
  if (
    (bizLoading && (!userProfile || !currentUserRole)) ||
    (businessLoadStatus === 'loading' && businesses.length === 0)
  ) {
    return (
      <html lang="en" suppressHydrationWarning>
        <PWAHead />
        <body className={inter.className} style={{ background: '#0F172A', color: '#FFFFFF' }}>
          <div className="min-h-screen flex flex-col items-center justify-center p-6 text-center">
            <div className="w-14 h-14 bg-blue-600 rounded-2xl flex items-center justify-center text-white font-black text-2xl shadow-lg mb-6 animate-pulse">
              S
            </div>
            <h2 className="text-xl font-extrabold text-slate-100 tracking-tight mb-2">
              ShapeUp CRM
            </h2>
            <p className="text-sm text-slate-400 font-medium tracking-wide flex items-center justify-center gap-2">
              <svg className="w-4 h-4 animate-spin text-blue-500" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
              </svg>
              <span>Memuat profil & hak akses user...</span>
            </p>
          </div>
        </body>
      </html>
    )
  }

  // Intercept layout to display actionable retry screen when network/timeout failed and no local cache exists
  if (
    shouldShowBusinessLoadErrorScreen({
      businessLoadStatus,
      businessesCount: businesses.length,
      isOffline,
      isLoggingOut,
    })
  ) {
    return (
      <html lang="en" suppressHydrationWarning>
        <PWAHead />
        <body className={inter.className} style={{ background: '#0F172A', color: '#FFFFFF' }}>
          <div className="min-h-screen flex items-center justify-center p-6">
            <div className="w-full max-w-md bg-slate-900 border border-slate-700 rounded-2xl p-7 text-center space-y-5">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-extrabold uppercase tracking-wider bg-amber-400 text-slate-950">
                {isOffline ? 'Mode Offline' : 'Koneksi Lambat / Terputus'}
              </div>

              <h2 className="text-xl font-extrabold text-white tracking-tight">
                Gagal Memuat Data Bisnis
              </h2>

              <p className="text-sm text-slate-300 leading-relaxed">
                {businessLoadError || 'Koneksi ke server sedang tidak stabil. Data bisnis Anda tetap aman—silakan coba muat ulang setelah jaringan membaik.'}
              </p>

              <div className="flex flex-col gap-3 pt-1">
                <button
                  type="button"
                  disabled={retryingBizLoad}
                  onClick={async () => {
                    setRetryingBizLoad(true)
                    try {
                      await refreshProfile(true)
                    } finally {
                      setRetryingBizLoad(false)
                    }
                  }}
                  className="w-full min-h-[46px] px-4 rounded-xl bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white font-bold text-sm transition-colors cursor-pointer disabled:opacity-60"
                >
                  {retryingBizLoad ? 'Sedang Memuat Ulang...' : 'Coba Muat Ulang'}
                </button>

                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="w-full min-h-[44px] px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-600 font-bold text-sm transition-colors cursor-pointer"
                >
                  Segarkan Halaman
                </button>

                <button
                  type="button"
                  onClick={() => handleLogout()}
                  className="w-full min-h-[44px] px-4 rounded-xl bg-transparent hover:bg-slate-800 text-slate-300 font-semibold text-xs transition-colors cursor-pointer"
                >
                  Keluar (Logout)
                </button>
              </div>
            </div>
          </div>
        </body>
      </html>
    )
  }

  // Intercept layout for Pure Partners (0 businesses + active partner profile) so they NEVER see BusinessOnboarding
  if (mustRedirectPurePartner) {
    return (
      <html lang="en" suppressHydrationWarning>
        <PWAHead />
        <body className={inter.className} style={{ background: '#0F172A', color: '#FFFFFF' }}>
          <div className="min-h-screen flex flex-col items-center justify-center p-6 text-center">
            <div className="w-14 h-14 bg-indigo-600 rounded-2xl flex items-center justify-center text-white font-black text-2xl shadow-lg mb-5">
              🤝
            </div>
            <h2 className="text-lg font-extrabold text-white tracking-tight mb-2">
              ShapeUp Partner Portal
            </h2>
            <p className="text-sm text-slate-300 max-w-sm">
              Mengarahkan Anda ke Portal Partner...
            </p>
          </div>
        </body>
      </html>
    )
  }

  // Intercept layout to display onboarding ONLY when server confirmed 200 OK with 0 businesses & not offline
  if (
    shouldShowBusinessOnboarding({
      businessLoadStatus,
      businessesCount: businesses.length,
      isOffline,
      isLoggingOut,
    })
  ) {
    return (
      <html lang="en" suppressHydrationWarning>
        <PWAHead />
        <body className={inter.className}>
          <BusinessOnboarding onLogout={handleLogout} />
        </body>
      </html>
    )
  }

  return (
    <html lang="en" suppressHydrationWarning>
      <PWAHead />
      <body className={inter.className} style={{ display: 'flex', minHeight: '100vh', background: 'var(--su-bg)', color: 'var(--su-text)' }}>

        {/* ── SIDEBAR ────────────────────────────────────────────────────── */}
        <aside style={{
          width: '240px',
          background: 'var(--su-sidebar-bg)',
          display: 'flex',
          flexDirection: 'column',
          position: 'fixed',
          top: 0,
          bottom: 0,
          left: 0,
          zIndex: isMobileMenuOpen ? 50 : 30,
          transition: 'transform 0.25s ease',
        }}
          className={`${isMobileMenuOpen ? 'translate-x-0' : '-translate-x-full'} lg:translate-x-0`}
        >
          {/* Logo */}
          <div style={{ padding: '20px 16px 16px', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <Link href="/onboarding" onClick={() => setIsMobileMenuOpen(false)} style={{ display: 'flex', alignItems: 'center', gap: '10px', textDecoration: 'none' }}>
                {/* Logo mark */}
                <div style={{
                  width: '32px', height: '32px',
                  background: 'linear-gradient(135deg, #2563EB 0%, #F59E0B 100%)',
                  borderRadius: '8px',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontWeight: 900, fontSize: '14px', color: 'white',
                  flexShrink: 0,
                  boxShadow: '0 4px 12px rgba(37,99,235,0.4)',
                }}>S</div>
                <div>
                  <div style={{ fontSize: '14px', fontWeight: 800, color: '#FFFEF9', letterSpacing: '-0.01em', lineHeight: 1.1 }}>ShapeUp</div>
                  <div style={{ fontSize: '9px', fontWeight: 600, color: 'rgba(255,254,249,0.35)', letterSpacing: '0.18em', textTransform: 'uppercase' }}>CRM</div>
                </div>
              </Link>
              <button onClick={() => setIsMobileMenuOpen(false)} className="lg:hidden"
                style={{ color: 'rgba(255,255,255,0.4)', padding: '4px', background: 'none', border: 'none', cursor: 'pointer', borderRadius: '6px' }}>
                {Icons.close}
              </button>
            </div>
          </div>

          {/* Business Switcher (WaveApps style) */}
          <div style={{ padding: '12px 16px', borderBottom: '1px solid rgba(255,255,255,0.06)', position: 'relative' }}>
            <button
              onClick={(e) => {
                e.stopPropagation()
                setIsDropdownOpen(!isDropdownOpen)
              }}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '8px 12px',
                background: 'rgba(255,255,255,0.05)',
                border: '1px solid rgba(255,255,255,0.1)',
                borderRadius: '8px',
                color: '#FFFEF9',
                cursor: 'pointer',
                textAlign: 'left',
                outline: 'none',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
                <span style={{ fontSize: '14px', flexShrink: 0 }}>🏢</span>
                <span style={{ 
                  fontSize: '11px', 
                  fontWeight: 800, 
                  textTransform: 'uppercase', 
                  letterSpacing: '0.05em',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  display: 'block',
                  flex: 1,
                  color: bizLoading ? 'rgba(255,254,249,0.3)' : undefined,
                }}>
                  {activeBusiness ? activeBusiness.name : (bizLoading ? 'Memuat...' : 'Pilih Bisnis')}
                </span>
              </div>
              <span style={{ 
                transform: isDropdownOpen ? 'rotate(180deg)' : 'rotate(0deg)', 
                transition: 'transform 0.2s',
                display: 'flex',
                alignItems: 'center',
                opacity: 0.6,
                flexShrink: 0,
              }}>
                {Icons.chevronDown}
              </span>
            </button>

            {/* Dropdown Menu */}
            {isDropdownOpen && (
              <div 
                onClick={(e) => e.stopPropagation()}
                style={{
                  position: 'absolute',
                  top: '100%',
                  left: '16px',
                  right: '16px',
                  marginTop: '6px',
                  background: '#1C1C1A',
                  border: '2px solid #000',
                  borderRadius: '8px',
                  boxShadow: '8px 8px 0px 0px rgba(0,0,0,0.15)',
                  zIndex: 60,
                  maxHeight: '220px',
                  overflowY: 'auto',
                  padding: '6px 0',
                }}
              >
                <div style={{ padding: '6px 12px', fontSize: '9px', fontWeight: 850, color: 'rgba(255,254,249,0.4)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                  Unit Bisnis Anda
                </div>
                {businesses.length === 0 ? (
                  <div style={{ padding: '8px 12px', fontSize: '11px', color: 'rgba(255,254,249,0.5)', fontStyle: 'italic' }}>
                    Belum ada bisnis
                  </div>
                ) : (
                  businesses.map((biz) => {
                    const isActive = activeBusiness?.id === biz.id
                    return (
                      <button
                        key={biz.id}
                        onClick={() => {
                          handleSwitchBusiness(biz.id)
                          setIsDropdownOpen(false)
                          setIsMobileMenuOpen(false)
                        }}
                        style={{
                          width: '100%',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '8px 12px',
                          background: isActive ? 'rgba(245,158,11,0.15)' : 'transparent',
                          border: 'none',
                          color: isActive ? '#F59E0B' : 'rgba(255,254,249,0.7)',
                          fontSize: '11px',
                          fontWeight: isActive ? 800 : 600,
                          cursor: 'pointer',
                          textAlign: 'left',
                          transition: 'all 0.15s',
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '140px' }}>{biz.name}</span>
                        {isActive && <span style={{ fontSize: '10px', color: '#F59E0B', fontWeight: 'black' }}>✓</span>}
                      </button>
                    )
                  })
                )}
                {isOwner && (
                  <>
                    <div style={{ height: '1px', background: 'rgba(255,255,255,0.08)', margin: '6px 0' }} />
                    <Link
                      href="/settings/business?create=true"
                      onClick={() => {
                        setIsDropdownOpen(false)
                        setIsMobileMenuOpen(false)
                      }}
                      style={{
                        display: 'block',
                        padding: '8px 12px',
                        color: '#F59E0B',
                        fontSize: '10px',
                        fontWeight: 800,
                        textDecoration: 'none',
                        textTransform: 'uppercase',
                        letterSpacing: '0.05em',
                      }}
                    >
                      ➕ Buat Bisnis Baru
                    </Link>
                  </>
                )}
                {(isOwner || currentUserRole === 'admin') && (
                  <>
                    {!isOwner && <div style={{ height: '1px', background: 'rgba(255,255,255,0.08)', margin: '6px 0' }} />}
                    <Link
                      href="/settings/business"
                      onClick={() => {
                        setIsDropdownOpen(false)
                        setIsMobileMenuOpen(false)
                      }}
                      style={{
                        display: 'block',
                        padding: '8px 12px',
                        color: 'rgba(255,254,249,0.5)',
                        fontSize: '10px',
                        fontWeight: 800,
                        textDecoration: 'none',
                        textTransform: 'uppercase',
                        letterSpacing: '0.05em',
                      }}
                    >
                      ⚙️ Kelola Bisnis
                    </Link>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Nav */}
          <nav style={{ flex: 1, overflowY: 'auto', padding: '12px 8px' }}>
            {(() => {
              const globalBestChildHref = getGlobalActiveChildHref(allowedMenuItems, pathname)
              return allowedMenuItems.map((item, idx) => {
              const showDivider = idx > 0 && allowedMenuItems[idx - 1].group !== item.group
              const activeChildHref = getActiveChildHref(item.children, pathname, globalBestChildHref)
              const isActive = item.children && item.children.length > 0
                ? Boolean(activeChildHref)
                : pathname === item.href || (item.href !== '/' && item.href !== '#' && pathname.startsWith(`${item.href}/`))
              const showChildren = Boolean(item.children?.length && expandedMenus[item.name])

              return (
                <div key={item.name} style={{ marginBottom: '2px' }}>
                  {showDivider && (
                    <div
                      role="separator"
                      style={{
                        height: '1px',
                        background: 'rgba(255,255,255,0.08)',
                        margin: '10px 10px',
                      }}
                    />
                  )}
                  <Link
                    href={item.href}
                    replace={pathname !== '/onboarding'}
                    onClick={(e) => {
                      if (item.children && item.children.length > 0) {
                        e.preventDefault()
                        setExpandedMenus(prev => ({
                          ...prev,
                          [item.name]: !prev[item.name]
                        }))
                      } else {
                        setIsMobileMenuOpen(false)
                      }
                    }}
                    style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                      padding: '8px 12px', borderRadius: '7px',
                      fontSize: '12px', fontWeight: isActive ? 700 : 500,
                      textDecoration: 'none', transition: 'all 0.15s',
                      color: isActive ? '#FFFEF9' : 'rgba(255,254,249,0.5)',
                      background: isActive ? 'var(--su-sidebar-active)' : 'transparent',
                      borderLeft: isActive ? '2.5px solid #F59E0B' : '2.5px solid transparent',
                      letterSpacing: '0.01em',
                    }}
                    onMouseEnter={e => {
                      if (!isActive) {
                        (e.currentTarget as HTMLElement).style.background = 'var(--su-sidebar-hover)'
                        ;(e.currentTarget as HTMLElement).style.color = '#FFFEF9'
                      }
                    }}
                    onMouseLeave={e => {
                      if (!isActive) {
                        (e.currentTarget as HTMLElement).style.background = 'transparent'
                        ;(e.currentTarget as HTMLElement).style.color = 'rgba(255,254,249,0.5)'
                      }
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <span style={{ opacity: isActive ? 1 : 0.6, flexShrink: 0 }}>{item.icon}</span>
                      <span style={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontSize: '11px' }}>{item.name}</span>
                    </div>
                    {item.children && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          setExpandedMenus(prev => ({
                            ...prev,
                            [item.name]: !prev[item.name]
                          }))
                        }}
                        style={{
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          padding: '2px 4px',
                          display: 'flex',
                          alignItems: 'center',
                          opacity: 0.7,
                          color: 'inherit',
                          transform: expandedMenus[item.name] ? 'rotate(180deg)' : 'rotate(0deg)',
                          transition: 'transform 0.2s ease',
                        }}
                      >
                        {Icons.chevronDown}
                      </button>
                    )}
                  </Link>

                  {showChildren && (
                    <div style={{ marginLeft: '28px', paddingLeft: '12px', borderLeft: '1px solid rgba(255,255,255,0.07)', marginTop: '2px', marginBottom: '4px' }}>
                      {item.children?.map(child => {
                        const childActive = activeChildHref === child.href
                        return (
                          <Link
                            key={child.href}
                            href={child.href}
                            replace={pathname !== '/onboarding'}
                            onClick={() => setIsMobileMenuOpen(false)}
                            style={{
                              display: 'block', padding: '6px 10px', borderRadius: '6px',
                              fontSize: '10px', fontWeight: childActive ? 700 : 500,
                              textDecoration: 'none', transition: 'all 0.15s',
                              color: childActive ? '#F59E0B' : 'rgba(255,254,249,0.4)',
                              background: childActive ? 'rgba(245,158,11,0.08)' : 'transparent',
                              textTransform: 'uppercase', letterSpacing: '0.1em',
                              marginBottom: '1px',
                            }}
                          >
                            {child.name}
                          </Link>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })
            })()}
          </nav>

          {/* Bottom */}
          <div style={{ padding: '8px', borderTop: '1px solid rgba(255,255,255,0.06)' }}>
            {isOwner && (
              <Link
                href="/partner"
                onClick={() => setIsMobileMenuOpen(false)}
                style={{
                  display: 'flex', alignItems: 'center', gap: '10px',
                  padding: '8px 12px', borderRadius: '7px',
                  fontSize: '11px', fontWeight: 600, textDecoration: 'none',
                  color: pathname.startsWith('/partner') ? '#93C5FD' : 'rgba(255,254,249,0.72)',
                  background: pathname.startsWith('/partner') ? 'rgba(59,130,246,0.16)' : 'transparent',
                  textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '2px',
                  transition: 'all 0.15s',
                }}
              >
                <span style={{ fontSize: '13px' }}>🤝</span>
                Portal Partner
              </Link>
            )}
            {isPlatformSuperadmin(userProfile?.email) && (
              <Link
                href="/platform-admin"
                onClick={() => setIsMobileMenuOpen(false)}
                style={{
                  display: 'flex', alignItems: 'center', gap: '10px',
                  padding: '8px 12px', borderRadius: '7px',
                  fontSize: '11px', fontWeight: 600, textDecoration: 'none',
                  color: pathname === '/platform-admin' ? '#F59E0B' : 'rgba(255,254,249,0.7)',
                  background: pathname === '/platform-admin' ? 'rgba(245,158,11,0.12)' : 'transparent',
                  textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '2px',
                  transition: 'all 0.15s',
                }}
              >
                <span style={{ fontSize: '13px' }}>👑</span>
                Platform Analytics
              </Link>
            )}
            <Link
              href={(isOwner || currentUserRole === 'admin') ? "/settings/business" : "/settings/staff"}
              onClick={() => setIsMobileMenuOpen(false)}
              style={{
                display: 'flex', alignItems: 'center', gap: '10px',
                padding: '8px 12px', borderRadius: '7px',
                fontSize: '11px', fontWeight: 500, textDecoration: 'none',
                color: pathname.startsWith('/settings') ? '#FFFEF9' : 'rgba(255,254,249,0.4)',
                background: pathname.startsWith('/settings') ? 'var(--su-sidebar-active)' : 'transparent',
                textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '2px',
              }}
            >
              <span style={{ opacity: 0.6 }}>{Icons.settings}</span>
              Settings
            </Link>
            <button
              onClick={handleLogout}
              style={{
                display: 'flex', alignItems: 'center', gap: '10px', width: '100%',
                padding: '8px 12px', borderRadius: '7px', cursor: 'pointer',
                fontSize: '11px', fontWeight: 500,
                color: 'rgba(239,68,68,0.6)',
                background: 'none', border: 'none',
                textTransform: 'uppercase', letterSpacing: '0.06em', transition: 'all 0.15s',
              }}
              onMouseEnter={e => {
                ;(e.currentTarget as HTMLElement).style.color = '#EF4444'
                ;(e.currentTarget as HTMLElement).style.background = 'rgba(239,68,68,0.08)'
              }}
              onMouseLeave={e => {
                ;(e.currentTarget as HTMLElement).style.color = 'rgba(239,68,68,0.6)'
                ;(e.currentTarget as HTMLElement).style.background = 'none'
              }}
            >
              {Icons.logout}
              Logout
            </button>
          </div>
        </aside>

        {/* ── MAIN AREA ──────────────────────────────────────────────────── */}
        <div style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          minHeight: '100vh',
          minWidth: 0,
          paddingLeft: 'env(safe-area-inset-left, 0px)',
          paddingRight: 'env(safe-area-inset-right, 0px)',
        }} className="ml-0 lg:ml-[240px]">

          {/* Topbar */}
          <header style={{
            height: '52px', background: 'var(--su-card)',
            borderBottom: '1px solid var(--su-border)',
            position: 'sticky', top: 0, zIndex: 40, flexShrink: 0,
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '0 24px',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <button
                onClick={() => setIsMobileMenuOpen(true)}
                className="lg:hidden"
                style={{ padding: '4px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--su-text-muted)' }}
              >
                {Icons.menu}
              </button>
              <span style={{
                fontSize: '11px', fontWeight: 700,
                color: 'var(--su-text-faint)',
                textTransform: 'uppercase', letterSpacing: '0.14em',
              }}>
                {pathname.split('/').filter(Boolean).map((s, i, arr) => (
                  <span key={i}>
                    {i > 0 && <span style={{ margin: '0 6px', opacity: 0.4 }}>/</span>}
                    <span style={{ color: i === arr.length - 1 ? 'var(--su-text)' : undefined }}>
                      {s.replace(/-/g, ' ')}
                    </span>
                  </span>
                ))}
              </span>
            </div>

            {/* User chip */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div className="hidden sm:block" style={{ textAlign: 'right' }}>
                <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--su-text)', lineHeight: 1.3 }}>
                  {currentUserRole === 'admin' ? 'Owner / Admin' : 'Anggota Tim'}
                </div>
                {(subscription?.ownerUserId && userProfile?.id
                  ? subscription.ownerUserId === userProfile.id
                  : isOwner) ? (
                  <Link
                    href="/billing"
                    style={{
                      fontSize: '9px',
                      fontWeight: 700,
                      color: subscription?.isInGracePeriod ? '#D97706' : 'var(--su-accent)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.12em',
                      textDecoration: 'none',
                    }}
                  >
                    {subscription?.hasRecord
                      ? subscription.isInGracePeriod
                        ? `${subscription.planName} • Tenggang ${subscription.graceDaysRemaining ?? 0}h`
                        : subscription.effectiveStatus === 'trial' && subscription.daysRemaining !== null
                          ? `${subscription.planName} • Trial ${subscription.daysRemaining}h`
                          : subscription.planName
                      : 'Trial 30 Hari'}
                  </Link>
                ) : (
                  <div
                    style={{
                      fontSize: '9px',
                      fontWeight: 700,
                      color: subscription?.isInGracePeriod ? '#D97706' : 'var(--su-accent)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.12em',
                    }}
                  >
                    {subscription?.hasRecord ? subscription.planName : 'Aktif'}
                  </div>
                )}
              </div>
              <div style={{
                width: '32px', height: '32px', borderRadius: '50%',
                background: 'linear-gradient(135deg, #2563EB 0%, #F59E0B 100%)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontWeight: 800, fontSize: '12px', color: 'white',
                flexShrink: 0,
              }}>
                {(userProfile?.full_name || userProfile?.email || 'A').charAt(0).toUpperCase()}
              </div>
            </div>
          </header>

          {/* 7-Day Grace Period Notification Banner */}
          {shouldShowGracePeriodBanner({ isSuperadmin, subscriptionVerified, subscription }) && subscription && (() => {
            const isOwnSub = subscription.ownerUserId && userProfile?.id
              ? subscription.ownerUserId === userProfile.id
              : isOwner
            return (
              <div style={{
                background: '#FEF3C7',
                color: '#78350F',
                padding: '10px 18px',
                fontSize: '12px',
                fontWeight: 700,
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                borderBottom: '1px solid #F59E0B',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 280px', minWidth: 0 }}>
                  <span style={{ fontSize: '15px', flexShrink: 0 }}>⏳</span>
                  <span style={{ lineHeight: 1.4 }}>
                    Masa {subscription.rawStatus === 'trial' ? 'trial' : 'langganan'} paket <b>{subscription.planName}</b> telah berakhir.
                    Anda berada dalam <b>Masa Tenggang ({subscription.gracePeriodDays} hari)</b> — tersisa{' '}
                    <b>{subscription.graceDaysRemaining ?? 0} hari</b>
                    {subscription.graceEndsAt
                      ? ` (hingga ${new Date(subscription.graceEndsAt).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' })})`
                      : ''}.
                    {isOwnSub
                      ? ' Segera lakukan pembayaran agar akses tidak dialihkan ke halaman pembayaran.'
                      : ' Silakan hubungi Pemilik Bisnis untuk memperpanjang langganan.'}
                  </span>
                </div>
                {isOwnSub && (
                  <Link
                    href="/billing"
                    style={{
                      background: '#B45309',
                      color: '#FFFFFF',
                      padding: '6px 14px',
                      borderRadius: '8px',
                      fontSize: '11px',
                      fontWeight: 800,
                      textDecoration: 'none',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                  >
                    Bayar / Upgrade Sekarang →
                  </Link>
                )}
              </div>
            )
          })()}

          {/* Offline Banner Indicator */}
          {isOffline && (
            <div style={{
              background: '#F59E0B',
              color: '#0F172A',
              padding: '8px 16px',
              fontSize: '11px',
              fontWeight: 800,
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '10px',
              letterSpacing: '0.03em',
              borderBottom: '1px solid #D97706',
            }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', textTransform: 'uppercase' }}>
                <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#0F172A', display: 'inline-block' }} />
                <span>Mode Offline — Menampilkan Data Lokal</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                {canAccessPath('/pos', { role: currentUserRole, permissions: currentUserPermissions, isWabaActive }) && (
                  <Link
                    href="/pos"
                    style={{
                      background: '#0F172A',
                      color: '#FFFFFF',
                      padding: '4px 10px',
                      borderRadius: '6px',
                      fontSize: '11px',
                      fontWeight: 700,
                      textDecoration: 'none',
                    }}
                  >
                    Buka POS
                  </Link>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== 'undefined' && navigator.onLine) {
                      void refreshProfile(true)
                      window.location.reload()
                    } else {
                      alert('Perangkat masih offline. Pastikan Wi-Fi atau data seluler aktif.')
                    }
                  }}
                  style={{
                    background: '#FFFFFF',
                    color: '#0F172A',
                    padding: '4px 10px',
                    borderRadius: '6px',
                    fontSize: '11px',
                    fontWeight: 700,
                    border: '1px solid #B45309',
                    cursor: 'pointer',
                  }}
                >
                  Cek Koneksi
                </button>
              </span>
            </div>
          )}

          {/* Page content */}
          <main style={{ flex: 1, width: '100%', maxWidth: '100%', minWidth: 0, overflowX: 'clip', padding: '28px 28px 48px' }}>
            <div style={{ width: '100%', maxWidth: '1600px', minWidth: 0, margin: '0 auto' }} className="su-fade-in">
              {isAllowedPath ? children : accessDeniedScreen}
            </div>
          </main>
        </div>

        {/* Mobile overlay */}
        {isMobileMenuOpen && (
          <div
            onClick={() => setIsMobileMenuOpen(false)}
            onTouchMove={(e) => e.preventDefault()}
            style={{
              position: 'fixed', inset: 0,
              background: 'rgba(28,28,26,0.5)', backdropFilter: 'blur(2px)',
              zIndex: 40,
            }}
            className="lg:hidden su-fade-in"
          />
        )}
      </body>
    </html>
  )
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <AppUserProvider>
      <LayoutContent>{children}</LayoutContent>
    </AppUserProvider>
  )
}
