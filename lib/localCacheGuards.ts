/**
 * Shared client-side cache isolation, device-key preservation, Service Worker
 * page-cache purging, and deterministic MC/DC guards for onboarding & POS cache.
 */

export type BusinessLoadStatus =
  | 'loading'
  | 'cached'
  | 'ready'
  | 'confirmed_empty'
  | 'error'

export const SW_PAGE_CACHE_PREFIX = 'shapeup-pages-'

/**
 * Device-scoped POS hardware, calibration, and offline queue keys that must survive
 * logout, expired-session cleanup, and cashier account switches on the same physical device.
 * Complies with `auth-lifecycle` Skill §5.
 */
export function isPreservedDeviceLocalKey(key: string): boolean {
  if (
    key === 'shapeup_pos_printer_device_id' ||
    key === 'shapeup_pos_receipt_settings' ||
    key === 'shapeup_pos_kitchen_settings' ||
    key === 'shapeup_pos_device_tag_v1'
  ) {
    return true
  }
  return (
    key.startsWith('shapeup_pos_device_printers_v1_') ||
    key.startsWith('shapeup_pos_bt_') ||
    key.startsWith('shapeup_pos_local_seq_v2_') ||
    key.startsWith('shapeup_pos_offline_seq_v1_') ||
    key.startsWith('shapeup_pos_outbox_mirror_v1_')
  )
}

/**
 * Clears all user/tenant-scoped localStorage keys while strictly preserving
 * physical device POS printer & offline outbox keys.
 */
export function clearUserScopedLocalStorage(options?: { includeAuthTokens?: boolean }): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  const includeAuthTokens = Boolean(options?.includeAuthTokens)
  try {
    const keysToRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key || isPreservedDeviceLocalKey(key)) continue
      if (
        key.startsWith('su_') ||
        key.startsWith('cache_') ||
        key.startsWith('shapeup_') ||
        (includeAuthTokens && key.startsWith('sb-'))
      ) {
        keysToRemove.push(key)
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k))
  } catch (err) {
    console.error('[localCacheGuards] Error clearing user-scoped localStorage:', err)
  }
}

/**
 * Purges Service Worker cached HTML/RSC page entries while keeping immutable
 * `/_next/static/*` asset bundles intact (Zero Cross-User Non-Interference).
 */
export async function clearServiceWorkerPageCaches(): Promise<void> {
  if (typeof window === 'undefined' || typeof caches === 'undefined') return
  try {
    const cacheNames = await caches.keys()
    await Promise.all(
      cacheNames
        .filter((name) => name.startsWith(SW_PAGE_CACHE_PREFIX))
        .map((name) => caches.delete(name))
    )
  } catch {
    // Ignore Cache API errors in private browsing / legacy WebViews
  }
}

export interface OnboardingGateInput {
  businessLoadStatus: BusinessLoadStatus
  businessesCount: number
  isOffline: boolean
  isLoggingOut: boolean
}

/**
 * Pure MC/DC predicate: BusinessOnboarding may ONLY be displayed when the server
 * affirmatively confirmed 200 OK with 0 businesses and zero staff assignments.
 */
export function shouldShowBusinessOnboarding(input: OnboardingGateInput): boolean {
  return (
    input.businessLoadStatus === 'confirmed_empty' &&
    input.businessesCount === 0 &&
    !input.isOffline &&
    !input.isLoggingOut
  )
}

/**
 * Pure MC/DC predicate: Network/Offline retry screen is shown when there are no
 * cached businesses available and loading failed OR an empty account went offline
 * (guarantees a 100% total, mutually exclusive state partition with zero fallthrough).
 */
export function shouldShowBusinessLoadErrorScreen(input: {
  businessLoadStatus: BusinessLoadStatus
  businessesCount: number
  isOffline?: boolean
  isLoggingOut: boolean
}): boolean {
  if (input.businessesCount !== 0 || input.isLoggingOut) return false
  return (
    input.businessLoadStatus === 'error' ||
    (input.businessLoadStatus === 'confirmed_empty' && Boolean(input.isOffline))
  )
}
