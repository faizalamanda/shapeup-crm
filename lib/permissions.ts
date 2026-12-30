/**
 * ShapeUp CRM — Centralized Access Control & Permissions Registry
 * 
 * Single source of truth for route guards, plugin activation checks,
 * and user permission validation across Sidebar, Onboarding, and Pages.
 */

import { isPlatformSuperadmin } from './platformAuth'
import { canAccessPartnerPortal } from './partnerHelper'

export const CONTACTS_BETA_OWNER_ADMIN_ONLY = true

export interface AccessContext {
  role: string | null
  permissions: string[]
  isWabaActive?: boolean
  email?: string | null
  isOwner?: boolean
  hasStaffAssignment?: boolean
  hasExistingPartnerProfile?: boolean
}

export function canAccessCustomerContacts(context: AccessContext): boolean {
  const { role, permissions = [] } = context
  if (!role) return false
  if (role === 'admin' || permissions.includes('full_access')) return true
  return (
    permissions.includes('manage_invoices') ||
    permissions.includes('view_financials_no_salary')
  )
}

export function canAccessVendorContacts(context: AccessContext): boolean {
  const { role, permissions = [] } = context
  if (!role) return false
  if (role === 'admin' || permissions.includes('full_access')) return true
  return (
    permissions.includes('manage_purchases') ||
    permissions.includes('manage_bills') ||
    permissions.includes('input_journal_expenses') ||
    permissions.includes('view_financials_no_salary')
  )
}

export function canVoidPurchasePayment(context: AccessContext): boolean {
  const { role, permissions = [], isOwner = false } = context
  if (isOwner) return true
  if (!role) return false
  if (role === 'admin' || permissions.includes('full_access')) return true
  return (
    permissions.includes('manage_bills') ||
    permissions.includes('view_financials_no_salary')
  )
}

/**
 * Checks if a given path/href is accessible based on user role, permissions,
 * and integration/plugin activation status.
 */
export function canAccessPath(href: string, context: AccessContext): boolean {
  const {
    role,
    permissions = [],
    isWabaActive = false,
    email,
    isOwner = false,
    hasStaffAssignment = false,
    hasExistingPartnerProfile = false,
  } = context

  // 0. Platform Superadmin Exclusive Guard (GMV, MAU, MRR for Platform Owner only)
  if (href.startsWith('/platform-admin')) {
    return isPlatformSuperadmin(email)
  }

  // 0b. Partner Portal Guard (BEFORE role === 'admin' override so Admin Staff are still strictly blocked!)
  if (href === '/partner/register' || href.startsWith('/partner/register/')) {
    return true
  }
  if (href === '/partner' || href.startsWith('/partner/')) {
    return canAccessPartnerPortal({
      isOwner,
      hasStaffAssignment,
      hasExistingPartnerProfile,
    })
  }

  // 1. Integration / Paid Plugin Guard
  if (href.startsWith('/inbox') && !isWabaActive) {
    return false
  }

  // 2. Public / Always accessible routes
  if (
    href.startsWith('/onboarding') ||
    href === '/' ||
    href.startsWith('/login') ||
    href.startsWith('/register') ||
    href.startsWith('/forgot-password') ||
    href.startsWith('/reset-password') ||
    href.startsWith('/offline') ||
    href.startsWith('/billing')
  ) {
    return true
  }

  // 3. Unauthenticated / Initial Loading State Fallback
  if (!role) return false

  // 4. Admin or Full Access Override (All modules accessible)
  if (role === 'admin' || permissions.includes('full_access')) {
    return true
  }

  // 5. System Settings (Staff can access /settings/staff for password & POS PIN; other settings require admin)
  if (href.startsWith('/settings/staff')) {
    return true
  }

  if (href.startsWith('/settings')) {
    return false
  }

  // 6. HR & Employees Module (Requires manage_employees_salary)
  if (href.startsWith('/employees')) {
    return permissions.includes('manage_employees_salary')
  }

  // 7. Financial Reports inside Reports Menu (Laba Rugi, Neraca, Arus Kas)
  if (
    href.startsWith('/accounting/profit-loss') ||
    href.startsWith('/accounting/balance-sheet') ||
    href.startsWith('/accounting/cash-flow')
  ) {
    return (
      permissions.includes('view_reports') ||
      permissions.includes('view_financials_no_salary')
    )
  }

  // 7b. Akuntansi Operasional (Pembayaran & Kas, Transaksi & Jurnal, COA)
  if (href.startsWith('/accounting')) {
    return permissions.includes('view_financials_no_salary')
  }

  // 8. Overview (/dashboard) & Reports Analytics Module (Owner/Admin or staff with view_reports)
  if (href === '/dashboard' || href.startsWith('/dashboard/') || href.startsWith('/reports')) {
    return permissions.includes('view_reports')
  }

  // 9. Pemasukan (Orders, Invoices, POS) & Customers
  if (href.startsWith('/pos') || href.startsWith('/orders') || href.startsWith('/customers')) {
    return (
      permissions.includes('manage_invoices') ||
      permissions.includes('view_financials_no_salary')
    )
  }

  // 9a. Unified Contacts Hub (/contacts) — Canary Beta gate (Owner & Admin first)
  if (href.startsWith('/contacts')) {
    if (CONTACTS_BETA_OWNER_ADMIN_ONLY) {
      return false
    }
    return canAccessCustomerContacts(context) || canAccessVendorContacts(context)
  }

  // 9b. Pusat Retur & RMA (Accessible by both Warehouse/Product Staff AND Sales/Invoice Staff)
  if (href.startsWith('/products/rma')) {
    return (
      permissions.includes('manage_products') ||
      permissions.includes('manage_purchases') ||
      permissions.includes('manage_invoices') ||
      permissions.includes('view_financials_no_salary')
    )
  }

  // 10. Products, Inventory Reports & Stock Opname
  if (href.startsWith('/products') || href.startsWith('/stock-opname') || href.startsWith('/inventory')) {
    return (
      permissions.includes('manage_products') ||
      permissions.includes('manage_purchases') ||
      permissions.includes('view_financials_no_salary')
    )
  }

  // 11. Daftar Pengeluaran (General Operational Expenses)
  if (href === '/expenses' || href.startsWith('/expenses/')) {
    return (
      permissions.includes('input_journal_expenses') ||
      permissions.includes('manage_bills') ||
      permissions.includes('view_financials_no_salary')
    )
  }

  // 12. Pembelian Produk (Product Purchases)
  if (href.startsWith('/purchases')) {
    return (
      permissions.includes('manage_purchases') ||
      permissions.includes('manage_bills') ||
      permissions.includes('view_financials_no_salary')
    )
  }

  // 13. Pemasok (Suppliers)
  if (href.startsWith('/suppliers')) {
    return (
      permissions.includes('manage_purchases') ||
      permissions.includes('manage_bills') ||
      permissions.includes('input_journal_expenses') ||
      permissions.includes('view_financials_no_salary')
    )
  }

  // 14. Marketing
  if (href.startsWith('/marketing')) {
    return permissions.includes('manage_marketing')
  }

  // 15. Universal Pipeline & Kanban Board
  if (href.startsWith('/pipeline')) {
    return true
  }

  return false
}
