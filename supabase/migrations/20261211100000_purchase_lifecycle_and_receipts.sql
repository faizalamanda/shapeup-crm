-- Migration: 20261211100000_purchase_lifecycle_and_receipts.sql
-- Description:
--   Phase 2 Purchase Lifecycle (Zoho-style 3-dimension status + partial receipts + ACID payment & append-only void):
--   1. Add document_status, receipt_status, supplier_reference, payment_terms, notes, audit void columns to public.purchases.
--   2. Create public.purchase_items, public.purchase_receipts, public.purchase_receipt_items.
--   3. Add is_advance & void audit columns to public.purchase_payments.
--   4. Upgrade RLS policies on purchase tables to Owner + Staff union (Rule 15).
--   5. Backfill existing posted purchases as ordered + full + purchase_items.
--   6. Create / update Semi-Modular ACID RPCs:
--      - create_purchase_transaction_v1 (instant ordered + full, also inserts purchase_items)
--      - save_purchase_draft_v1 (create/update draft or ordered without posting journal/stock)
--      - receive_purchase_goods_v1 (partial/full receipt with WAC & stock_moves)
--      - pay_purchase_v1 (ACID payment replacing manual rollback)
--      - void_purchase_v1 (delete if draft, else append-only void with reversing journal & compensating stock_moves)

-- 1. Columns on public.purchases
ALTER TABLE public.purchases
  ADD COLUMN IF NOT EXISTS document_status TEXT NOT NULL DEFAULT 'ordered'
    CHECK (document_status IN ('draft', 'ordered', 'void')),
  ADD COLUMN IF NOT EXISTS receipt_status TEXT NOT NULL DEFAULT 'none'
    CHECK (receipt_status IN ('none', 'partial', 'full')),
  ADD COLUMN IF NOT EXISTS supplier_reference TEXT,
  ADD COLUMN IF NOT EXISTS payment_terms TEXT DEFAULT 'custom',
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS ordered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS voided_by UUID,
  ADD COLUMN IF NOT EXISTS void_reason TEXT,
  ADD COLUMN IF NOT EXISTS reversal_transaction_id UUID REFERENCES public.transactions(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_purchases_biz_doc_status ON public.purchases (business_id, document_status);
CREATE INDEX IF NOT EXISTS idx_purchases_biz_receipt_status ON public.purchases (business_id, receipt_status);

-- 2. Table public.purchase_items
CREATE TABLE IF NOT EXISTS public.purchase_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  purchase_id UUID NOT NULL REFERENCES public.purchases(id) ON DELETE CASCADE,
  product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,
  variant_id UUID REFERENCES public.product_variants(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  account_id UUID REFERENCES public.accounts(id) ON DELETE SET NULL,
  quantity NUMERIC NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC NOT NULL CHECK (unit_price >= 0),
  qty_received NUMERIC NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  is_physical BOOLEAN NOT NULL DEFAULT true,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase_id ON public.purchase_items (purchase_id);
ALTER TABLE public.purchase_items ENABLE ROW LEVEL SECURITY;

-- 3. Table public.purchase_receipts
CREATE TABLE IF NOT EXISTS public.purchase_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  purchase_id UUID NOT NULL REFERENCES public.purchases(id) ON DELETE CASCADE,
  receipt_number TEXT NOT NULL,
  received_date DATE NOT NULL DEFAULT current_date,
  transaction_id UUID REFERENCES public.transactions(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'void')),
  notes TEXT,
  attachment_url TEXT,
  voided_at TIMESTAMPTZ,
  voided_by UUID,
  void_reason TEXT,
  reversal_transaction_id UUID REFERENCES public.transactions(id) ON DELETE SET NULL,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_purchase_receipts_purchase_id ON public.purchase_receipts (purchase_id);
ALTER TABLE public.purchase_receipts ENABLE ROW LEVEL SECURITY;

-- 4. Table public.purchase_receipt_items
CREATE TABLE IF NOT EXISTS public.purchase_receipt_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  receipt_id UUID NOT NULL REFERENCES public.purchase_receipts(id) ON DELETE CASCADE,
  purchase_item_id UUID NOT NULL REFERENCES public.purchase_items(id) ON DELETE CASCADE,
  product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,
  quantity NUMERIC NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC NOT NULL CHECK (unit_cost >= 0)
);

