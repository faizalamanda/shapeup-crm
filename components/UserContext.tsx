"use client"

import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { supabase } from '@/lib/supabase'
import { logoutAction } from '@/app/auth/actions'
import { fetchUserBusinessContext } from '@/lib/userBusinessHelper'
import { isInvalidTokenError } from '@/lib/auth'
import {
  BusinessLoadStatus,
  clearServiceWorkerPageCaches,
  clearUserScopedLocalStorage,
} from '@/lib/localCacheGuards'
import type { EvaluatedSubscription } from '@/lib/subscriptionHelper'

export interface UserContextType {
  userProfile: any | null
  activeBusiness: any | null
  businesses: any[]
  currentUserRole: string | null
  currentUserPermissions: string[]
  isOwner: boolean
  hasStaffAssignment: boolean
  hasPartnerProfile: boolean
  isWabaActive: boolean
  subscription: EvaluatedSubscription | null
  subscriptionVerified: boolean
  bizLoading: boolean
  businessLoadStatus: BusinessLoadStatus
  businessLoadError: string | null
  isLoggingOut: boolean
  isOffline: boolean
  refreshProfile: (forceRefresh?: boolean) => Promise<void>
  refreshSubscription: () => Promise<void>
  handleLogout: () => Promise<void>
  handleSwitchBusiness: (bizId: string) => Promise<void>
}

const UserContext = createContext<UserContextType>({
  userProfile: null,
  activeBusiness: null,
  businesses: [],
  currentUserRole: 'admin',
  currentUserPermissions: ['full_access'],
  isOwner: false,
  hasStaffAssignment: false,
  hasPartnerProfile: false,
  isWabaActive: false,
  subscription: null,
  subscriptionVerified: false,
  bizLoading: true,
  businessLoadStatus: 'loading',
  businessLoadError: null,
  isLoggingOut: false,
  isOffline: false,
  refreshProfile: async () => {},
  refreshSubscription: async () => {},
  handleLogout: async () => {},
  handleSwitchBusiness: async () => {},
})

function readInitialCachedBusinesses(): any[] {
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const saved = localStorage.getItem('su_cached_businesses')
      if (saved) {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed)) return parsed
      }
    } catch {}
  }
  return []
}

