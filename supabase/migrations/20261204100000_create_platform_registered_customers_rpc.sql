-- =============================================================================
-- Migration: Platform Registered Customers RPC & Activity Tracking
-- Purpose:
--   1. Adds `last_active_at` column to `public.profiles` for lightweight
--      once-per-day user activity tracking (supports PostgreSQL HOT updates).
--   2. Creates `public.get_platform_registered_customers(...)` RPC for the
--      Founder Analytics (/platform-admin) "Register Customer Baru" tab:
--      - Bypasses PostgREST 1,000-row ceiling (`db-max-rows = 1000`).
--      - Joins `auth.users` (true registration & email confirmation timestamps)
--        with `profiles`, `businesses`, `business_staff`, `orders`, and `pos_shifts`.
--      - Computes multi-signal `last_active_at` & `last_active_source`.
--      - Supports server-side period filter, account type filter, funnel status
--        filter, search, sorting, and pagination (up to 5,000 rows for export).
-- =============================================================================

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS last_active_at timestamptz;

CREATE OR REPLACE FUNCTION public.get_platform_registered_customers(
  p_days integer DEFAULT 30,
  p_account_type text DEFAULT 'owner',
  p_status text DEFAULT 'all',
  p_search text DEFAULT '',
  p_sort_field text DEFAULT 'registered_at',
  p_sort_order text DEFAULT 'desc',
  p_page integer DEFAULT 1,
  p_limit integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_days integer;
  v_account_type text;
  v_status text;
  v_search text;
  v_sort_field text;
  v_sort_order text;
  v_page integer;
  v_limit integer;
  v_offset integer;
  v_now timestamptz := now();
  v_start_date timestamptz;
  v_thirty_days_ago timestamptz;
  v_result jsonb;
BEGIN
  -- 1. Security Guard: Only allow service_role (from verified /api/platform/registrations)
  --    or authenticated platform session
  IF COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Akses ditolak: Hanya Pemilik Platform / Superadmin yang diizinkan mengakses data registrasi pengguna.';
  END IF;

  -- 2. Normalize & whitelist parameters
  v_days := GREATEST(1, COALESCE(p_days, 30));
  v_account_type := CASE
    WHEN LOWER(COALESCE(p_account_type, 'owner')) IN ('owner', 'staff', 'all')
      THEN LOWER(COALESCE(p_account_type, 'owner'))
    ELSE 'owner'
  END;
  v_status := CASE
    WHEN LOWER(COALESCE(p_status, 'all')) IN ('all', 'active', 'setup', 'no_business', 'unverified', 'dormant')
      THEN LOWER(COALESCE(p_status, 'all'))
    ELSE 'all'
  END;
  v_search := BTRIM(COALESCE(p_search, ''));
  v_sort_field := CASE
    WHEN LOWER(COALESCE(p_sort_field, 'registered_at')) IN (
      'registered_at', 'last_active_at', 'name', 'business_name', 'status', 'orders_count', 'gmv'
    ) THEN LOWER(COALESCE(p_sort_field, 'registered_at'))
    ELSE 'registered_at'
  END;
  v_sort_order := CASE
    WHEN LOWER(COALESCE(p_sort_order, 'desc')) = 'asc' THEN 'asc'
    ELSE 'desc'
  END;
  v_page := GREATEST(1, COALESCE(p_page, 1));
  v_limit := GREATEST(1, LEAST(COALESCE(p_limit, 25), 5000));
  v_offset := (v_page - 1) * v_limit;

  v_start_date := v_now - make_interval(days => v_days);
  v_thirty_days_ago := v_now - INTERVAL '30 days';

  WITH valid_orders AS (
    SELECT
      o.id,
      o.business_id,
      o.user_id,
      GREATEST(0, COALESCE(o.grand_total, 0))::numeric AS gmv_val,
      COALESCE(o.order_date_utc, o.order_date, o.created_at) AS order_ts,
      o.created_at AS order_created_at
    FROM public.orders o
    WHERE LOWER(COALESCE(o.status, '')) <> 'cancelled'
  ),
  biz_order_agg AS (
    SELECT
      vo.business_id,
      COUNT(*)::bigint AS orders_count,
      COALESCE(SUM(vo.gmv_val), 0)::numeric AS gmv,
      MAX(COALESCE(vo.order_created_at, vo.order_ts)) AS last_order_at
    FROM valid_orders vo
    WHERE vo.business_id IS NOT NULL
    GROUP BY vo.business_id
  ),
  user_direct_order_agg AS (
    SELECT
      vo.user_id,
      COUNT(*)::bigint AS orders_count,
      COALESCE(SUM(vo.gmv_val), 0)::numeric AS gmv,
      MAX(COALESCE(vo.order_created_at, vo.order_ts)) AS last_order_at
    FROM valid_orders vo
    WHERE vo.user_id IS NOT NULL
    GROUP BY vo.user_id
  ),
  owner_biz_agg AS (
    SELECT
      b.owner_id,
      COUNT(DISTINCT b.id)::bigint AS owned_business_count,
      ARRAY_AGG(
        COALESCE(NULLIF(BTRIM(b.name), ''), 'Toko Tanpa Nama')
        ORDER BY b.created_at ASC, b.id ASC
      ) AS owned_business_names,
      MAX(b.created_at) AS last_biz_created_at,
      COALESCE(SUM(COALESCE(boa.orders_count, 0)), 0)::bigint AS owned_orders_count,
      COALESCE(SUM(COALESCE(boa.gmv, 0)), 0)::numeric AS owned_gmv,
      MAX(boa.last_order_at) AS owned_last_order_at
    FROM public.businesses b
    LEFT JOIN biz_order_agg boa ON boa.business_id = b.id
    WHERE b.owner_id IS NOT NULL
    GROUP BY b.owner_id
  ),
  staff_biz_agg AS (
    SELECT
      bs.profile_id,
      COUNT(DISTINCT bs.business_id)::bigint AS staff_business_count,
      ARRAY_AGG(
        DISTINCT COALESCE(NULLIF(BTRIM(b.name), ''), 'Toko Tanpa Nama')
      ) FILTER (WHERE b.id IS NOT NULL) AS staff_business_names,
      MAX(bs.created_at) AS last_staff_assigned_at,
      COALESCE(SUM(COALESCE(boa.orders_count, 0)), 0)::bigint AS staff_biz_orders_count,
      COALESCE(SUM(COALESCE(boa.gmv, 0)), 0)::numeric AS staff_biz_gmv,
      MAX(boa.last_order_at) AS staff_biz_last_order_at
    FROM public.business_staff bs
    LEFT JOIN public.businesses b ON b.id = bs.business_id
    LEFT JOIN biz_order_agg boa ON boa.business_id = bs.business_id
    WHERE bs.profile_id IS NOT NULL
    GROUP BY bs.profile_id
  ),
  shift_agg AS (
    SELECT
      ps.user_id,
      MAX(GREATEST(ps.opened_at, COALESCE(ps.closed_at, ps.opened_at))) AS last_shift_at
    FROM public.pos_shifts ps
    WHERE ps.user_id IS NOT NULL
    GROUP BY ps.user_id
  ),
  user_base AS (
    SELECT
      u.id,
      COALESCE(
        NULLIF(BTRIM(to_jsonb(p)->>'full_name'), ''),
        NULLIF(BTRIM(u.raw_user_meta_data->>'full_name'), ''),
        NULLIF(BTRIM(u.raw_user_meta_data->>'name'), ''),
        SPLIT_PART(COALESCE(u.email, ''), '@', 1),
        'Pengguna'
      ) AS name,
      COALESCE(u.email, to_jsonb(p)->>'email', '') AS email,
      u.created_at AS registered_at,
      u.email_confirmed_at,
      (u.email_confirmed_at IS NOT NULL) AS is_email_confirmed,
      u.last_sign_in_at,
      CASE
        WHEN NULLIF(to_jsonb(p)->>'last_active_at', '') IS NOT NULL
          THEN (to_jsonb(p)->>'last_active_at')::timestamptz
        ELSE NULL
      END AS profile_last_active_at,
      CASE
        WHEN COALESCE(oba.owned_business_count, 0) = 0
         AND COALESCE(sba.staff_business_count, 0) > 0
          THEN 'staff'
        ELSE 'owner'
      END AS account_type,
      CASE
        WHEN COALESCE(oba.owned_business_count, 0) > 0 THEN oba.owned_business_count
        ELSE COALESCE(sba.staff_business_count, 0)
      END AS business_count,
      CASE
        WHEN COALESCE(oba.owned_business_count, 0) > 0 THEN COALESCE(oba.owned_business_names, ARRAY[]::text[])
        ELSE COALESCE(sba.staff_business_names, ARRAY[]::text[])
      END AS business_names,
      CASE
        WHEN COALESCE(oba.owned_business_count, 0) > 0 THEN COALESCE(oba.owned_business_names[1], '')
        WHEN COALESCE(sba.staff_business_count, 0) > 0 THEN COALESCE(sba.staff_business_names[1], '')
        ELSE ''
      END AS primary_business_name,
      CASE
        WHEN COALESCE(oba.owned_business_count, 0) > 0 THEN COALESCE(oba.owned_orders_count, 0)
        ELSE COALESCE(udoa.orders_count, 0)
      END AS orders_count,
      CASE
        WHEN COALESCE(oba.owned_business_count, 0) > 0 THEN COALESCE(oba.owned_gmv, 0)::numeric
        ELSE COALESCE(udoa.gmv, 0)::numeric
      END AS gmv,
      GREATEST(
        oba.owned_last_order_at,
        udoa.last_order_at
      ) AS last_order_at,
      sa.last_shift_at,
      oba.last_biz_created_at
    FROM auth.users u
    LEFT JOIN public.profiles p ON p.id = u.id
    LEFT JOIN owner_biz_agg oba ON oba.owner_id = u.id
    LEFT JOIN staff_biz_agg sba ON sba.profile_id = u.id
    LEFT JOIN user_direct_order_agg udoa ON udoa.user_id = u.id
    LEFT JOIN shift_agg sa ON sa.user_id = u.id
    WHERE u.deleted_at IS NULL
  ),
  user_with_activity AS (
    SELECT
      ub.*,
      NULLIF(
        GREATEST(
          COALESCE(ub.profile_last_active_at, '-infinity'::timestamptz),
          COALESCE(ub.last_order_at, '-infinity'::timestamptz),
          COALESCE(ub.last_shift_at, '-infinity'::timestamptz),
          COALESCE(ub.last_sign_in_at, '-infinity'::timestamptz),
          COALESCE(ub.last_biz_created_at, '-infinity'::timestamptz)
        ),
        '-infinity'::timestamptz
      ) AS last_active_at
    FROM user_base ub
  ),
  user_classified AS (
    SELECT
      uwa.*,
      CASE
        WHEN uwa.last_active_at IS NULL THEN NULL
        WHEN uwa.profile_last_active_at = uwa.last_active_at THEN 'Aktivitas App'
        WHEN uwa.last_order_at = uwa.last_active_at THEN 'Transaksi'
        WHEN uwa.last_shift_at = uwa.last_active_at THEN 'Shift POS'
        WHEN uwa.last_sign_in_at = uwa.last_active_at THEN 'Login'
        WHEN uwa.last_biz_created_at = uwa.last_active_at THEN 'Buat Toko'
        ELSE 'Aktivitas'
      END AS last_active_source,
      CASE
        WHEN NOT uwa.is_email_confirmed THEN 'unverified'
        WHEN uwa.account_type = 'owner' AND uwa.business_count = 0 THEN 'no_business'
        WHEN (uwa.business_count > 0 OR uwa.account_type = 'staff')
         AND uwa.orders_count > 0
         AND uwa.last_active_at IS NOT NULL
         AND uwa.last_active_at >= v_thirty_days_ago THEN 'active'
        WHEN (uwa.business_count > 0 OR uwa.account_type = 'staff')
         AND uwa.orders_count = 0
         AND COALESCE(uwa.last_active_at, uwa.registered_at) >= v_thirty_days_ago THEN 'setup'
        ELSE 'dormant'
      END AS status
    FROM user_with_activity uwa
  ),
  period_search_filtered AS (
    SELECT uc.*
    FROM user_classified uc
    WHERE (v_days >= 3650 OR uc.registered_at >= v_start_date)
      AND (
        v_search = ''
        OR uc.name ILIKE '%' || v_search || '%'
        OR uc.email ILIKE '%' || v_search || '%'
        OR ARRAY_TO_STRING(uc.business_names, ' ') ILIKE '%' || v_search || '%'
      )
  ),
  account_type_filtered AS (
    SELECT psf.*
    FROM period_search_filtered psf
    WHERE v_account_type = 'all' OR psf.account_type = v_account_type
  ),
  summary_agg AS (
    SELECT
      (SELECT COUNT(*)::bigint FROM account_type_filtered) AS total_registered,
      (SELECT COUNT(*) FILTER (WHERE status = 'active')::bigint FROM account_type_filtered) AS active_count,
      (SELECT COUNT(*) FILTER (WHERE status = 'setup')::bigint FROM account_type_filtered) AS setup_count,
      (SELECT COUNT(*) FILTER (WHERE status = 'no_business')::bigint FROM account_type_filtered) AS no_business_count,
      (SELECT COUNT(*) FILTER (WHERE status = 'unverified')::bigint FROM account_type_filtered) AS unverified_count,
      (SELECT COUNT(*) FILTER (WHERE status = 'dormant')::bigint FROM account_type_filtered) AS dormant_count,
      (SELECT COUNT(*) FILTER (WHERE account_type = 'owner')::bigint FROM period_search_filtered) AS owner_count,
      (SELECT COUNT(*) FILTER (WHERE account_type = 'staff')::bigint FROM period_search_filtered) AS staff_count
  ),
  status_filtered AS (
    SELECT atf.*
    FROM account_type_filtered atf
    WHERE v_status = 'all' OR atf.status = v_status
  ),
  total_filtered_count AS (
    SELECT COUNT(*)::bigint AS total_items FROM status_filtered
  ),
  sorted_paginated AS (
    SELECT
      sf.*,
      CASE sf.status
        WHEN 'active' THEN 1
        WHEN 'setup' THEN 2
        WHEN 'no_business' THEN 3
        WHEN 'unverified' THEN 4
        ELSE 5
      END AS status_rank
    FROM status_filtered sf
    ORDER BY
      CASE WHEN v_sort_field = 'registered_at' AND v_sort_order = 'asc' THEN sf.registered_at END ASC NULLS LAST,
      CASE WHEN v_sort_field = 'registered_at' AND v_sort_order = 'desc' THEN sf.registered_at END DESC NULLS LAST,
      CASE WHEN v_sort_field = 'last_active_at' AND v_sort_order = 'asc' THEN sf.last_active_at END ASC NULLS LAST,
      CASE WHEN v_sort_field = 'last_active_at' AND v_sort_order = 'desc' THEN sf.last_active_at END DESC NULLS LAST,
      CASE WHEN v_sort_field = 'name' AND v_sort_order = 'asc' THEN LOWER(sf.name) END ASC NULLS LAST,
      CASE WHEN v_sort_field = 'name' AND v_sort_order = 'desc' THEN LOWER(sf.name) END DESC NULLS LAST,
      CASE WHEN v_sort_field = 'business_name' AND v_sort_order = 'asc' THEN LOWER(NULLIF(sf.primary_business_name, '')) END ASC NULLS LAST,
      CASE WHEN v_sort_field = 'business_name' AND v_sort_order = 'desc' THEN LOWER(NULLIF(sf.primary_business_name, '')) END DESC NULLS LAST,
      CASE WHEN v_sort_field = 'status' AND v_sort_order = 'asc' THEN
        CASE sf.status WHEN 'active' THEN 1 WHEN 'setup' THEN 2 WHEN 'no_business' THEN 3 WHEN 'unverified' THEN 4 ELSE 5 END
      END ASC NULLS LAST,
      CASE WHEN v_sort_field = 'status' AND v_sort_order = 'desc' THEN
        CASE sf.status WHEN 'active' THEN 1 WHEN 'setup' THEN 2 WHEN 'no_business' THEN 3 WHEN 'unverified' THEN 4 ELSE 5 END
      END DESC NULLS LAST,
      CASE WHEN v_sort_field = 'orders_count' AND v_sort_order = 'asc' THEN sf.orders_count END ASC NULLS LAST,
      CASE WHEN v_sort_field = 'orders_count' AND v_sort_order = 'desc' THEN sf.orders_count END DESC NULLS LAST,
      CASE WHEN v_sort_field = 'gmv' AND v_sort_order = 'asc' THEN sf.gmv END ASC NULLS LAST,
      CASE WHEN v_sort_field = 'gmv' AND v_sort_order = 'desc' THEN sf.gmv END DESC NULLS LAST,
      sf.registered_at DESC,
      sf.id ASC
    LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'summary', (
      SELECT jsonb_build_object(
        'totalRegistered', sa.total_registered,
        'active', sa.active_count,
        'setup', sa.setup_count,
        'noBusiness', sa.no_business_count,
        'unverified', sa.unverified_count,
        'dormant', sa.dormant_count,
        'ownerCount', sa.owner_count,
        'staffCount', sa.staff_count
      )
      FROM summary_agg sa
    ),
    'items', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', sp.id,
          'name', sp.name,
          'email', sp.email,
          'accountType', sp.account_type,
          'registeredAt', sp.registered_at,
          'emailConfirmedAt', sp.email_confirmed_at,
          'isEmailConfirmed', sp.is_email_confirmed,
          'lastSignInAt', sp.last_sign_in_at,
          'lastActiveAt', sp.last_active_at,
          'lastActiveSource', sp.last_active_source,
          'businessCount', sp.business_count,
          'primaryBusinessName', NULLIF(sp.primary_business_name, ''),
          'businessNames', sp.business_names,
          'ordersCount', sp.orders_count,
          'gmv', sp.gmv,
          'status', sp.status
        )
      )
      FROM sorted_paginated sp
    ), '[]'::jsonb),
    'pagination', (
      SELECT jsonb_build_object(
        'page', v_page,
        'limit', v_limit,
        'total', tfc.total_items,
        'totalPages', GREATEST(1, CEIL(tfc.total_items::numeric / v_limit::numeric)::integer)
      )
      FROM total_filtered_count tfc
    ),
    'serverTime', to_jsonb(v_now)
  )
  INTO v_result;

  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_platform_registered_customers(
  integer, text, text, text, text, text, integer, integer
) TO authenticated;

GRANT EXECUTE ON FUNCTION public.get_platform_registered_customers(
  integer, text, text, text, text, text, integer, integer
) TO service_role;

