import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { getCachedUser, isInvalidTokenError } from './lib/auth'
import {
  decodeCookiePayload,
  DEFAULT_COOKIE_WINDOW_DAYS,
  encodeCookiePayload,
  isExplicitClearRef,
  isPaidAdTraffic,
  normalizeReferralCode,
  PARTNER_COOKIE_FIRST,
  PARTNER_COOKIE_LAST,
  PARTNER_COOKIE_UTM,
  safeInternalRedirectPath,
  type RefCookiePayload,
  type UtmCookiePayload,
} from './lib/partnerHelper'

const COOKIE_MAX_AGE_SECONDS = DEFAULT_COOKIE_WINDOW_DAYS * 24 * 60 * 60

/**
 * 0ms Edge Attribution Tracker (zero DB queries):
 * - Captures BOTH First-Touch (`su_ref_first`) and Last-Touch (`su_ref_last`) cookies (90d)
 *   so Superadmin can switch attribution models anytime without changing middleware.
 * - Captures UTM & paid ad timestamps (`su_ref_utm`) for internal paid ads reporting/override.
 * - Clears affiliate cookies immediately when explicit `?ref=direct`, `?ref=none`, or `?clear_ref=1` is passed.
 */
function applyPartnerAttributionCookies(request: NextRequest, response: NextResponse): NextResponse {
  const sp = request.nextUrl.searchParams
  const rawRef = sp.get('ref')
  const clearRefFlag = sp.get('clear_ref')
  const utmSource = sp.get('utm_source')
  const utmMedium = sp.get('utm_medium')
  const utmCampaign = sp.get('utm_campaign')
  const gclid = sp.get('gclid')
  const fbclid = sp.get('fbclid')
  const ttclid = sp.get('ttclid')

  const hasTrackingParams = Boolean(
    rawRef || clearRefFlag === '1' || utmSource || utmMedium || utmCampaign || gclid || fbclid || ttclid
  )
  if (!hasTrackingParams) return response

  const nowMs = Date.now()
  const cookieOpts = {
    maxAge: COOKIE_MAX_AGE_SECONDS,
    sameSite: 'lax' as const,
    path: '/',
    httpOnly: false,
  }

  // 1. Explicit promo override: `?ref=direct`, `?ref=none`, or `?clear_ref=1`
  if (clearRefFlag === '1' || isExplicitClearRef(rawRef)) {
    response.cookies.delete(PARTNER_COOKIE_FIRST)
    response.cookies.delete(PARTNER_COOKIE_LAST)
  } else if (rawRef) {
    const cleanCode = normalizeReferralCode(rawRef)
    if (cleanCode) {
      const payload: RefCookiePayload = {
        code: cleanCode,
        ts: nowMs,
        landingPath: request.nextUrl.pathname.slice(0, 120),
      }
      const encoded = encodeCookiePayload(payload)
      // Always update Last-Touch
      response.cookies.set(PARTNER_COOKIE_LAST, encoded, cookieOpts)
      // Set First-Touch ONLY if not already recorded
      const existingFirst = request.cookies.get(PARTNER_COOKIE_FIRST)?.value
      if (!existingFirst) {
        response.cookies.set(PARTNER_COOKIE_FIRST, encoded, cookieOpts)
      }
    }
  }

  // 2. Capture UTM / Paid Ad click signals
  if (utmSource || utmMedium || utmCampaign || gclid || fbclid || ttclid) {
    const prevUtm = decodeCookiePayload<UtmCookiePayload>(request.cookies.get(PARTNER_COOKIE_UTM)?.value)
    const paidNow = isPaidAdTraffic({ utmMedium, utmSource, gclid, fbclid, ttclid })
    const nextUtm: UtmCookiePayload = {
      source: utmSource ? utmSource.slice(0, 100) : prevUtm?.source || (gclid ? 'google_ads' : fbclid ? 'meta_ads' : ttclid ? 'tiktok_ads' : null),
      medium: utmMedium ? utmMedium.slice(0, 100) : prevUtm?.medium || (paidNow ? 'paid' : null),
      campaign: utmCampaign ? utmCampaign.slice(0, 150) : prevUtm?.campaign || null,
      isPaidAd: paidNow || Boolean(prevUtm?.isPaidAd),
      paidTs: paidNow ? nowMs : (prevUtm?.paidTs ?? null),
      ts: nowMs,
    }
    response.cookies.set(PARTNER_COOKIE_UTM, encodeCookiePayload(nextUtm), cookieOpts)
  }

  return response
}

