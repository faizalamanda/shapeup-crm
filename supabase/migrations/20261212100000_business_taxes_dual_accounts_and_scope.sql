-- Migration: 20261212100000_business_taxes_dual_accounts_and_scope.sql
-- Description:
--   1. Add dual accounting columns to public.business_taxes:
--      - sales_account_id (used on Sales Invoices / POS)
--      - purchase_account_id (used on Purchases & Expenses)
--      - applies_to ('sales' | 'purchase' | 'both')
--      - description (optional UMKM-friendly note)
--   2. Backfill existing rows safely and idempotently so existing businesses
--      retain exact accounting behavior (Sales: 201200/105100; Purchase: 105100/201200).

ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS is_pkp boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS default_tax_inclusive boolean NOT NULL DEFAULT false;

ALTER TABLE public.business_taxes
  ADD COLUMN IF NOT EXISTS sales_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS purchase_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS applies_to text NOT NULL DEFAULT 'both',
  ADD COLUMN IF NOT EXISTS dpp_ratio numeric(10,6) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS description text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'business_taxes_dpp_ratio_check'
      AND conrelid = 'public.business_taxes'::regclass
  ) THEN
    ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS is_pkp boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS default_tax_inclusive boolean NOT NULL DEFAULT false;

ALTER TABLE public.business_taxes
      ADD CONSTRAINT business_taxes_dpp_ratio_check
      CHECK (dpp_ratio > 0 AND dpp_ratio <= 1);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'business_taxes_applies_to_check'
      AND conrelid = 'public.business_taxes'::regclass
  ) THEN
    ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS is_pkp boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS default_tax_inclusive boolean NOT NULL DEFAULT false;

ALTER TABLE public.business_taxes
      ADD CONSTRAINT business_taxes_applies_to_check
      CHECK (applies_to IN ('sales', 'purchase', 'both'));
  END IF;
END $$;

-- Backfill sales_account_id from legacy account_id or default COA (201200 / 105100)
UPDATE public.business_taxes bt
SET sales_account_id = COALESCE(
  bt.account_id,
  (
    SELECT a.id
    FROM public.accounts a
    WHERE a.business_id = bt.business_id
      AND a.code = CASE WHEN bt.tax_type = 'withholding_tax' THEN '105100' ELSE '201200' END
    LIMIT 1
  )
)
WHERE bt.sales_account_id IS NULL;

-- Backfill purchase_account_id from default COA (105100 for sales_tax, 201200 for withholding_tax)
UPDATE public.business_taxes bt
SET purchase_account_id = (
  SELECT a.id
  FROM public.accounts a
  WHERE a.business_id = bt.business_id
    AND a.code = CASE WHEN bt.tax_type = 'withholding_tax' THEN '201200' ELSE '105100' END
  LIMIT 1
)
WHERE bt.purchase_account_id IS NULL;

-- Keep legacy account_id synced with sales_account_id when null
UPDATE public.business_taxes bt
SET account_id = bt.sales_account_id
WHERE bt.account_id IS NULL
  AND bt.sales_account_id IS NOT NULL;

