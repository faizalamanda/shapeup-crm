-- Multi-Server POS Idempotency Hardening (Vercel + Coolify)
-- 1. Safely disambiguate any historical duplicate client_attempt_id values without deleting rows.
-- 2. Enforce database-level uniqueness on (business_id, raw_source_data->>'client_attempt_id').
-- 3. Speed up idempotency and Local-First order_number collision checks (< 2ms).

WITH ranked AS (
  SELECT
    id,
    raw_source_data->>'client_attempt_id' AS attempt_id,
    ROW_NUMBER() OVER (
      PARTITION BY business_id, (raw_source_data->>'client_attempt_id')
      ORDER BY created_at ASC, id ASC
    ) AS rn
  FROM public.orders
  WHERE raw_source_data->>'client_attempt_id' IS NOT NULL
    AND raw_source_data->>'client_attempt_id' <> ''
)
UPDATE public.orders o
SET raw_source_data = jsonb_set(
  o.raw_source_data,
  '{client_attempt_id}',
  to_jsonb(r.attempt_id || '-dup-' || r.rn::text),
  true
)
FROM ranked r
WHERE o.id = r.id
  AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_business_client_attempt_id
ON public.orders (business_id, (raw_source_data->>'client_attempt_id'))
WHERE raw_source_data->>'client_attempt_id' IS NOT NULL
  AND raw_source_data->>'client_attempt_id' <> '';

CREATE INDEX IF NOT EXISTS idx_orders_business_order_number
ON public.orders (business_id, order_number);