export function AppUserProvider({ children }: { children: React.ReactNode }) {
  const [businesses, setBusinesses] = useState<any[]>(readInitialCachedBusinesses)

  const [activeBusiness, setActiveBusiness] = useState<any>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const saved = localStorage.getItem('su_cached_active_biz')
        if (saved) return JSON.parse(saved)
      } catch {}
    }
    return null
  })

  const [userProfile, setUserProfile] = useState<any>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const saved = localStorage.getItem('su_cached_user_profile')
        if (saved) return JSON.parse(saved)
      } catch {}
    }
    return null
  })

  const [currentUserRole, setCurrentUserRole] = useState<string | null>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      return localStorage.getItem('su_cached_role') || null
    }
    return null
  })

  const [currentUserPermissions, setCurrentUserPermissions] = useState<string[]>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const saved = localStorage.getItem('su_cached_perms')
        if (saved) {
          const parsed = JSON.parse(saved)
          if (Array.isArray(parsed)) return parsed
        }
      } catch {}
    }
    return []
  })

  const [isOwner, setIsOwner] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      return localStorage.getItem('su_cached_is_owner') === 'true'
    }
    return false
  })

  const [hasStaffAssignment, setHasStaffAssignment] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      return localStorage.getItem('su_cached_has_staff') === 'true'
    }
    return false
  })

  const [hasPartnerProfile, setHasPartnerProfile] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const saved = localStorage.getItem('su_cached_has_partner')
        const lastUid = localStorage.getItem('su_last_logged_in_user_id')
        if (saved) {
          const parsed = JSON.parse(saved)
          if (parsed && typeof parsed === 'object' && 'active' in parsed) {
            if (!lastUid || !parsed.userId || parsed.userId === lastUid) {
              return Boolean(parsed.active)
            }
          }
        }
      } catch {}
    }
    return false
  })

  const [isWabaActive, setIsWabaActive] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      return localStorage.getItem('su_cached_waba_active') === 'true'
    }
    return false
  })

  const [subscription, setSubscription] = useState<EvaluatedSubscription | null>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const saved = localStorage.getItem('su_cached_subscription')
        const lastUid = localStorage.getItem('su_last_logged_in_user_id')
        if (saved) {
          const parsed = JSON.parse(saved)
          // Strict userId binding: ignore legacy or cross-user cached entries
          if (parsed && typeof parsed === 'object' && 'evaluated' in parsed) {
            if (!lastUid || !parsed.userId || parsed.userId === lastUid) {
              return parsed.evaluated
            }
          }
        }
      } catch {}
    }
    return null
  })
  // Never trigger expired payment redirect from unverified localStorage cache
  const [subscriptionVerified, setSubscriptionVerified] = useState<boolean>(false)

  const [businessLoadStatus, setBusinessLoadStatus] = useState<BusinessLoadStatus>(() => {
    const cached = readInitialCachedBusinesses()
    return cached.length > 0 ? 'cached' : 'loading'
  })
  const [businessLoadError, setBusinessLoadError] = useState<string | null>(null)

  const [bizLoading, setBizLoading] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      const hasProfile = Boolean(localStorage.getItem('su_cached_user_profile'))
      const cachedBiz = readInitialCachedBusinesses()
      return !(hasProfile && cachedBiz.length > 0)
    }
    return true
  })
  const [isLoggingOut, setIsLoggingOut] = useState(false)
  const [isOffline, setIsOffline] = useState(() => {
    if (typeof window !== 'undefined' && typeof navigator !== 'undefined') {
      return !navigator.onLine
    }
    return false
  })

  const loadIdRef = useRef(0)
  const loadedUserIdRef = useRef<string | null>(null)
  const inFlightUserIdRef = useRef<string | null>(null)
  const businessesRef = useRef<any[]>(businesses)
  const activeBusinessRef = useRef<any | null>(activeBusiness)
  const userProfileRef = useRef<any | null>(userProfile)
  const businessLoadStatusRef = useRef<BusinessLoadStatus>(businessLoadStatus)
  const isLoggingOutRef = useRef(false)

  businessesRef.current = businesses
  activeBusinessRef.current = activeBusiness
  userProfileRef.current = userProfile
  businessLoadStatusRef.current = businessLoadStatus

  const clearCachedUserData = useCallback(() => {
    clearUserScopedLocalStorage({ includeAuthTokens: true })
  }, [])

  const fetchSubscriptionStatus = useCallback(async (targetBizId?: string | null, expectedLoadId?: number, expectedUserId?: string | null) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    try {
      const qs = targetBizId ? `?business_id=${encodeURIComponent(targetBizId)}` : ''
      const res = await fetch(`/api/billing/status${qs}`, {
        headers: targetBizId ? { 'x-business-id': targetBizId } : undefined,
      })
      if (!res.ok) return
      const json = await res.json().catch(() => null)
      if (!json?.evaluated) return
      if (expectedLoadId !== undefined && expectedLoadId !== loadIdRef.current) return
      if (expectedUserId && json.resolvedUserId && json.resolvedUserId !== expectedUserId) return
      setSubscription(json.evaluated)
      setSubscriptionVerified(true)
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          localStorage.setItem(
            'su_cached_subscription',
            JSON.stringify({
              userId: json.resolvedUserId || expectedUserId || null,
              businessId: json.resolvedBusinessId || targetBizId || null,
              evaluated: json.evaluated,
            })
          )
        }
      } catch {}
    } catch {
      // Non-blocking: preserve last known state on transient network failure without locking user out
    }
  }, [])

  const loadProfileAndBusinesses = useCallback(async (userId: string, forceRefresh = false) => {
    // 1. Cross-User Non-Interference Guard: detect user account switch on the same device
    let switchedUser = false
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const lastUserId = localStorage.getItem('su_last_logged_in_user_id')
        if (lastUserId && lastUserId !== userId) {
          switchedUser = true
          sessionStorage.clear()
          clearUserScopedLocalStorage({ includeAuthTokens: false })
          void clearServiceWorkerPageCaches()

          // Immediately wipe in-memory React state so User B can NEVER inherit User A's cache
          loadedUserIdRef.current = null
          inFlightUserIdRef.current = null
          businessesRef.current = []
          userProfileRef.current = null
          setUserProfile(null)
          setBusinesses([])
          setActiveBusiness(null)
          setCurrentUserRole(null)
          setCurrentUserPermissions([])
          setIsOwner(false)
          setHasStaffAssignment(false)
          setHasPartnerProfile(false)
          setIsWabaActive(false)
          setSubscription(null)
          setSubscriptionVerified(false)
          setBusinessLoadStatus('loading')
          setBusinessLoadError(null)
          setBizLoading(true)
        }
        localStorage.setItem('su_last_logged_in_user_id', userId)
      }
    } catch (e) {
      console.error('[UserContext] Error checking localStorage cache:', e)
    }

    // 2. Single-Flight Guard: never cancel or duplicate an already-in-flight fetch for the same user
    if (!forceRefresh && !switchedUser) {
      if (loadedUserIdRef.current === userId) {
        setBizLoading(false)
        return
      }
      if (inFlightUserIdRef.current === userId) {
        return
      }
    }

    // 3. Offline Fast-Path (0ms): preserve valid local cache without hitting 8s network timeout
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (businessesRef.current.length > 0) {
        setBusinessLoadStatus('cached')
        setBusinessLoadError(null)
        setBizLoading(false)
      } else {
        setBusinessLoadStatus('error')
        setBusinessLoadError('Perangkat sedang offline dan belum ada data bisnis tersimpan di perangkat ini.')
        setBizLoading(false)
      }
      return
    }

    const loadId = ++loadIdRef.current
    inFlightUserIdRef.current = userId

    if (businessesRef.current.length === 0) {
      setBizLoading(true)
      setBusinessLoadStatus('loading')
      setBusinessLoadError(null)
    }

    try {
      const contextData = await fetchUserBusinessContext(userId, supabase)

      if (loadId !== loadIdRef.current) return

      // 4. Failure Guard: NEVER wipe cached businesses or trigger BusinessOnboarding on timeout/network error
      if (contextData.fetchFailed) {
        const errText = contextData.fetchError || 'Koneksi ke server lambat atau terputus.'
        console.warn('[UserContext] fetchUserBusinessContext failed, preserving safe state:', errText)
        if (businessesRef.current.length > 0) {
          setBusinessLoadStatus('cached')
          setBusinessLoadError(errText)
        } else {
          setBusinessLoadStatus('error')
          setBusinessLoadError(errText)
        }
        return
      }

      if (contextData.userProfile) {
        userProfileRef.current = contextData.userProfile
        setUserProfile(contextData.userProfile)
        loadedUserIdRef.current = userId
        // Once-per-day non-blocking activity touch (YYYY-MM-DD in localStorage)
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            const touchKey = `su_last_active_day_${userId}`
            const todayKey = new Date().toLocaleDateString('en-CA')
            const savedDay = localStorage.getItem(touchKey)
            if (savedDay !== todayKey) {
              localStorage.setItem(touchKey, todayKey)
              supabase
                .from('profiles')
                .update({ last_active_at: new Date().toISOString() })
                .eq('id', userId)
                .then(() => {}, () => {})
            }
          }
        } catch {}
      }

      businessesRef.current = contextData.businesses
      setBusinesses(contextData.businesses)
      setActiveBusiness(contextData.activeBusiness)
      setCurrentUserRole(contextData.currentUserRole)
      setCurrentUserPermissions(contextData.currentUserPermissions)
      setIsOwner(Boolean(contextData.isOwner))
      setHasStaffAssignment(Boolean(contextData.hasStaffAssignment))

      if (contextData.businesses.length > 0) {
        setBusinessLoadStatus('ready')
        setBusinessLoadError(null)
        // Non-blocking background partner check (0ms impact on active Owners & Staff)
        supabase
          .from('partners')
          .select('id')
          .eq('profile_id', userId)
          .maybeSingle()
          .then(({ data: partnerRow, error: partnerErr }) => {
            if (loadId === loadIdRef.current && !partnerErr) {
              const active = Boolean(partnerRow?.id)
              setHasPartnerProfile(active)
              try {
                localStorage.setItem('su_cached_has_partner', JSON.stringify({ userId, active }))
              } catch {}
            }
          })
      } else if (contextData.hasStaffAssignment) {
        // Staff row exists but joined business was unavailable — never show BusinessOnboarding
        setBusinessLoadStatus('error')
        setBusinessLoadError('Unit bisnis yang ditugaskan belum dapat dimuat. Silakan coba muat ulang.')
      } else {
        // Zero-Flash Pure Partner Check: ONLY runs for accounts with 0 businesses & 0 staff assignments
        let isPartnerUser = false
        try {
          const { data: partnerRow, error: partnerErr } = await supabase
            .from('partners')
            .select('id')
            .eq('profile_id', userId)
            .maybeSingle()
          if (!partnerErr && partnerRow?.id) {
            isPartnerUser = true
          }
        } catch {
          // Graceful fallback if partner tables not migrated yet
        }
        if (loadId !== loadIdRef.current) return
        setHasPartnerProfile(isPartnerUser)
        try {
          localStorage.setItem('su_cached_has_partner', JSON.stringify({ userId, active: isPartnerUser }))
        } catch {}

        // Server confirmed 200 OK with 0 owned & 0 assigned businesses
        setBusinessLoadStatus('confirmed_empty')
        setBusinessLoadError(null)
      }

      const targetBizId = contextData.activeBusinessId

      // Async non-blocking WABA integration check + warm localStorage cache
      if (targetBizId) {
        supabase
          .from('integrations')
          .select('is_active, api_credentials')
          .eq('platform_name', 'waba_official')
          .filter('api_credentials->>business_id', 'eq', targetBizId)
          .maybeSingle()
          .then(({ data: wabaInt, error: wabaErr }) => {
            if (loadId === loadIdRef.current && !wabaErr) {
              const active = Boolean(wabaInt && wabaInt.is_active === true)
              setIsWabaActive(active)
              try {
                localStorage.setItem('su_cached_waba_active', String(active))
              } catch {}
            }
          })
      } else {
        setIsWabaActive(false)
        try {
          localStorage.removeItem('su_cached_waba_active')
        } catch {}
      }

      // Async non-blocking subscription lifecycle check (trial 30d -> grace 7d -> expired)
      void fetchSubscriptionStatus(targetBizId || null, loadId, userId)

      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          if (contextData.userProfile) localStorage.setItem('su_cached_user_profile', JSON.stringify(contextData.userProfile))
          if (contextData.businesses.length > 0) {
            localStorage.setItem('su_cached_businesses', JSON.stringify(contextData.businesses))
          } else {
            // Revoked staff or truly empty account: purge stale business cache immediately when online
            localStorage.removeItem('su_cached_businesses')
            localStorage.removeItem('su_cached_active_biz')
          }
          if (contextData.activeBusiness) localStorage.setItem('su_cached_active_biz', JSON.stringify(contextData.activeBusiness))
          localStorage.setItem('su_cached_role', contextData.currentUserRole)
          localStorage.setItem('su_cached_perms', JSON.stringify(contextData.currentUserPermissions))
          localStorage.setItem('su_cached_is_owner', String(Boolean(contextData.isOwner)))
          localStorage.setItem('su_cached_has_staff', String(Boolean(contextData.hasStaffAssignment)))
        }
      } catch (e) {
        console.error('[UserContext] Error setting cache:', e)
      }
    } catch (err: any) {
      console.error('[UserContext] Error loading profile and businesses:', err)
      if (loadId === loadIdRef.current) {
        const errMsg = err?.message || 'Gagal memuat profil dan data bisnis.'
        if (businessesRef.current.length > 0) {
          setBusinessLoadStatus('cached')
          setBusinessLoadError(errMsg)
        } else {
          setBusinessLoadStatus('error')
          setBusinessLoadError(errMsg)
        }
      }
    } finally {
      if (inFlightUserIdRef.current === userId && loadId === loadIdRef.current) {
        inFlightUserIdRef.current = null
      }
      if (loadId === loadIdRef.current) {
        setBizLoading(false)
      }
    }
  }, [supabase, fetchSubscriptionStatus])

  const handleUnauthenticatedSession = useCallback((reason = 'INITIAL_SESSION') => {
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true

    // While offline (or non-explicit logout with valid cached profile), keep local workspace usable
    if (reason !== 'EXPLICIT_LOGOUT' && reason !== 'REVOKED_TOKEN' && !isLoggingOutRef.current) {
      const hasCachedProfile = typeof window !== 'undefined' && Boolean(localStorage.getItem('su_cached_user_profile'))
      if (hasCachedProfile && (!isOnline || reason === 'INITIAL_SESSION')) {
        console.warn('[UserContext] Preserving cached profile while offline/unverified.')
        if (businessesRef.current.length > 0) {
          setBusinessLoadStatus('cached')
        }
        setBizLoading(false)
        return
      }
    }

    loadedUserIdRef.current = null
    inFlightUserIdRef.current = null
    businessesRef.current = []
    userProfileRef.current = null
    setUserProfile(null)
    setBusinesses([])
    setActiveBusiness(null)
    setCurrentUserRole('admin')
    setCurrentUserPermissions(['full_access'])
    setIsOwner(false)
    setHasStaffAssignment(false)
    setHasPartnerProfile(false)
    setIsWabaActive(false)
    setSubscription(null)
    setSubscriptionVerified(false)
    setBusinessLoadStatus(isOnline ? 'loading' : 'error')
    setBusinessLoadError(
      isOnline
        ? null
        : 'Perangkat sedang offline dan belum ada sesi akun tersimpan. Sambungkan internet untuk masuk.'
    )
    setBizLoading(false)

    if (isOnline) {
      clearCachedUserData()
      void clearServiceWorkerPageCaches()
      if (typeof window !== 'undefined') {
        const currentPath = window.location.pathname
        const isPublicRoute =
          currentPath === '/' ||
          currentPath.startsWith('/login') ||
          currentPath.startsWith('/register') ||
          currentPath.startsWith('/partner/register') ||
          currentPath.startsWith('/forgot-password') ||
          currentPath.startsWith('/reset-password') ||
          currentPath.startsWith('/auth') ||
          currentPath.startsWith('/offline')
        if (!isPublicRoute) {
          window.location.href = `/login?next=${encodeURIComponent(currentPath)}`
        }
      }
    }
  }, [clearCachedUserData])

  // Network online/offline listeners + auto-revalidate upon reconnection
  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleOnline = () => {
      setIsOffline(false)
      if (businessLoadStatusRef.current === 'cached' || businessLoadStatusRef.current === 'error') {
        supabase.auth.getSession().then(({ data: { session } }) => {
          if (session?.user?.id) {
            void loadProfileAndBusinesses(session.user.id, true)
          }
        }).catch(() => {})
      }
    }
    const handleOffline = () => setIsOffline(true)

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [supabase, loadProfileAndBusinesses])

  // Cross-tab Non-Interference listener: sync when another tab logs out or switches accounts
  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key !== 'su_last_logged_in_user_id') return
      const currentUid = userProfileRef.current?.id || loadedUserIdRef.current
      if (!e.newValue && currentUid) {
        // Another tab logged out
        handleUnauthenticatedSession('EXPLICIT_LOGOUT')
      } else if (e.newValue && currentUid && e.newValue !== currentUid) {
        // Another tab logged in as a different user — reload cleanly to prevent cross-user state leak
        window.location.reload()
      }
    }
    window.addEventListener('storage', handleStorageChange)
    return () => window.removeEventListener('storage', handleStorageChange)
  }, [handleUnauthenticatedSession])

  useEffect(() => {
    let idleCancel: (() => void) | null = null

    const scheduleWarmOrImmediateLoad = (userId: string) => {
      if (idleCancel) return
      const cachedUid = typeof window !== 'undefined' ? localStorage.getItem('su_last_logged_in_user_id') : null
      const hasValidWarmCache =
        businessesRef.current.length > 0 &&
        Boolean(userProfileRef.current) &&
        cachedUid === userId

      if (hasValidWarmCache && typeof window !== 'undefined') {
        // Warm Connection Acceleration: yield initial network & CPU bandwidth to the active page
        // (POS / Dashboard / Orders) and revalidate profile quietly when idle.
        if ('requestIdleCallback' in window) {
          const handle = (window as any).requestIdleCallback(
            () => {
              idleCancel = null
              void loadProfileAndBusinesses(userId, false)
            },
            { timeout: 1200 }
          )
          idleCancel = () => {
            if ('cancelIdleCallback' in window) {
              (window as any).cancelIdleCallback(handle)
            }
          }
        } else {
          const timer = setTimeout(() => {
            idleCancel = null
            void loadProfileAndBusinesses(userId, false)
          }, 250)
          idleCancel = () => clearTimeout(timer)
        }
      } else {
        // Cold start or switched user: load immediately at 0ms
        void loadProfileAndBusinesses(userId, false)
      }
    }

    // Eager instant session check on mount
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (session?.user?.id && !loadedUserIdRef.current && !inFlightUserIdRef.current) {
        scheduleWarmOrImmediateLoad(session.user.id)
      }
    }).catch(() => {
      if (businessesRef.current.length === 0) {
        setBusinessLoadStatus('error')
        setBusinessLoadError('Gagal memeriksa sesi masuk. Periksa koneksi internet Anda.')
        setBizLoading(false)
      }
    })

    // Cold-start safety timeout (12s): NEVER cancels an in-flight request and NEVER triggers BusinessOnboarding
    const safetyTimeoutId = setTimeout(() => {
      if (loadedUserIdRef.current || businessesRef.current.length > 0) return
      setBusinessLoadStatus('error')
      setBusinessLoadError('Koneksi ke server membutuhkan waktu terlalu lama. Silakan coba muat ulang.')
      setBizLoading(false)
    }, 12000)

    const handleBusinessUpdated = () => {
      if (loadedUserIdRef.current) {
        void loadProfileAndBusinesses(loadedUserIdRef.current, true)
      } else {
        supabase.auth.getUser().then(({ data: { user } }) => {
          if (user?.id) void loadProfileAndBusinesses(user.id, true)
        }).catch(() => {})
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('shapeup:business_updated', handleBusinessUpdated)
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (event, session) => {
        if (session?.user?.id) {
          clearTimeout(safetyTimeoutId)
          if (event === 'TOKEN_REFRESHED') {
            // Avoid redundant DB queries on routine background JWT refresh
            if (!loadedUserIdRef.current && !inFlightUserIdRef.current) {
              void loadProfileAndBusinesses(session.user.id, false)
            }
            return
          }
          const isDifferentUser =
            Boolean(loadedUserIdRef.current && loadedUserIdRef.current !== session.user.id)
          const force =
            event === 'USER_UPDATED' ||
            isDifferentUser ||
            (event === 'SIGNED_IN' && loadedUserIdRef.current !== null)

          if (event === 'INITIAL_SESSION' && !force) {
            if (!loadedUserIdRef.current && !inFlightUserIdRef.current) {
              scheduleWarmOrImmediateLoad(session.user.id)
            }
          } else {
            void loadProfileAndBusinesses(session.user.id, force)
          }
        } else if (event === 'SIGNED_OUT') {
          clearTimeout(safetyTimeoutId)
          if (isLoggingOutRef.current) {
            handleUnauthenticatedSession('EXPLICIT_LOGOUT')
          } else if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            handleUnauthenticatedSession('SIGNED_OUT')
          } else {
            // Verify if user is truly unauthenticated/revoked or if it was a transient network hiccup
            try {
              const { data: { user }, error } = await supabase.auth.getUser()
              if (user?.id) {
                void loadProfileAndBusinesses(user.id, false)
              } else if (isInvalidTokenError(error) || !error) {
                handleUnauthenticatedSession('REVOKED_TOKEN')
              } else {
                // Transient timeout/5xx: keep cached state if available
                if (businessesRef.current.length > 0) {
                  setBusinessLoadStatus('cached')
                } else {
                  setBusinessLoadStatus('error')
                  setBusinessLoadError('Gagal memverifikasi sesi karena gangguan jaringan.')
                }
                setBizLoading(false)
              }
            } catch {
              if (businessesRef.current.length === 0) {
                setBusinessLoadStatus('error')
                setBusinessLoadError('Gagal memverifikasi sesi karena gangguan jaringan.')
              }
              setBizLoading(false)
            }
          }
        } else if (event === 'INITIAL_SESSION' && !session) {
          clearTimeout(safetyTimeoutId)
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            if (businessesRef.current.length > 0 && userProfileRef.current) {
              setBusinessLoadStatus('cached')
              setBizLoading(false)
            } else {
              handleUnauthenticatedSession('INITIAL_SESSION')
            }
            return
          }
          try {
            const { data: { user }, error } = await supabase.auth.getUser()
            if (user?.id) {
              void loadProfileAndBusinesses(user.id, true)
            } else if (isInvalidTokenError(error)) {
              handleUnauthenticatedSession('REVOKED_TOKEN')
            } else {
              const lastUserId = typeof window !== 'undefined' ? localStorage.getItem('su_last_logged_in_user_id') : null
              const cachedProfile = typeof window !== 'undefined' ? localStorage.getItem('su_cached_user_profile') : null
              if (!lastUserId && !cachedProfile && !userProfileRef.current) {
                handleUnauthenticatedSession('INITIAL_SESSION')
              } else if (businessesRef.current.length > 0) {
                setBusinessLoadStatus('cached')
                setBizLoading(false)
              } else {
                setBusinessLoadStatus('error')
                setBusinessLoadError('Sesi belum dapat diverifikasi. Silakan muat ulang atau masuk kembali.')
                setBizLoading(false)
              }
            }
          } catch {
            if (businessesRef.current.length === 0) {
              setBusinessLoadStatus('error')
              setBusinessLoadError('Gagal memeriksa sesi karena koneksi lambat.')
            }
            setBizLoading(false)
          }
        }
      }
    )

    return () => {
      clearTimeout(safetyTimeoutId)
      if (idleCancel) idleCancel()
      if (typeof window !== 'undefined') {
        window.removeEventListener('shapeup:business_updated', handleBusinessUpdated)
      }
      subscription.unsubscribe()
    }
  }, [supabase, loadProfileAndBusinesses, handleUnauthenticatedSession])

  const handleSwitchBusiness = async (bizId: string) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      alert('Ganti unit bisnis memerlukan koneksi internet. Silakan sambungkan kembali jaringan Anda terlebih dahulu.')
      return
    }

    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return

    // Update via server endpoint first to guarantee server-side profileCache invalidation,
    // with direct client fallback for resilience
    const switchRes = await fetch('/api/business', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ business_id: bizId })
    }).catch(() => null)

    let error: any = null
    if (!switchRes || !switchRes.ok) {
      const res = await supabase
        .from('profiles')
        .update({ active_business_id: bizId })
        .eq('id', user.id)
      error = res.error
    }

    if (error) {
      alert('Gagal mengaktifkan bisnis: ' + error.message)
    } else {
      const keysToRemove: string[] = []
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (
          key &&
          (key.startsWith('su_dash_orders_') ||
            key.startsWith('su_dash_metrics_') ||
            key.startsWith('su_dash_ts_') ||
            key.startsWith('su_pos_') ||
            key.startsWith('cache_suppliers_') ||
            key === 'su_cached_waba_active' ||
            key === 'su_cached_subscription')
        ) {
          keysToRemove.push(key)
        }
      }
      keysToRemove.forEach(k => localStorage.removeItem(k))

      if (typeof window !== 'undefined' && window.sessionStorage) {
        try {
          const sessKeysToRemove: string[] = []
          for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i)
            if (key && (key.startsWith('su_pos_') || key.startsWith('su_dash_') || key.startsWith('su_contact_dir_v1_'))) {
              sessKeysToRemove.push(key)
            }
          }
          sessKeysToRemove.forEach(k => sessionStorage.removeItem(k))
        } catch {}
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('shapeup:business_updated'))
      }
      await loadProfileAndBusinesses(user.id, true)
      window.location.reload()
    }
  }

  const handleLogout = async () => {
    isLoggingOutRef.current = true
    setIsLoggingOut(true)

    try {
      if (typeof window !== 'undefined') {
        sessionStorage.clear()
        clearUserScopedLocalStorage({ includeAuthTokens: true })
        void clearServiceWorkerPageCaches()
      }
    } catch (e) {
      console.error('[UserContext] LocalStorage clear error:', e)
    }

    loadedUserIdRef.current = null
    inFlightUserIdRef.current = null
    businessesRef.current = []
    userProfileRef.current = null
    setUserProfile(null)
    setBusinesses([])
    setActiveBusiness(null)
    setCurrentUserRole('admin')
    setCurrentUserPermissions(['full_access'])
    setIsOwner(false)
    setHasStaffAssignment(false)
    setHasPartnerProfile(false)
    setIsWabaActive(false)
    setSubscription(null)
    setSubscriptionVerified(false)
    setBusinessLoadStatus('loading')
    setBusinessLoadError(null)
    setBizLoading(false)

    const forceRedirectTimer = setTimeout(() => {
      window.location.href = '/login'
    }, 800)

    try {
      await Promise.allSettled([
        supabase.auth.signOut(),
        logoutAction()
      ])
    } catch (e) {
      console.error('[UserContext] SignOut error:', e)
    } finally {
      clearTimeout(forceRedirectTimer)
      window.location.href = '/login'
    }
  }

  const refreshSubscription = useCallback(async () => {
    await fetchSubscriptionStatus(
      activeBusinessRef.current?.id || null,
      undefined,
      userProfileRef.current?.id || loadedUserIdRef.current
    )
  }, [fetchSubscriptionStatus])

  const value = useMemo<UserContextType>(() => ({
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
    refreshProfile: async (forceRefresh = true) => {
      try {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          if (businessesRef.current.length === 0) {
            setBusinessLoadStatus('error')
            setBusinessLoadError('Perangkat masih offline. Sambungkan internet lalu coba muat ulang.')
          }
          return
        }
        const sessionUid = (await supabase.auth.getSession().catch(() => ({ data: { session: null } }))).data.session?.user?.id
        const uid =
          loadedUserIdRef.current ||
          userProfileRef.current?.id ||
          sessionUid ||
          (await supabase.auth.getUser().catch(() => ({ data: { user: null } }))).data.user?.id
        if (uid) {
          await loadProfileAndBusinesses(uid, forceRefresh)
        } else if (businessesRef.current.length === 0) {
          setBusinessLoadStatus('error')
          setBusinessLoadError('Sesi belum ditemukan atau jaringan masih bermasalah. Silakan coba lagi atau masuk kembali.')
        }
      } catch (err: any) {
        if (businessesRef.current.length === 0) {
          setBusinessLoadStatus('error')
          setBusinessLoadError(err?.message || 'Gagal memuat ulang profil. Silakan coba lagi.')
        }
      }
    },
    refreshSubscription,
    handleLogout,
    handleSwitchBusiness,
  }), [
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
    loadProfileAndBusinesses,
    refreshSubscription,
    supabase,
  ])

  return <UserContext.Provider value={value}>{children}</UserContext.Provider>
}

export function UserProvider({ children, value }: { children: React.ReactNode; value?: UserContextType }) {
  if (value) {
    return <UserContext.Provider value={value}>{children}</UserContext.Provider>
  }
  return <AppUserProvider>{children}</AppUserProvider>
}

export function useUserContext() {
  return useContext(UserContext)
}