export async function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname
  const isPartnerRegisterRoute = pathname === '/partner/register' || pathname.startsWith('/partner/register/')

  const isProtectedRoute =
    pathname.startsWith('/onboarding') ||
    pathname.startsWith('/inbox') ||
    pathname.startsWith('/dashboard') ||
    pathname.startsWith('/reports') ||
    pathname.startsWith('/marketing') ||
    pathname.startsWith('/settings') ||
    pathname.startsWith('/orders') ||
    pathname.startsWith('/customers') ||
    pathname.startsWith('/contacts') ||
    pathname.startsWith('/products') ||
    pathname.startsWith('/accounting') ||
    pathname.startsWith('/employees') ||
    pathname.startsWith('/expenses') ||
    pathname.startsWith('/purchases') ||
    pathname.startsWith('/suppliers') ||
    pathname.startsWith('/stock-opname') ||
    pathname.startsWith('/billing') ||
    ((pathname === '/partner' || pathname.startsWith('/partner/')) && !isPartnerRegisterRoute)

  const isAuthRoute = pathname === '/login' || pathname === '/register' || pathname === '/forgot-password'

  // Check if any Supabase auth cookies are present in the request
  const allCookies = request.cookies.getAll()
  const hasAuthCookie = allCookies.some(
    (c) => (c.name.startsWith('sb-') || c.name.includes('auth-token') || c.name.includes('supabase')) && Boolean(c.value)
  )

  // FAST PATH: If user has NO auth cookies, avoid calling Supabase auth API entirely
  if (!hasAuthCookie) {
    if (isProtectedRoute) {
      const redirectUrl = request.nextUrl.clone()
      redirectUrl.pathname = '/login'
      redirectUrl.searchParams.set('next', pathname)
      return applyPartnerAttributionCookies(request, NextResponse.redirect(redirectUrl))
    }
    return applyPartnerAttributionCookies(request, NextResponse.next())
  }

  // ONLY instantiate Supabase server client and check session if an auth cookie exists
  let supabaseResponse = NextResponse.next({
    request,
  })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: {
        fetch: (url, options) => {
          const controller = new AbortController()
          const timeoutId = setTimeout(() => controller.abort(), 6000)
          if (options?.signal) {
            options.signal.addEventListener('abort', () => controller.abort())
          }
          return fetch(url, { ...options, signal: controller.signal })
            .finally(() => clearTimeout(timeoutId))
        },
      },
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          // First write to the request so server components can read them
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          )
          // Then write to the response so the browser gets them
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, {
              ...options,
              maxAge: 31536000,
              sameSite: 'lax',
              path: '/'
            })
          )
        },
      },
    }
  )

  // Retrieve cached user (or fetch once) with timeout handling
  const { user, error: authError } = await getCachedUser(request, supabase)

  const isInvalidToken = isInvalidTokenError(authError)
  const isTimeoutOrNetworkError =
    !isInvalidToken &&
    (authError?.message === 'Auth timeout' ||
      (authError && (authError as any).status !== 401 && (authError as any).status !== 403 && (authError as any).status !== 400))

  // If token was revoked or invalid (e.g. 400 Bad Request on refresh token),
  // purge all dead auth cookies so browser stops sending them.
  if (isInvalidToken) {
    allCookies.forEach(c => {
      if (c.name.startsWith('sb-') || c.name.includes('auth-token') || c.name.includes('supabase')) {
        supabaseResponse.cookies.delete(c.name)
      }
    })

    if (isProtectedRoute) {
      const redirectUrl = request.nextUrl.clone()
      redirectUrl.pathname = '/login'
      redirectUrl.searchParams.set('next', pathname)
      const redirectResponse = NextResponse.redirect(redirectUrl)
      allCookies.forEach(c => {
        if (c.name.startsWith('sb-') || c.name.includes('auth-token') || c.name.includes('supabase')) {
          redirectResponse.cookies.delete(c.name)
        }
      })
      return applyPartnerAttributionCookies(request, redirectResponse)
    }
  }

  // Not logged in + trying to access protected route → redirect to login
  if (!user && isProtectedRoute) {
    if (isTimeoutOrNetworkError && hasAuthCookie) {
      console.warn('[Middleware] Supabase auth network timeout, but session cookie exists. Allowing request.')
      return applyPartnerAttributionCookies(request, supabaseResponse)
    }
    const redirectUrl = request.nextUrl.clone()
    redirectUrl.pathname = '/login'
    redirectUrl.searchParams.set('next', pathname)
    const redirectResponse = NextResponse.redirect(redirectUrl)
    allCookies.forEach(c => {
      if (c.name.startsWith('sb-') || c.name.includes('auth-token') || c.name.includes('supabase')) {
        redirectResponse.cookies.delete(c.name)
      }
    })
    return applyPartnerAttributionCookies(request, redirectResponse)
  }

  // Already logged in + trying to open /partner/register → go straight to /partner
  if (user && isPartnerRegisterRoute) {
    const redirectUrl = request.nextUrl.clone()
    redirectUrl.pathname = '/partner'
    redirectUrl.search = ''
    return applyPartnerAttributionCookies(request, NextResponse.redirect(redirectUrl))
  }

  // Already logged in + trying to access auth routes → redirect to safe next or onboarding
  if (user && isAuthRoute) {
    const nextParam = request.nextUrl.searchParams.get('next')
    const redirectUrl = request.nextUrl.clone()
    redirectUrl.pathname = safeInternalRedirectPath(nextParam, '/onboarding')
    redirectUrl.search = ''
    return applyPartnerAttributionCookies(request, NextResponse.redirect(redirectUrl))
  }

  return applyPartnerAttributionCookies(request, supabaseResponse)
}

export const config = {
  matcher: [
    /*
     * Match all request paths EXCEPT:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico, sitemap.xml, robots.txt
     * - public assets (svg, png, jpg, jpeg, gif, webp)
     */
    '/((?!_next/static|_next/image|favicon\\.ico|sitemap\\.xml|robots\\.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
