-- Migration: 20261218112500_add_customer_tags_to_metrics_and_rpc.sql
-- Description:
--   1. Append `tags` (jsonb array) to public.customer_metrics view WITHOUT DROP CASCADE
--      so dependent views/RPCs remain intact, preserving WITH (security_invoker = true).
--   2. Add GIN index on public.customers ((metadata->'tags')) for fast containment filtering.
--   3. Add SECURITY DEFINER RPC `get_customer_tags_summary(p_business_id uuid)` with
--      strict multi-tenant auth.uid() guard to list all distinct customer labels & counts
--      without hitting PostgREST db-max-rows = 1000.

-- 1. Update public.customer_metrics (append-only column addition)
CREATE OR REPLACE VIEW public.customer_metrics WITH (security_invoker = true) AS
SELECT
  c.id                                                        AS customer_id,
  c.business_id,
  c.name,
  c.phone,
  c.email,
  c.category,
  -- First completed order date (Customer Acquisition Event Date)
  (SELECT MIN(o1.order_date)
   FROM public.orders o1
   WHERE o1.customer_id = c.id
     AND o1.business_id = c.business_id
     AND o1.status = 'completed')                             AS first_order_date,

  -- joined_at: Acquisition Date if purchased, fallback to created_at if prospect
  COALESCE(
    (SELECT MIN(o1.order_date)
     FROM public.orders o1
     WHERE o1.customer_id = c.id
       AND o1.business_id = c.business_id
       AND o1.status = 'completed'),
    c.created_at
  )                                                           AS joined_at,

  -- Construct address from address_data JSONB
  CASE
    WHEN c.address_data IS NOT NULL THEN
      CONCAT_WS(', ',
        NULLIF(TRIM(c.address_data->>'address_line1'), ''),
        NULLIF(TRIM(c.address_data->>'address_line2'), ''),
        NULLIF(TRIM(c.address_data->>'subdistrict'), ''),
        NULLIF(TRIM(c.address_data->>'city'), ''),
        NULLIF(TRIM(c.address_data->>'state'), ''),
        NULLIF(TRIM(c.address_data->>'postcode'), ''),
        NULLIF(TRIM(c.address_data->>'country'), '')
      )
    ELSE NULL
  END                                                         AS address,

  -- Completed metrics (Only status = 'completed')
  COALESCE(count(o_comp.id), 0)                               AS completed_order_count,
  COALESCE(count(o_comp.id), 0)                               AS total_order_count,
  COALESCE(sum(o_comp.grand_total), 0)                        AS ltv,
  CASE
    WHEN count(o_comp.id) > 0 THEN COALESCE(sum(o_comp.grand_total), 0) / count(o_comp.id)
    ELSE 0
  END                                                         AS aov,

  -- Absolute last order attributes (any status)
  (SELECT o2.order_date
   FROM public.orders o2
   WHERE o2.customer_id = c.id
     AND o2.business_id = c.business_id
   ORDER BY o2.order_date DESC
   LIMIT 1)                                                   AS last_order_date,

  (SELECT o2.status
   FROM public.orders o2
   WHERE o2.customer_id = c.id
     AND o2.business_id = c.business_id
   ORDER BY o2.order_date DESC
   LIMIT 1)                                                   AS last_order_status,

  -- Days since last COMPLETED order
  CASE
    WHEN EXISTS (
      SELECT 1 FROM public.orders o3
      WHERE o3.customer_id = c.id
        AND o3.status = 'completed'
        AND o3.business_id = c.business_id
    ) THEN EXTRACT(EPOCH FROM (NOW() - (
      SELECT o3.order_date
      FROM public.orders o3
      WHERE o3.customer_id = c.id
        AND o3.status = 'completed'
        AND o3.business_id = c.business_id
      ORDER BY o3.order_date DESC
      LIMIT 1
    ))) / 86400
    ELSE NULL
  END                                                         AS days_since_last_order,

  -- ─── Loyalty Columns ───────────────────────────────────────
  COALESCE(cp.current_points, 0)                              AS loyalty_points,
  COALESCE(cp.lifetime_earned, 0)                             AS loyalty_lifetime_earned,
  COALESCE(cp.lifetime_redeemed, 0)                           AS loyalty_lifetime_redeemed,
  COALESCE(cp.tier, 'Bronze')                                 AS loyalty_tier,
  cp.last_activity_at                                         AS loyalty_last_activity_at,

  -- ─── CRM Tags / Labels ─────────────────────────────────────
  CASE
    WHEN c.metadata IS NOT NULL AND jsonb_typeof(c.metadata->'tags') = 'array'
    THEN c.metadata->'tags'
    ELSE '[]'::jsonb
  END                                                         AS tags

FROM public.customers c
LEFT JOIN public.orders o_comp
  ON o_comp.customer_id = c.id
  AND o_comp.business_id = c.business_id
  AND o_comp.status = 'completed'
LEFT JOIN public.customer_points cp
  ON cp.customer_id = c.id
  AND cp.business_id = c.business_id
GROUP BY
  c.id, c.business_id, c.name, c.phone, c.email,
  c.category, c.created_at, c.address_data, c.metadata,
  cp.current_points, cp.lifetime_earned, cp.lifetime_redeemed,
  cp.tier, cp.last_activity_at;

GRANT SELECT ON public.customer_metrics TO authenticated;
GRANT SELECT ON public.customer_metrics TO anon;

-- 2. GIN index for fast JSONB @> tag containment queries
CREATE INDEX IF NOT EXISTS idx_customers_metadata_tags_gin
  ON public.customers USING gin ((metadata->'tags') jsonb_path_ops)
  WHERE metadata IS NOT NULL;

-- 3. RPC to fetch all distinct customer tags + counts for a business
CREATE OR REPLACE FUNCTION public.get_customer_tags_summary(p_business_id uuid)
RETURNS TABLE (
  tag text,
  customer_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
    IF auth.uid() IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = p_business_id AND b.owner_id = auth.uid()
      UNION ALL
      SELECT 1 FROM public.business_staff bs
      WHERE bs.business_id = p_business_id AND bs.profile_id = auth.uid()
    ) THEN
      RAISE EXCEPTION 'Forbidden: Anda tidak memiliki akses ke bisnis ini' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN QUERY
  SELECT
    t.tag_val AS tag,
    COUNT(DISTINCT c.id) AS customer_count
  FROM public.customers c
  CROSS JOIN LATERAL jsonb_array_elements_text(c.metadata->'tags') AS t(tag_val)
  WHERE c.business_id = p_business_id
    AND c.metadata IS NOT NULL
    AND jsonb_typeof(c.metadata->'tags') = 'array'
    AND BTRIM(t.tag_val) <> ''
  GROUP BY t.tag_val
  ORDER BY COUNT(DISTINCT c.id) DESC, t.tag_val ASC;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_customer_tags_summary(uuid) TO authenticated;

