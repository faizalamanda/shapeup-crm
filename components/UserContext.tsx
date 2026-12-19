"use client"

import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { supabase } from '@/lib/supabase'
import { logoutAction } from '@/app/auth/actions'
import { fetchUserBusinessContext } from '@/lib/userBusinessHelper'

/**
 * Device-scoped POS hardware, calibration, and offline queue keys that must survive
 * logout, expired-session cleanup, and cashier account switches on the same physical device.
 */
function isPreservedDeviceLocalKey(key: string): boolean {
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

export interface UserContextType {
  userProfile: any | null
  activeBusiness: any | null
  businesses: any[]
  currentUserRole: string | null
  currentUserPermissions: string[]
  isOwner: boolean
  isWabaActive: boolean
  bizLoading: boolean
  isLoggingOut: boolean
  isOffline: boolean
  refreshProfile: (forceRefresh?: boolean) => Promise<void>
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
  isWabaActive: false,
  bizLoading: true,
  isLoggingOut: false,
  isOffline: false,
  refreshProfile: async () => {},
  handleLogout: async () => {},
  handleSwitchBusiness: async () => {},
})

export function AppUserProvider({ children }: { children: React.ReactNode }) {
  const [businesses, setBusinesses] = useState<any[]>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const saved = localStorage.getItem('su_cached_businesses')
        if (saved) return JSON.parse(saved)
      } catch (e) {}
    }
    return []
  })

  const [activeBusiness, setActiveBusiness] = useState<any>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const saved = localStorage.getItem('su_cached_active_biz')
        if (saved) return JSON.parse(saved)
      } catch (e) {}
    }
    return null
  })

  const [userProfile, setUserProfile] = useState<any>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const saved = localStorage.getItem('su_cached_user_profile')
        if (saved) return JSON.parse(saved)
      } catch (e) {}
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
          if (Array.isArray(parsed) && parsed.length > 0) return parsed
        }
      } catch (e) {}
    }
    return ['full_access']
  })

  const [isOwner, setIsOwner] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      return localStorage.getItem('su_cached_is_owner') === 'true'
    }
    return false
  })

  const [isWabaActive, setIsWabaActive] = useState(false)
  const [bizLoading, setBizLoading] = useState(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      return !Boolean(localStorage.getItem('su_cached_user_profile'))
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

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleOnline = () => setIsOffline(false)
    const handleOffline = () => setIsOffline(true)

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])
  const loadIdRef = useRef(0)
  const loadedUserIdRef = useRef<string | null>(null)

  const loadProfileAndBusinesses = useCallback(async (userId: string, forceRefresh = false) => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const lastUserId = localStorage.getItem('su_last_logged_in_user_id')
        if (lastUserId && lastUserId !== userId) {
          const keysToRemove: string[] = []
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i)
            if (
              key &&
              !isPreservedDeviceLocalKey(key) &&
              (key.startsWith('su_') || key.startsWith('cache_') || key.startsWith('shapeup_'))
            ) {
              keysToRemove.push(key)
            }
          }
          keysToRemove.forEach(k => localStorage.removeItem(k))
        }
        localStorage.setItem('su_last_logged_in_user_id', userId)
      }
    } catch (e) {
      console.error('[UserContext] Error checking localStorage cache:', e)
    }

    if (!forceRefresh && loadedUserIdRef.current === userId) {
      setBizLoading(false)
      return
    }

    const loadId = ++loadIdRef.current

    try {
      const contextData = await fetchUserBusinessContext(userId, supabase)

      if (loadId !== loadIdRef.current) return

      if (contextData.userProfile) {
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

      setBusinesses(contextData.businesses)
      setActiveBusiness(contextData.activeBusiness)
      setCurrentUserRole(contextData.currentUserRole)
      setCurrentUserPermissions(contextData.currentUserPermissions)
      setIsOwner(Boolean(contextData.isOwner))

      const targetBizId = contextData.activeBusinessId

      // Async non-blocking WABA integration check
      if (targetBizId) {
        supabase
          .from('integrations')
          .select('is_active, api_credentials')
          .eq('platform_name', 'waba_official')
          .filter('api_credentials->>business_id', 'eq', targetBizId)
          .maybeSingle()
          .then(({ data: wabaInt }) => {
            if (loadId === loadIdRef.current) {
              setIsWabaActive(Boolean(wabaInt && wabaInt.is_active === true))
            }
          })
      } else {
        setIsWabaActive(false)
      }

      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          if (contextData.userProfile) localStorage.setItem('su_cached_user_profile', JSON.stringify(contextData.userProfile))
          if (contextData.businesses.length > 0) localStorage.setItem('su_cached_businesses', JSON.stringify(contextData.businesses))
          if (contextData.activeBusiness) localStorage.setItem('su_cached_active_biz', JSON.stringify(contextData.activeBusiness))
          localStorage.setItem('su_cached_role', contextData.currentUserRole)
          localStorage.setItem('su_cached_perms', JSON.stringify(contextData.currentUserPermissions))
          localStorage.setItem('su_cached_is_owner', String(Boolean(contextData.isOwner)))
        }
      } catch (e) {
        console.error('[UserContext] Error setting cache:', e)
      }
    } catch (err) {
      console.error('[UserContext] Error loading profile and businesses:', err)
    } finally {
      if (loadId === loadIdRef.current) {
        setBizLoading(false)
      }
    }
  }, [supabase])

  const clearCachedUserData = useCallback(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const keysToRemove: string[] = []
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i)
          if (
            key &&
            !isPreservedDeviceLocalKey(key) &&
            (key.startsWith('su_') || key.startsWith('cache_') || key.startsWith('shapeup_') || key.startsWith('sb-'))
          ) {
            keysToRemove.push(key)
          }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k))
      } catch (e) {
        console.error('[UserContext] Error clearing local cache:', e)
      }
    }
  }, [])

  const isLoggingOutRef = useRef(false)

  const handleUnauthenticatedSession = useCallback((reason = 'INITIAL_SESSION') => {
    // If reason is not explicit logout, check if user has local cached profile
    if (reason !== 'EXPLICIT_LOGOUT' && !isLoggingOutRef.current) {
      const hasCachedProfile = typeof window !== 'undefined' && Boolean(localStorage.getItem('su_cached_user_profile'))
      if (hasCachedProfile) {
        console.warn('[UserContext] Suppressing unauthenticated redirect due to existing cached profile.')
        setBizLoading(false)
        return
      }
    }

    loadedUserIdRef.current = null
    setUserProfile(null)
    setBusinesses([])
    setActiveBusiness(null)
    setCurrentUserRole('admin')
    setCurrentUserPermissions(['full_access'])
    setIsOwner(false)
    setBizLoading(false)

    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true

    if (isOnline) {
      clearCachedUserData()
      if (typeof window !== 'undefined') {
        const currentPath = window.location.pathname
        const isPublicRoute =
          currentPath === '/' ||
          currentPath.startsWith('/login') ||
          currentPath.startsWith('/register') ||
          currentPath.startsWith('/forgot-password') ||
          currentPath.startsWith('/reset-password') ||
          currentPath.startsWith('/auth')
        if (!isPublicRoute) {
          window.location.href = `/login?next=${encodeURIComponent(currentPath)}`
        }
      }
    }
  }, [clearCachedUserData])

  useEffect(() => {
    // Eager instant session fetch on mount
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (session?.user?.id && !loadedUserIdRef.current) {
        loadProfileAndBusinesses(session.user.id, false)
      }
    })

    // Safety timeout (3.5 seconds): Release loading state gracefully without kicking user out
    const safetyTimeoutId = setTimeout(async () => {
      if (loadedUserIdRef.current) return
      try {
        const { data: { session } } = await supabase.auth.getSession()
        if (session?.user?.id) {
          loadProfileAndBusinesses(session.user.id, true)
        } else {
          setBizLoading(false)
        }
      } catch (e) {
        setBizLoading(false)
      }
    }, 3500)

    const handleBusinessUpdated = () => {
      if (loadedUserIdRef.current) {
        loadProfileAndBusinesses(loadedUserIdRef.current, true)
      } else {
        supabase.auth.getUser().then(({ data: { user } }) => {
          if (user?.id) loadProfileAndBusinesses(user.id, true)
        })
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('shapeup:business_updated', handleBusinessUpdated)
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (event, session) => {
        clearTimeout(safetyTimeoutId)
        if (session?.user?.id) {
          const force = event === 'SIGNED_IN' || event === 'USER_UPDATED' || session.user.id !== loadedUserIdRef.current
          loadProfileAndBusinesses(session.user.id, force)
        } else if (event === 'SIGNED_OUT') {
          if (isLoggingOutRef.current) {
            handleUnauthenticatedSession('EXPLICIT_LOGOUT')
          } else {
            // Verify if user is truly unauthenticated or if it was a transient auth error
            try {
              const { data: { user } } = await supabase.auth.getUser()
              if (user?.id) {
                loadProfileAndBusinesses(user.id, false)
              } else {
                handleUnauthenticatedSession('SIGNED_OUT')
              }
            } catch {
              setBizLoading(false)
            }
          }
        } else if (event === 'INITIAL_SESSION' && !session) {
          try {
            const { data: { user } } = await supabase.auth.getUser()
            if (user?.id) {
              loadProfileAndBusinesses(user.id, true)
            } else {
              const lastUserId = typeof window !== 'undefined' ? localStorage.getItem('su_last_logged_in_user_id') : null
              const cachedProfile = typeof window !== 'undefined' ? localStorage.getItem('su_cached_user_profile') : null
              if (!lastUserId && !cachedProfile && !userProfile) {
                handleUnauthenticatedSession('INITIAL_SESSION')
              } else {
                setBizLoading(false)
              }
            }
          } catch {
            setBizLoading(false)
          }
        }
      }
    )

    return () => {
      clearTimeout(safetyTimeoutId)
      if (typeof window !== 'undefined') {
        window.removeEventListener('shapeup:business_updated', handleBusinessUpdated)
      }
      subscription.unsubscribe()
    }
  }, [supabase, loadProfileAndBusinesses, handleUnauthenticatedSession, userProfile])


  const handleSwitchBusiness = async (bizId: string) => {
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
      alert("Gagal mengaktifkan bisnis: " + error.message)
    } else {
      const keysToRemove: string[] = []
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (key && (key.startsWith('su_dash_orders_') || key.startsWith('su_dash_metrics_') || key.startsWith('su_dash_ts_') || key.startsWith('su_pos_') || key.startsWith('cache_suppliers_'))) {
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
        if (window.localStorage) {
          const keysToRemove: string[] = []
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i)
            if (
              key &&
              !isPreservedDeviceLocalKey(key) &&
              (key.startsWith('su_') || key.startsWith('cache_') || key.startsWith('shapeup_') || key.startsWith('sb-'))
            ) {
              keysToRemove.push(key)
            }
          }
          keysToRemove.forEach(k => localStorage.removeItem(k))
        }
      }
    } catch (e) {
      console.error('[UserContext] LocalStorage clear error:', e)
    }

    loadedUserIdRef.current = null
    setUserProfile(null)
    setBusinesses([])
    setActiveBusiness(null)
    setCurrentUserRole('admin')
    setCurrentUserPermissions(['full_access'])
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

  const value = useMemo<UserContextType>(() => ({
    userProfile,
    activeBusiness,
    businesses,
    currentUserRole,
    currentUserPermissions,
    isOwner,
    isWabaActive,
    bizLoading,
    isLoggingOut,
    isOffline,
    refreshProfile: async (forceRefresh = true) => {
      const uid = loadedUserIdRef.current || (await supabase.auth.getUser()).data.user?.id
      if (uid) {
        await loadProfileAndBusinesses(uid, forceRefresh)
      }
    },
    handleLogout,
    handleSwitchBusiness,
  }), [userProfile, activeBusiness, businesses, currentUserRole, currentUserPermissions, isOwner, isWabaActive, bizLoading, isLoggingOut, isOffline, loadProfileAndBusinesses, supabase])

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