CREATE INDEX IF NOT EXISTS idx_purchase_receipt_items_receipt_id ON public.purchase_receipt_items (receipt_id);
ALTER TABLE public.purchase_receipt_items ENABLE ROW LEVEL SECURITY;

-- 5. Columns on public.purchase_payments
ALTER TABLE public.purchase_payments
  ADD COLUMN IF NOT EXISTS is_advance BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'void')),
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS voided_by UUID,
  ADD COLUMN IF NOT EXISTS void_reason TEXT,
  ADD COLUMN IF NOT EXISTS reversal_transaction_id UUID REFERENCES public.transactions(id) ON DELETE SET NULL;

-- 6. Multi-Tenant RLS Policies (Rule 15: Owner + Staff Union + active_business_id fallback)
DROP POLICY IF EXISTS "Users can manage their own business purchases" ON public.purchases;
CREATE POLICY "Users can manage their own business purchases" ON public.purchases
  FOR ALL TO authenticated
  USING (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  )
  WITH CHECK (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  );

DROP POLICY IF EXISTS "Users can manage their own business purchase_payments" ON public.purchase_payments;
CREATE POLICY "Users can manage their own business purchase_payments" ON public.purchase_payments
  FOR ALL TO authenticated
  USING (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  )
  WITH CHECK (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  );

DROP POLICY IF EXISTS "Users can manage their own business purchase_items" ON public.purchase_items;
CREATE POLICY "Users can manage their own business purchase_items" ON public.purchase_items
  FOR ALL TO authenticated
  USING (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  )
  WITH CHECK (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  );

DROP POLICY IF EXISTS "Users can manage their own business purchase_receipts" ON public.purchase_receipts;
CREATE POLICY "Users can manage their own business purchase_receipts" ON public.purchase_receipts
  FOR ALL TO authenticated
  USING (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  )
  WITH CHECK (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  );

DROP POLICY IF EXISTS "Users can manage their own business purchase_receipt_items" ON public.purchase_receipt_items;
CREATE POLICY "Users can manage their own business purchase_receipt_items" ON public.purchase_receipt_items
  FOR ALL TO authenticated
  USING (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  )
  WITH CHECK (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  );

-- 7. Backfill existing posted purchases
UPDATE public.purchases
SET
  document_status = 'ordered',
  receipt_status = 'full',
  ordered_at = COALESCE(ordered_at, created_at)
WHERE receipt_status = 'none' AND transaction_id IS NOT NULL;

INSERT INTO public.purchase_items (
  business_id, purchase_id, product_id, variant_id, description,
  quantity, unit_price, qty_received, is_physical, sort_order
)
SELECT
  p.business_id,
  p.id,
  CASE
    WHEN NULLIF(it->>'product_id', '') IS NOT NULL
      AND EXISTS (SELECT 1 FROM public.products pr WHERE pr.id = (it->>'product_id')::UUID)
    THEN (it->>'product_id')::UUID
    ELSE NULL
  END,
  CASE
    WHEN NULLIF(it->>'variant_id', '') IS NOT NULL
      AND EXISTS (SELECT 1 FROM public.product_variants pv WHERE pv.id = (it->>'variant_id')::UUID)
    THEN (it->>'variant_id')::UUID
    ELSE NULL
  END,
  COALESCE(NULLIF(it->>'name', ''), 'Item'),
  GREATEST(1, COALESCE((it->>'quantity')::NUMERIC, 1)),
  GREATEST(0, COALESCE((it->>'price')::NUMERIC, 0)),
  GREATEST(1, COALESCE((it->>'quantity')::NUMERIC, 1)),
  COALESCE((it->>'is_physical')::BOOLEAN, true),
  (idx - 1)::INT
FROM public.purchases p
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(p.items_json, '[]'::jsonb)) WITH ORDINALITY AS arr(it, idx)
WHERE NOT EXISTS (
  SELECT 1 FROM public.purchase_items pi WHERE pi.purchase_id = p.id
);

