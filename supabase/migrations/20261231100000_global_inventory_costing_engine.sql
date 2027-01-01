-- Migration: 20261231100000_global_inventory_costing_engine.sql
-- Description: Global Inventory Costing & Valuation Engine (Opsi 1: AVERAGE / FIFO / LIFO)
--   1. Adds default_valuation_method on public.businesses (default 'AVERAGE' -> 0% regression).
--   2. Adds valuation_method & last_purchase_cost on public.products, last_purchase_cost on public.product_variants.
--   3. Creates append-only tables: inventory_cost_layers, inventory_cost_consumptions, inventory_valuation_audit_log
--      with Multi-Tenant RLS union (Rule 15) and future-ready lot_number / expiry_date columns.
--   4. Enforces DB-level data integrity via triggers:
--      - trg_products_default_valuation_method (auto-fill from business default on INSERT)
--      - trg_products_lock_valuation_method (hard-lock after first non-cancelled stock_moves)
--   5. Creates centralized ACID SQL costing functions (SECURITY DEFINER, SET search_path = public):
--      - fn_costing_record_in
--      - fn_costing_record_out
--      - fn_costing_record_out_batch (1-roundtrip canonical lock ordering anti-deadlock)
--      - fn_costing_get_product_valuation
--      - fn_costing_audit_reconcile
--   6. Updates bulk_delete_products to safely clean up cost layers & consumptions when forceStockCleanup = true.

-- ============================================================================
-- 1. SCHEMA ENHANCEMENTS ON EXISTING TABLES (ADDITIVE & ZERO-BREAKING)
-- ============================================================================

ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS default_valuation_method TEXT NOT NULL DEFAULT 'AVERAGE';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'businesses_default_valuation_method_check'
  ) THEN
    ALTER TABLE public.businesses
      ADD CONSTRAINT businesses_default_valuation_method_check
      CHECK (default_valuation_method IN ('AVERAGE', 'FIFO', 'LIFO'));
  END IF;
END $$;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS valuation_method TEXT NOT NULL DEFAULT 'AVERAGE',
  ADD COLUMN IF NOT EXISTS last_purchase_cost NUMERIC(15,4) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'products_valuation_method_check'
  ) THEN
    ALTER TABLE public.products
      ADD CONSTRAINT products_valuation_method_check
      CHECK (valuation_method IN ('AVERAGE', 'FIFO', 'LIFO'));
  END IF;
END $$;

ALTER TABLE public.product_variants
  ADD COLUMN IF NOT EXISTS last_purchase_cost NUMERIC(15,4) NOT NULL DEFAULT 0;

-- ============================================================================
-- 2. CORE COSTING TABLES (APPEND-ONLY & MULTI-TENANT RLS)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.inventory_cost_layers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  variant_id UUID NULL REFERENCES public.product_variants(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL, -- 'purchase', 'opening', 'import', 'opname', 'sales_return', 'rma_receive', 'purchase_return_void', 'merge'
  source_id UUID NULL,
  stock_move_id UUID NULL REFERENCES public.stock_moves(id) ON DELETE SET NULL,
  reference TEXT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  qty_initial NUMERIC(15,4) NOT NULL CHECK (qty_initial > 0),
  qty_remaining NUMERIC(15,4) NOT NULL CHECK (qty_remaining >= 0 AND qty_remaining <= qty_initial),
  unit_cost NUMERIC(15,4) NOT NULL CHECK (unit_cost >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'depleted', 'voided')),
  lot_number VARCHAR(100) NULL,
  expiry_date DATE NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Fast FIFO (ASC) & LIFO (DESC) consumption lookup per discrete SKU (product + variant)
CREATE INDEX IF NOT EXISTS idx_inventory_cost_layers_sku_active
  ON public.inventory_cost_layers (
    business_id,
    product_id,
    COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    status,
    received_at,
    id
  );

-- Fast lookup by source (e.g., Purchase Return preferring origin PO layer)
CREATE INDEX IF NOT EXISTS idx_inventory_cost_layers_source
  ON public.inventory_cost_layers (business_id, source_type, source_id)
  WHERE source_id IS NOT NULL;

-- PostgreSQL-level idempotency guard: prevent duplicate layers from retried stock_moves
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_cost_layers_move_unique
  ON public.inventory_cost_layers (business_id, stock_move_id)
  WHERE stock_move_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.inventory_cost_consumptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  variant_id UUID NULL REFERENCES public.product_variants(id) ON DELETE SET NULL,
  layer_id UUID NULL REFERENCES public.inventory_cost_layers(id) ON DELETE RESTRICT,
  stock_move_id UUID NULL REFERENCES public.stock_moves(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL, -- 'order', 'opname', 'purchase_return', 'purchase_void', 'pos_exchange', 'rma_exchange', 'import', 'merge'
  source_id UUID NULL,
  reference TEXT NULL,
  qty_consumed NUMERIC(15,4) NOT NULL CHECK (qty_consumed > 0),
  unit_cost NUMERIC(15,4) NOT NULL CHECK (unit_cost >= 0),
  total_cost NUMERIC(15,4) NOT NULL,
  is_shortage BOOLEAN NOT NULL DEFAULT false,
  shortage_settled_qty NUMERIC(15,4) NOT NULL DEFAULT 0 CHECK (shortage_settled_qty >= 0 AND shortage_settled_qty <= qty_consumed),
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Fast shortage settlement lookup when new inventory arrives
CREATE INDEX IF NOT EXISTS idx_inventory_cost_consumptions_shortage
  ON public.inventory_cost_consumptions (
    business_id,
    product_id,
    COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    consumed_at,
    id
  )
  WHERE is_shortage = true AND shortage_settled_qty < qty_consumed;

-- Fast idempotency & audit lookup by source document or stock_move
CREATE INDEX IF NOT EXISTS idx_inventory_cost_consumptions_source
  ON public.inventory_cost_consumptions (business_id, source_type, source_id, product_id)
  WHERE source_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_inventory_cost_consumptions_layer
  ON public.inventory_cost_consumptions (layer_id)
  WHERE layer_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.inventory_valuation_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID NULL REFERENCES public.products(id) ON DELETE SET NULL,
  scope TEXT NOT NULL CHECK (scope IN ('business_default', 'product_method')),
  old_value TEXT NULL,
  new_value TEXT NOT NULL,
  reason TEXT NULL,
  changed_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inventory_valuation_audit_log_biz
  ON public.inventory_valuation_audit_log (business_id, created_at DESC);

-- Enable RLS on all 3 tables with Multi-Tenant Union Policy (Rule 15)
ALTER TABLE public.inventory_cost_layers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_cost_consumptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_valuation_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Tenant access inventory_cost_layers" ON public.inventory_cost_layers;
CREATE POLICY "Tenant access inventory_cost_layers" ON public.inventory_cost_layers
  FOR ALL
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

DROP POLICY IF EXISTS "Tenant access inventory_cost_consumptions" ON public.inventory_cost_consumptions;
CREATE POLICY "Tenant access inventory_cost_consumptions" ON public.inventory_cost_consumptions
  FOR ALL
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

DROP POLICY IF EXISTS "Tenant access inventory_valuation_audit_log" ON public.inventory_valuation_audit_log;
CREATE POLICY "Tenant access inventory_valuation_audit_log" ON public.inventory_valuation_audit_log
  FOR ALL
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

-- ============================================================================
-- 3. DATABASE TRIGGERS FOR DATA INTEGRITY (UNBREAKABLE ACROSS ALL ENTRY POINTS)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.trg_fn_products_default_valuation_method()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_biz_default TEXT;
BEGIN
  -- Non-physical or recipe (variable HPP) products always default to AVERAGE
  -- (for variable HPP, costing method applies to the raw material ingredients).
  IF COALESCE(NEW.type, 'physical') <> 'physical' OR COALESCE(NEW.hpp_type, 'fixed') = 'variable' THEN
    NEW.valuation_method := 'AVERAGE';
    RETURN NEW;
  END IF;

  IF NEW.valuation_method IS NULL OR trim(NEW.valuation_method) = '' THEN
    SELECT default_valuation_method INTO v_biz_default
    FROM public.businesses
    WHERE id = NEW.business_id;

    NEW.valuation_method := COALESCE(NULLIF(upper(trim(v_biz_default)), ''), 'AVERAGE');
  ELSE
    NEW.valuation_method := upper(trim(NEW.valuation_method));
  END IF;

  IF NEW.valuation_method NOT IN ('AVERAGE', 'FIFO', 'LIFO') THEN
    NEW.valuation_method := 'AVERAGE';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_products_default_valuation_method ON public.products;
CREATE TRIGGER trg_products_default_valuation_method
  BEFORE INSERT ON public.products
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_products_default_valuation_method();

CREATE OR REPLACE FUNCTION public.trg_fn_products_lock_valuation_method()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.valuation_method IS DISTINCT FROM NEW.valuation_method THEN
    NEW.valuation_method := upper(trim(COALESCE(NEW.valuation_method, 'AVERAGE')));

    IF EXISTS (
      SELECT 1
      FROM public.stock_moves
      WHERE business_id = NEW.business_id
        AND product_id = NEW.id
        AND status <> 'cancelled'
      LIMIT 1
    ) THEN
      RAISE EXCEPTION 'Metode penilaian HPP produk ini terkunci karena sudah memiliki riwayat transaksi stok.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_products_lock_valuation_method ON public.products;
CREATE TRIGGER trg_products_lock_valuation_method
  BEFORE UPDATE OF valuation_method ON public.products
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_products_lock_valuation_method();

-- ============================================================================
-- 4. CENTRALIZED ACID COSTING ENGINE FUNCTIONS
-- ============================================================================

-- Helper: sync product / variant cached cost_price to effective weighted average of active layers
-- so existing 0ms queries (get_inventory_summary_metrics, POS Catalog, Price Guard) stay 100% in sync with GL 102000.
CREATE OR REPLACE FUNCTION public.fn_costing_sync_cached_cost(
  p_business_id UUID,
  p_product_id UUID,
  p_variant_id UUID DEFAULT NULL,
  p_fallback_cost NUMERIC DEFAULT NULL
)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_total_qty NUMERIC(15,4) := 0;
  v_total_val NUMERIC(18,4) := 0;
  v_effective_cost NUMERIC(15,4);
  v_zero_uuid UUID := '00000000-0000-0000-0000-000000000000'::uuid;
BEGIN
  SELECT
    COALESCE(SUM(qty_remaining), 0),
    COALESCE(SUM(qty_remaining * unit_cost), 0)
  INTO v_total_qty, v_total_val
  FROM public.inventory_cost_layers
  WHERE business_id = p_business_id
    AND product_id = p_product_id
    AND COALESCE(variant_id, v_zero_uuid) = COALESCE(p_variant_id, v_zero_uuid)
    AND status = 'active'
    AND qty_remaining > 0;

  IF v_total_qty > 0 THEN
    v_effective_cost := ROUND(v_total_val / v_total_qty, 4);
  ELSE
    v_effective_cost := COALESCE(p_fallback_cost, 0);
  END IF;

  IF p_variant_id IS NOT NULL THEN
    UPDATE public.product_variants
    SET cost_price = v_effective_cost
    WHERE id = p_variant_id AND business_id = p_business_id;
  ELSE
    UPDATE public.products
    SET cost_price = v_effective_cost
    WHERE id = p_product_id AND business_id = p_business_id;
  END IF;

  RETURN v_effective_cost;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4.1 fn_costing_record_in: Single Entry Point for ALL Incoming Main-Bucket Stock
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_costing_record_in(
  p_business_id UUID,
  p_product_id UUID,
  p_variant_id UUID DEFAULT NULL,
  p_qty NUMERIC DEFAULT 0,
  p_unit_cost NUMERIC DEFAULT 0,
  p_source_type TEXT DEFAULT 'purchase',
  p_source_id UUID DEFAULT NULL,
  p_stock_move_id UUID DEFAULT NULL,
  p_reference TEXT DEFAULT NULL,
  p_received_at TIMESTAMPTZ DEFAULT now(),
  p_qty_already_applied BOOLEAN DEFAULT true,
  p_lot_number VARCHAR(100) DEFAULT NULL,
  p_expiry_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_zero_uuid UUID := '00000000-0000-0000-0000-000000000000'::uuid;
  v_method TEXT;
  v_current_qty NUMERIC(15,4) := 0;
  v_current_cost NUMERIC(15,4) := 0;
  v_prev_qty NUMERIC(15,4) := 0;
  v_new_cost NUMERIC(15,4) := 0;
  v_existing_layer_id UUID;
  v_layer_id UUID;
  v_remaining_to_layer NUMERIC(15,4);
  v_shortage_row RECORD;
  v_settle_qty NUMERIC(15,4);
  v_total_shortage_settled NUMERIC(15,4) := 0;
  v_shortage_variance NUMERIC(18,4) := 0;
BEGIN
  -- Multi-tenant security guard
  IF current_user NOT IN ('service_role', 'postgres') THEN
    IF v_caller_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.businesses WHERE id = p_business_id AND owner_id = v_caller_id
      UNION
      SELECT 1 FROM public.business_staff WHERE business_id = p_business_id AND profile_id = v_caller_id
    ) THEN
      RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki akses ke unit bisnis ini.';
    END IF;
  END IF;

  IF p_qty IS NULL OR p_qty <= 0 THEN
    RETURN jsonb_build_object(
      'success', true,
      'skipped', true,
      'reason', 'non_positive_qty'
    );
  END IF;

  p_unit_cost := GREATEST(0, COALESCE(p_unit_cost, 0));

  -- Idempotency check by stock_move_id
  IF p_stock_move_id IS NOT NULL THEN
    SELECT id INTO v_existing_layer_id
    FROM public.inventory_cost_layers
    WHERE business_id = p_business_id AND stock_move_id = p_stock_move_id
    LIMIT 1;

    IF v_existing_layer_id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', true,
        'idempotent_hit', true,
        'layer_id', v_existing_layer_id,
        'shortage_settled_qty', 0,
        'shortage_variance', 0
      );
    END IF;
  END IF;

  -- Lock parent product row and read valuation_method
  SELECT COALESCE(valuation_method, 'AVERAGE'), COALESCE(stock_quantity, 0), COALESCE(cost_price, 0)
  INTO v_method, v_current_qty, v_current_cost
  FROM public.products
  WHERE id = p_product_id AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Produk tidak ditemukan pada unit bisnis ini.';
  END IF;

  -- If variant is specified, lock variant row and read its stock & cost
  IF p_variant_id IS NOT NULL THEN
    SELECT COALESCE(stock_quantity, 0), COALESCE(cost_price, v_current_cost, 0)
    INTO v_current_qty, v_current_cost
    FROM public.product_variants
    WHERE id = p_variant_id AND product_id = p_product_id AND business_id = p_business_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Varian produk tidak ditemukan pada produk ini.';
    END IF;
  END IF;

  -- Track last_purchase_cost whenever goods arrive from a purchase
  IF p_source_type = 'purchase' AND p_unit_cost > 0 THEN
    IF p_variant_id IS NOT NULL THEN
      UPDATE public.product_variants
      SET last_purchase_cost = p_unit_cost
      WHERE id = p_variant_id AND business_id = p_business_id;
    END IF;
    UPDATE public.products
    SET last_purchase_cost = p_unit_cost
    WHERE id = p_product_id AND business_id = p_business_id;
  END IF;

  -- BRANCH A: AVERAGE (Moving Weighted Average Cost)
  IF v_method = 'AVERAGE' THEN
    IF p_qty_already_applied THEN
      v_prev_qty := v_current_qty - p_qty;
    ELSE
      v_prev_qty := v_current_qty;
    END IF;

    IF v_prev_qty <= 0 THEN
      v_new_cost := p_unit_cost;
    ELSE
      v_new_cost := ROUND(((v_prev_qty * v_current_cost) + (p_qty * p_unit_cost)) / (v_prev_qty + p_qty), 4);
    END IF;

    IF p_variant_id IS NOT NULL THEN
      UPDATE public.product_variants
      SET cost_price = v_new_cost
      WHERE id = p_variant_id AND business_id = p_business_id;
    ELSE
      UPDATE public.products
      SET cost_price = v_new_cost
      WHERE id = p_product_id AND business_id = p_business_id;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'method', 'AVERAGE',
      'new_cost_price', v_new_cost,
      'effective_unit_cost', v_new_cost,
      'layer_id', NULL,
      'shortage_settled_qty', 0,
      'shortage_variance', 0
    );
  END IF;

  -- BRANCH B: FIFO / LIFO
  v_remaining_to_layer := p_qty;

  -- 1. Settle any open operational shortages (oldest first)
  FOR v_shortage_row IN
    SELECT id, qty_consumed, shortage_settled_qty, unit_cost
    FROM public.inventory_cost_consumptions
    WHERE business_id = p_business_id
      AND product_id = p_product_id
      AND COALESCE(variant_id, v_zero_uuid) = COALESCE(p_variant_id, v_zero_uuid)
      AND is_shortage = true
      AND shortage_settled_qty < qty_consumed
    ORDER BY consumed_at ASC, id ASC
    FOR UPDATE
  LOOP
    EXIT WHEN v_remaining_to_layer <= 0;

    v_settle_qty := LEAST(v_remaining_to_layer, v_shortage_row.qty_consumed - v_shortage_row.shortage_settled_qty);

    UPDATE public.inventory_cost_consumptions
    SET shortage_settled_qty = shortage_settled_qty + v_settle_qty
    WHERE id = v_shortage_row.id;

    v_total_shortage_settled := v_total_shortage_settled + v_settle_qty;
    v_shortage_variance := v_shortage_variance + (v_settle_qty * (p_unit_cost - v_shortage_row.unit_cost));
    v_remaining_to_layer := v_remaining_to_layer - v_settle_qty;
  END LOOP;

  -- 2. Insert remaining quantity as a new active cost layer
  IF v_remaining_to_layer > 0 THEN
    INSERT INTO public.inventory_cost_layers (
      business_id, product_id, variant_id, source_type, source_id, stock_move_id,
      reference, received_at, qty_initial, qty_remaining, unit_cost, status,
      lot_number, expiry_date
    ) VALUES (
      p_business_id, p_product_id, p_variant_id, p_source_type, p_source_id, p_stock_move_id,
      p_reference, COALESCE(p_received_at, now()), v_remaining_to_layer, v_remaining_to_layer, p_unit_cost, 'active',
      p_lot_number, p_expiry_date
    )
    RETURNING id INTO v_layer_id;
  END IF;

  -- 3. Sync cached cost_price to weighted average of active remaining layers
  v_new_cost := public.fn_costing_sync_cached_cost(p_business_id, p_product_id, p_variant_id, p_unit_cost);

  RETURN jsonb_build_object(
    'success', true,
    'method', v_method,
    'layer_id', v_layer_id,
    'new_cost_price', v_new_cost,
    'effective_unit_cost', v_new_cost,
    'shortage_settled_qty', v_total_shortage_settled,
    'shortage_variance', ROUND(v_shortage_variance, 2)
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4.2 fn_costing_record_out: Single Entry Point for ALL Outgoing Main-Bucket Stock
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_costing_record_out(
  p_business_id UUID,
  p_product_id UUID,
  p_variant_id UUID DEFAULT NULL,
  p_qty NUMERIC DEFAULT 0,
  p_source_type TEXT DEFAULT 'order',
  p_source_id UUID DEFAULT NULL,
  p_stock_move_id UUID DEFAULT NULL,
  p_reference TEXT DEFAULT NULL,
  p_consumed_at TIMESTAMPTZ DEFAULT now(),
  p_preferred_source_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_zero_uuid UUID := '00000000-0000-0000-0000-000000000000'::uuid;
  v_method TEXT;
  v_current_cost NUMERIC(15,4) := 0;
  v_remaining_to_consume NUMERIC(15,4);
  v_take_qty NUMERIC(15,4);
  v_line_cost NUMERIC(18,4);
  v_total_cogs NUMERIC(18,4) := 0;
  v_shortage_qty NUMERIC(15,4) := 0;
  v_effective_unit_cost NUMERIC(15,4) := 0;
  v_consumptions JSONB := '[]'::jsonb;
  v_layer RECORD;
  v_existing_total NUMERIC(18,4);
  v_existing_qty NUMERIC(15,4);
  v_restored_qty NUMERIC(15,4) := 0;
BEGIN
  -- Multi-tenant security guard
  IF current_user NOT IN ('service_role', 'postgres') THEN
    IF v_caller_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.businesses WHERE id = p_business_id AND owner_id = v_caller_id
      UNION
      SELECT 1 FROM public.business_staff WHERE business_id = p_business_id AND profile_id = v_caller_id
    ) THEN
      RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki akses ke unit bisnis ini.';
    END IF;
  END IF;

  IF p_qty IS NULL OR p_qty <= 0 THEN
    RETURN jsonb_build_object(
      'success', true,
      'skipped', true,
      'total_cogs', 0,
      'effective_unit_cost', 0,
      'shortage_qty', 0,
      'consumptions', '[]'::jsonb
    );
  END IF;

  -- Lock parent product row
  SELECT COALESCE(valuation_method, 'AVERAGE'), COALESCE(cost_price, 0)
  INTO v_method, v_current_cost
  FROM public.products
  WHERE id = p_product_id AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Produk tidak ditemukan pada unit bisnis ini.';
  END IF;

  IF p_variant_id IS NOT NULL THEN
    SELECT COALESCE(NULLIF(cost_price, 0), v_current_cost, 0)
    INTO v_current_cost
    FROM public.product_variants
    WHERE id = p_variant_id AND product_id = p_product_id AND business_id = p_business_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Varian produk tidak ditemukan pada produk ini.';
    END IF;
  END IF;

  -- BRANCH A: AVERAGE (0 overhead, identical to legacy WAC behavior)
  IF v_method = 'AVERAGE' THEN
    v_total_cogs := p_qty * v_current_cost;
    RETURN jsonb_build_object(
      'success', true,
      'method', 'AVERAGE',
      'total_cogs', ROUND(v_total_cogs, 4),
      'effective_unit_cost', v_current_cost,
      'shortage_qty', 0,
      'consumptions', '[]'::jsonb
    );
  END IF;

  -- Idempotency check for FIFO/LIFO: avoid double-consuming on retried orders/moves
  IF p_stock_move_id IS NOT NULL THEN
    SELECT COALESCE(SUM(total_cost), 0), COALESCE(SUM(qty_consumed), 0)
    INTO v_existing_total, v_existing_qty
    FROM public.inventory_cost_consumptions
    WHERE business_id = p_business_id AND stock_move_id = p_stock_move_id;

    IF v_existing_qty > 0 THEN
      RETURN jsonb_build_object(
        'success', true,
        'idempotent_hit', true,
        'method', v_method,
        'total_cogs', ROUND(v_existing_total, 4),
        'effective_unit_cost', ROUND(v_existing_total / v_existing_qty, 4),
        'shortage_qty', 0,
        'consumptions', '[]'::jsonb
      );
    END IF;
  ELSIF p_source_type = 'order' AND p_source_id IS NOT NULL THEN
    SELECT COALESCE(SUM(total_cost), 0), COALESCE(SUM(qty_consumed), 0)
    INTO v_existing_total, v_existing_qty
    FROM public.inventory_cost_consumptions
    WHERE business_id = p_business_id
      AND source_type = p_source_type
      AND source_id = p_source_id
      AND product_id = p_product_id
      AND COALESCE(variant_id, v_zero_uuid) = COALESCE(p_variant_id, v_zero_uuid);

    SELECT COALESCE(SUM(qty_initial), 0)
    INTO v_restored_qty
    FROM public.inventory_cost_layers
    WHERE business_id = p_business_id
      AND source_type = 'sales_return'
      AND source_id = p_source_id
      AND product_id = p_product_id
      AND COALESCE(variant_id, v_zero_uuid) = COALESCE(p_variant_id, v_zero_uuid);

    -- Only treat as idempotent hit if this order still has net un-restored consumption
    -- (so cancelled -> re-activated orders properly consume layers again)
    IF (v_existing_qty - v_restored_qty) > 0 THEN
      RETURN jsonb_build_object(
        'success', true,
        'idempotent_hit', true,
        'method', v_method,
        'total_cogs', ROUND(v_existing_total, 4),
        'effective_unit_cost', ROUND(v_existing_total / v_existing_qty, 4),
        'shortage_qty', 0,
        'consumptions', '[]'::jsonb
      );
    END IF;
  END IF;

  -- BRANCH B: FIFO / LIFO layer consumption
  v_remaining_to_consume := p_qty;

  -- 1. Optional preferred source layer (e.g., Purchase Return targeting origin PO layer first)
  IF p_preferred_source_id IS NOT NULL THEN
    FOR v_layer IN
      SELECT id, qty_remaining, unit_cost, reference
      FROM public.inventory_cost_layers
      WHERE business_id = p_business_id
        AND product_id = p_product_id
        AND COALESCE(variant_id, v_zero_uuid) = COALESCE(p_variant_id, v_zero_uuid)
        AND source_id = p_preferred_source_id
        AND status = 'active'
        AND qty_remaining > 0
      ORDER BY received_at ASC, id ASC
      FOR UPDATE
    LOOP
      EXIT WHEN v_remaining_to_consume <= 0;

      v_take_qty := LEAST(v_remaining_to_consume, v_layer.qty_remaining);
      v_line_cost := v_take_qty * v_layer.unit_cost;

      UPDATE public.inventory_cost_layers
      SET qty_remaining = qty_remaining - v_take_qty,
          status = CASE WHEN qty_remaining - v_take_qty <= 0 THEN 'depleted' ELSE 'active' END
      WHERE id = v_layer.id;

      INSERT INTO public.inventory_cost_consumptions (
        business_id, product_id, variant_id, layer_id, stock_move_id,
        source_type, source_id, reference, qty_consumed, unit_cost, total_cost,
        is_shortage, consumed_at
      ) VALUES (
        p_business_id, p_product_id, p_variant_id, v_layer.id, p_stock_move_id,
        p_source_type, p_source_id, p_reference, v_take_qty, v_layer.unit_cost, v_line_cost,
        false, COALESCE(p_consumed_at, now())
      );

      v_total_cogs := v_total_cogs + v_line_cost;
      v_remaining_to_consume := v_remaining_to_consume - v_take_qty;
      v_consumptions := v_consumptions || jsonb_build_object(
        'layer_id', v_layer.id,
        'reference', v_layer.reference,
        'qty', v_take_qty,
        'unit_cost', v_layer.unit_cost,
        'total_cost', ROUND(v_line_cost, 4),
        'is_shortage', false
      );
    END LOOP;
  END IF;

  -- 2. Consume remaining quantity in FIFO (ASC) or LIFO (DESC) order
  IF v_remaining_to_consume > 0 THEN
    FOR v_layer IN
      SELECT id, qty_remaining, unit_cost, reference
      FROM public.inventory_cost_layers
      WHERE business_id = p_business_id
        AND product_id = p_product_id
        AND COALESCE(variant_id, v_zero_uuid) = COALESCE(p_variant_id, v_zero_uuid)
        AND status = 'active'
        AND qty_remaining > 0
      ORDER BY
        CASE WHEN v_method = 'FIFO' THEN received_at END ASC,
        CASE WHEN v_method = 'LIFO' THEN received_at END DESC,
        CASE WHEN v_method = 'FIFO' THEN id END ASC,
        CASE WHEN v_method = 'LIFO' THEN id END DESC
      FOR UPDATE
    LOOP
      EXIT WHEN v_remaining_to_consume <= 0;

      v_take_qty := LEAST(v_remaining_to_consume, v_layer.qty_remaining);
      v_line_cost := v_take_qty * v_layer.unit_cost;

      UPDATE public.inventory_cost_layers
      SET qty_remaining = qty_remaining - v_take_qty,
          status = CASE WHEN qty_remaining - v_take_qty <= 0 THEN 'depleted' ELSE 'active' END
      WHERE id = v_layer.id;

      INSERT INTO public.inventory_cost_consumptions (
        business_id, product_id, variant_id, layer_id, stock_move_id,
        source_type, source_id, reference, qty_consumed, unit_cost, total_cost,
        is_shortage, consumed_at
      ) VALUES (
        p_business_id, p_product_id, p_variant_id, v_layer.id, p_stock_move_id,
        p_source_type, p_source_id, p_reference, v_take_qty, v_layer.unit_cost, v_line_cost,
        false, COALESCE(p_consumed_at, now())
      );

      v_total_cogs := v_total_cogs + v_line_cost;
      v_remaining_to_consume := v_remaining_to_consume - v_take_qty;
      v_consumptions := v_consumptions || jsonb_build_object(
        'layer_id', v_layer.id,
        'reference', v_layer.reference,
        'qty', v_take_qty,
        'unit_cost', v_layer.unit_cost,
        'total_cost', ROUND(v_line_cost, 4),
        'is_shortage', false
      );
    END LOOP;
  END IF;

  -- 3. If stock ran out (operational negative stock allowed), record shortage using last known cost_price
  IF v_remaining_to_consume > 0 THEN
    v_shortage_qty := v_remaining_to_consume;
    v_line_cost := v_shortage_qty * v_current_cost;

    INSERT INTO public.inventory_cost_consumptions (
      business_id, product_id, variant_id, layer_id, stock_move_id,
      source_type, source_id, reference, qty_consumed, unit_cost, total_cost,
      is_shortage, shortage_settled_qty, consumed_at
    ) VALUES (
      p_business_id, p_product_id, p_variant_id, NULL, p_stock_move_id,
      p_source_type, p_source_id, p_reference, v_shortage_qty, v_current_cost, v_line_cost,
      true, 0, COALESCE(p_consumed_at, now())
    );

    v_total_cogs := v_total_cogs + v_line_cost;
    v_consumptions := v_consumptions || jsonb_build_object(
      'layer_id', NULL,
      'reference', 'SHORTAGE_ESTIMATE',
      'qty', v_shortage_qty,
      'unit_cost', v_current_cost,
      'total_cost', ROUND(v_line_cost, 4),
      'is_shortage', true
    );
  END IF;

  v_effective_unit_cost := ROUND(v_total_cogs / p_qty, 4);

  -- 4. Sync cached cost_price to weighted average of remaining active layers
  PERFORM public.fn_costing_sync_cached_cost(p_business_id, p_product_id, p_variant_id, v_current_cost);

  RETURN jsonb_build_object(
    'success', true,
    'method', v_method,
    'total_cogs', ROUND(v_total_cogs, 4),
    'effective_unit_cost', v_effective_unit_cost,
    'shortage_qty', v_shortage_qty,
    'consumptions', v_consumptions
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4.3 fn_costing_record_out_batch: 1-Roundtrip Semi-Modular ACID Batch (Anti N+1 & Anti-Deadlock)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_costing_record_out_batch(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_business_id UUID := (payload->>'business_id')::UUID;
  v_source_type TEXT := COALESCE(NULLIF(payload->>'source_type', ''), 'order');
  v_source_id UUID := NULLIF(payload->>'source_id', '')::UUID;
  v_reference TEXT := NULLIF(payload->>'reference', '');
  v_consumed_at TIMESTAMPTZ := COALESCE(NULLIF(payload->>'consumed_at', '')::TIMESTAMPTZ, now());
  v_caller_id UUID := auth.uid();
  v_item RECORD;
  v_res JSONB;
  v_results JSONB := '[]'::jsonb;
  v_zero_uuid UUID := '00000000-0000-0000-0000-000000000000'::uuid;
BEGIN
  IF v_business_id IS NULL THEN
    RAISE EXCEPTION 'business_id wajib diisi.';
  END IF;

  IF current_user NOT IN ('service_role', 'postgres') THEN
    IF v_caller_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = v_caller_id
      UNION
      SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = v_caller_id
    ) THEN
      RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki akses ke unit bisnis ini.';
    END IF;
  END IF;

  -- Canonical lock ordering by (product_id, variant_id) to guarantee zero deadlocks across concurrent POS checkouts
  FOR v_item IN
    SELECT
      (elem->>'product_id')::UUID AS product_id,
      NULLIF(elem->>'variant_id', '')::UUID AS variant_id,
      COALESCE((elem->>'qty')::NUMERIC, 0) AS qty,
      NULLIF(elem->>'stock_move_id', '')::UUID AS stock_move_id,
      NULLIF(elem->>'preferred_source_id', '')::UUID AS preferred_source_id,
      COALESCE(elem->>'key', (elem->>'product_id')) AS item_key
    FROM jsonb_array_elements(COALESCE(payload->'items', '[]'::jsonb)) AS elem
    WHERE NULLIF(elem->>'product_id', '') IS NOT NULL
      AND COALESCE((elem->>'qty')::NUMERIC, 0) > 0
    ORDER BY
      (elem->>'product_id')::UUID ASC,
      COALESCE(NULLIF(elem->>'variant_id', '')::UUID, v_zero_uuid) ASC
  LOOP
    v_res := public.fn_costing_record_out(
      p_business_id => v_business_id,
      p_product_id => v_item.product_id,
      p_variant_id => v_item.variant_id,
      p_qty => v_item.qty,
      p_source_type => v_source_type,
      p_source_id => v_source_id,
      p_stock_move_id => v_item.stock_move_id,
      p_reference => v_reference,
      p_consumed_at => v_consumed_at,
      p_preferred_source_id => v_item.preferred_source_id
    );

    v_results := v_results || jsonb_build_object(
      'key', v_item.item_key,
      'product_id', v_item.product_id,
      'variant_id', v_item.variant_id,
      'qty', v_item.qty,
      'result', v_res
    );
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'items', v_results
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4.3b fn_costing_record_in_batch: 1-Roundtrip Semi-Modular ACID Batch IN (Anti N+1 for Import / Opname)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_costing_record_in_batch(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_business_id UUID := (payload->>'business_id')::UUID;
  v_source_type TEXT := COALESCE(NULLIF(payload->>'source_type', ''), 'import');
  v_source_id UUID := NULLIF(payload->>'source_id', '')::UUID;
  v_default_ref TEXT := NULLIF(payload->>'reference', '');
  v_default_received_at TIMESTAMPTZ := COALESCE(NULLIF(payload->>'received_at', '')::TIMESTAMPTZ, now());
  v_default_qty_applied BOOLEAN := COALESCE((payload->>'qty_already_applied')::BOOLEAN, true);
  v_caller_id UUID := auth.uid();
  v_item RECORD;
  v_res JSONB;
  v_results JSONB := '[]'::jsonb;
  v_zero_uuid UUID := '00000000-0000-0000-0000-000000000000'::uuid;
BEGIN
  IF v_business_id IS NULL THEN
    RAISE EXCEPTION 'business_id wajib diisi.';
  END IF;

  IF current_user NOT IN ('service_role', 'postgres') THEN
    IF v_caller_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = v_caller_id
      UNION
      SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = v_caller_id
    ) THEN
      RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki akses ke unit bisnis ini.';
    END IF;
  END IF;

  FOR v_item IN
    SELECT
      (elem->>'product_id')::UUID AS product_id,
      NULLIF(elem->>'variant_id', '')::UUID AS variant_id,
      COALESCE((elem->>'qty')::NUMERIC, 0) AS qty,
      GREATEST(0, COALESCE((elem->>'unit_cost')::NUMERIC, 0)) AS unit_cost,
      NULLIF(elem->>'stock_move_id', '')::UUID AS stock_move_id,
      COALESCE(NULLIF(elem->>'reference', ''), v_default_ref) AS item_ref,
      COALESCE(NULLIF(elem->>'received_at', '')::TIMESTAMPTZ, v_default_received_at) AS item_received_at,
      COALESCE((elem->>'qty_already_applied')::BOOLEAN, v_default_qty_applied) AS item_qty_applied,
      NULLIF(elem->>'lot_number', '') AS lot_number,
      NULLIF(elem->>'expiry_date', '')::DATE AS expiry_date,
      COALESCE(elem->>'key', (elem->>'product_id')) AS item_key
    FROM jsonb_array_elements(COALESCE(payload->'items', '[]'::jsonb)) AS elem
    WHERE NULLIF(elem->>'product_id', '') IS NOT NULL
      AND COALESCE((elem->>'qty')::NUMERIC, 0) > 0
    ORDER BY
      (elem->>'product_id')::UUID ASC,
      COALESCE(NULLIF(elem->>'variant_id', '')::UUID, v_zero_uuid) ASC
  LOOP
    v_res := public.fn_costing_record_in(
      p_business_id => v_business_id,
      p_product_id => v_item.product_id,
      p_variant_id => v_item.variant_id,
      p_qty => v_item.qty,
      p_unit_cost => v_item.unit_cost,
      p_source_type => v_source_type,
      p_source_id => v_source_id,
      p_stock_move_id => v_item.stock_move_id,
      p_reference => v_item.item_ref,
      p_received_at => v_item.item_received_at,
      p_qty_already_applied => v_item.item_qty_applied,
      p_lot_number => v_item.lot_number,
      p_expiry_date => v_item.expiry_date
    );

    v_results := v_results || jsonb_build_object(
      'key', v_item.item_key,
      'product_id', v_item.product_id,
      'variant_id', v_item.variant_id,
      'qty', v_item.qty,
      'result', v_res
    );
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'items', v_results
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4.4 fn_costing_get_product_valuation: Read Model for Product Detail & Valuation Tab
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_costing_get_product_valuation(
  p_business_id UUID,
  p_product_id UUID,
  p_variant_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_zero_uuid UUID := '00000000-0000-0000-0000-000000000000'::uuid;
  v_product RECORD;
  v_variant RECORD;
  v_is_locked BOOLEAN := false;
  v_layers JSONB := '[]'::jsonb;
  v_total_qty NUMERIC(15,4) := 0;
  v_total_val NUMERIC(18,4) := 0;
  v_next_cogs NUMERIC(15,4) := 0;
  v_open_shortage NUMERIC(15,4) := 0;
  v_last_cost NUMERIC(15,4) := 0;
  v_effective_cost NUMERIC(15,4) := 0;
  v_variant_stock NUMERIC(15,4) := 0;
  v_has_variant BOOLEAN := false;
BEGIN
  IF current_user NOT IN ('service_role', 'postgres') THEN
    IF v_caller_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.businesses WHERE id = p_business_id AND owner_id = v_caller_id
      UNION
      SELECT 1 FROM public.business_staff WHERE business_id = p_business_id AND profile_id = v_caller_id
    ) THEN
      RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki akses ke unit bisnis ini.';
    END IF;
  END IF;

  SELECT id, name, sku, type, stock_type, hpp_type,
         COALESCE(valuation_method, 'AVERAGE') AS valuation_method,
         COALESCE(cost_price, 0) AS cost_price,
         COALESCE(last_purchase_cost, 0) AS last_purchase_cost,
         COALESCE(stock_quantity, 0) AS stock_quantity
  INTO v_product
  FROM public.products
  WHERE id = p_product_id AND business_id = p_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Produk tidak ditemukan.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.stock_moves
    WHERE business_id = p_business_id
      AND product_id = p_product_id
      AND status <> 'cancelled'
    LIMIT 1
  ) INTO v_is_locked;

  v_last_cost := v_product.last_purchase_cost;
  v_effective_cost := v_product.cost_price;

  IF p_variant_id IS NOT NULL THEN
    SELECT COALESCE(cost_price, v_product.cost_price) AS cost_price,
           COALESCE(NULLIF(last_purchase_cost, 0), v_product.last_purchase_cost) AS last_purchase_cost,
           COALESCE(stock_quantity, 0) AS stock_quantity
    INTO v_variant
    FROM public.product_variants
    WHERE id = p_variant_id AND product_id = p_product_id AND business_id = p_business_id;

    IF FOUND THEN
      v_has_variant := true;
      v_last_cost := v_variant.last_purchase_cost;
      v_effective_cost := v_variant.cost_price;
      v_variant_stock := v_variant.stock_quantity;
    END IF;
  END IF;

  IF v_product.valuation_method IN ('FIFO', 'LIFO') THEN
    SELECT
      COALESCE(SUM(qty_remaining), 0),
      COALESCE(SUM(qty_remaining * unit_cost), 0),
      COALESCE(
        jsonb_agg(
          jsonb_build_object(
            'id', id,
            'source_type', source_type,
            'source_id', source_id,
            'reference', reference,
            'received_at', received_at,
            'qty_initial', qty_initial,
            'qty_remaining', qty_remaining,
            'unit_cost', unit_cost,
            'total_value', ROUND(qty_remaining * unit_cost, 2),
            'lot_number', lot_number,
            'expiry_date', expiry_date
          )
          ORDER BY
            CASE WHEN v_product.valuation_method = 'FIFO' THEN received_at END ASC,
            CASE WHEN v_product.valuation_method = 'LIFO' THEN received_at END DESC,
            id ASC
        ),
        '[]'::jsonb
      )
    INTO v_total_qty, v_total_val, v_layers
    FROM public.inventory_cost_layers
    WHERE business_id = p_business_id
      AND product_id = p_product_id
      AND (p_variant_id IS NULL OR variant_id = p_variant_id)
      AND status = 'active'
      AND qty_remaining > 0;

    SELECT COALESCE(SUM(qty_consumed - shortage_settled_qty), 0)
    INTO v_open_shortage
    FROM public.inventory_cost_consumptions
    WHERE business_id = p_business_id
      AND product_id = p_product_id
      AND (p_variant_id IS NULL OR variant_id = p_variant_id)
      AND is_shortage = true
      AND shortage_settled_qty < qty_consumed;

    IF v_total_qty > 0 THEN
      v_effective_cost := ROUND(v_total_val / v_total_qty, 4);
      v_next_cogs := COALESCE((v_layers->0->>'unit_cost')::NUMERIC, v_effective_cost);
    ELSE
      v_next_cogs := v_effective_cost;
    END IF;
  ELSE
    v_total_qty := CASE WHEN v_has_variant THEN v_variant_stock ELSE v_product.stock_quantity END;
    v_total_val := v_total_qty * v_effective_cost;
    v_next_cogs := v_effective_cost;
  END IF;

  RETURN jsonb_build_object(
    'product_id', p_product_id,
    'variant_id', p_variant_id,
    'valuation_method', v_product.valuation_method,
    'is_locked', v_is_locked,
    'total_qty', v_total_qty,
    'total_valuation', ROUND(v_total_val, 2),
    'effective_unit_cost', v_effective_cost,
    'next_cogs_cost', v_next_cogs,
    'last_purchase_cost', CASE WHEN v_last_cost > 0 THEN v_last_cost ELSE v_effective_cost END,
    'open_shortage_qty', v_open_shortage,
    'active_layers', v_layers
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4.5 fn_costing_audit_reconcile: Built-In Integrity Health Check
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_costing_audit_reconcile(p_business_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_layer_anomalies JSONB := '[]'::jsonb;
BEGIN
  IF current_user NOT IN ('service_role', 'postgres') THEN
    IF v_caller_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.businesses WHERE id = p_business_id AND owner_id = v_caller_id
      UNION
      SELECT 1 FROM public.business_staff WHERE business_id = p_business_id AND profile_id = v_caller_id
    ) THEN
      RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki akses ke unit bisnis ini.';
    END IF;
  END IF;

  -- Check Invariant 1: qty_initial - SUM(consumed) = qty_remaining
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'layer_id', l.id,
        'product_id', l.product_id,
        'qty_initial', l.qty_initial,
        'qty_remaining', l.qty_remaining,
        'total_consumed', COALESCE(c.sum_consumed, 0),
        'diff', (l.qty_initial - COALESCE(c.sum_consumed, 0)) - l.qty_remaining
      )
    ),
    '[]'::jsonb
  )
  INTO v_layer_anomalies
  FROM public.inventory_cost_layers l
  LEFT JOIN (
    SELECT layer_id, SUM(qty_consumed) AS sum_consumed
    FROM public.inventory_cost_consumptions
    WHERE business_id = p_business_id AND layer_id IS NOT NULL
    GROUP BY layer_id
  ) c ON c.layer_id = l.id
  WHERE l.business_id = p_business_id
    AND l.status <> 'voided'
    AND ABS((l.qty_initial - COALESCE(c.sum_consumed, 0)) - l.qty_remaining) > 0.0001;

  RETURN jsonb_build_object(
    'success', true,
    'anomaly_count', jsonb_array_length(v_layer_anomalies),
    'layer_anomalies', v_layer_anomalies
  );
END;
$$;

-- ============================================================================
-- 5. UPDATE bulk_delete_products RPC (ANTI-FK VIOLATION SAFEGUARD)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.bulk_delete_products(
  p_business_id uuid,
  p_product_ids uuid[] DEFAULT NULL,
  p_purge_all boolean DEFAULT false,
  p_force_stock_cleanup boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_caller_id uuid;
  v_is_authorized boolean;
  v_target_ids uuid[];
  v_blocked_ids uuid[];
  v_blocked_count integer := 0;
  v_deleted_count integer := 0;
  v_blocked_products jsonb := '[]'::jsonb;
BEGIN
  v_caller_id := auth.uid();

  IF current_user != 'service_role' AND current_user != 'postgres' THEN
    IF v_caller_id IS NULL THEN
      RAISE EXCEPTION 'Akses ditolak: Autentikasi diperlukan.';
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.businesses WHERE id = p_business_id AND owner_id = v_caller_id
      UNION
      SELECT 1 FROM public.business_staff
      WHERE business_id = p_business_id
        AND profile_id = v_caller_id
        AND (
          role = 'admin' OR
          'full_access' = ANY(permissions) OR
          (NOT p_purge_all AND 'manage_products' = ANY(permissions))
        )
    ) INTO v_is_authorized;

    IF NOT v_is_authorized THEN
      IF p_purge_all THEN
        RAISE EXCEPTION 'Akses ditolak: Hanya pemilik bisnis atau admin yang berhak mereset seluruh produk katalog.';
      ELSE
        RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki izin kelola produk (manage_products).';
      END IF;
    END IF;
  END IF;

  IF p_purge_all THEN
    SELECT array_agg(id) INTO v_target_ids
    FROM public.products
    WHERE business_id = p_business_id;
  ELSE
    IF p_product_ids IS NULL OR array_length(p_product_ids, 1) IS NULL OR array_length(p_product_ids, 1) = 0 THEN
      RETURN jsonb_build_object(
        'success', true,
        'deleted_count', 0,
        'blocked_count', 0,
        'message', 'Tidak ada produk yang dipilih.'
      );
    END IF;

    SELECT array_agg(id) INTO v_target_ids
    FROM public.products
    WHERE business_id = p_business_id AND id = ANY(p_product_ids);
  END IF;

  IF v_target_ids IS NULL OR array_length(v_target_ids, 1) IS NULL OR array_length(v_target_ids, 1) = 0 THEN
    RETURN jsonb_build_object(
      'success', true,
      'deleted_count', 0,
      'blocked_count', 0,
      'message', 'Tidak ada produk yang ditemukan untuk dihapus.'
    );
  END IF;

  IF NOT p_force_stock_cleanup THEN
    SELECT
      array_agg(DISTINCT sm.product_id),
      count(DISTINCT sm.product_id),
      jsonb_agg(DISTINCT jsonb_build_object('id', p.id, 'name', p.name, 'sku', p.sku))
    INTO v_blocked_ids, v_blocked_count, v_blocked_products
    FROM public.stock_moves sm
    JOIN public.products p ON p.id = sm.product_id
    WHERE sm.business_id = p_business_id AND sm.product_id = ANY(v_target_ids);

    IF v_blocked_ids IS NOT NULL AND array_length(v_blocked_ids, 1) > 0 THEN
      SELECT array_agg(t) INTO v_target_ids
      FROM unnest(v_target_ids) AS t
      WHERE NOT (t = ANY(v_blocked_ids));
    END IF;
  END IF;

  IF v_target_ids IS NULL OR array_length(v_target_ids, 1) IS NULL OR array_length(v_target_ids, 1) = 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'deleted_count', 0,
      'blocked_count', v_blocked_count,
      'blocked_products', COALESCE(v_blocked_products, '[]'::jsonb),
      'message', format('%s produk tidak dapat dihapus karena memiliki riwayat mutasi stok. Aktifkan opsi "Paksa hapus riwayat stok" jika Anda ingin menghapusnya secara permanen.', v_blocked_count)
    );
  END IF;

  -- Clean up costing ledger tables FIRST (strictly bounded by business_id) to prevent FK violations
  IF p_force_stock_cleanup THEN
    DELETE FROM public.inventory_cost_consumptions
    WHERE business_id = p_business_id AND product_id = ANY(v_target_ids);

    DELETE FROM public.inventory_cost_layers
    WHERE business_id = p_business_id AND product_id = ANY(v_target_ids);

    DELETE FROM public.inventory_stock_summary
    WHERE business_id = p_business_id AND product_id = ANY(v_target_ids);

    DELETE FROM public.stock_moves
    WHERE business_id = p_business_id AND product_id = ANY(v_target_ids);
  ELSE
    -- Unblocked products (no stock_moves) may still have orphaned costing rows if created without moves
    DELETE FROM public.inventory_cost_consumptions
    WHERE business_id = p_business_id AND product_id = ANY(v_target_ids);

    DELETE FROM public.inventory_cost_layers
    WHERE business_id = p_business_id AND product_id = ANY(v_target_ids);
  END IF;

  DELETE FROM public.inventory_stock_summary
  WHERE business_id = p_business_id AND product_id = ANY(v_target_ids);

  DELETE FROM public.products
  WHERE business_id = p_business_id AND id = ANY(v_target_ids);

  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

  RETURN jsonb_build_object(
    'success', true,
    'deleted_count', v_deleted_count,
    'blocked_count', v_blocked_count,
    'blocked_products', COALESCE(v_blocked_products, '[]'::jsonb),
    'message', CASE
      WHEN v_blocked_count > 0 THEN
        format('%s produk berhasil dihapus. %s produk dilewati karena memiliki riwayat mutasi stok.', v_deleted_count, v_blocked_count)
      ELSE
        format('%s produk berhasil dihapus.', v_deleted_count)
    END
  );
END;
$function$;

-- Permissions hardening
REVOKE EXECUTE ON FUNCTION public.fn_costing_sync_cached_cost(UUID, UUID, UUID, NUMERIC) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.fn_costing_sync_cached_cost(UUID, UUID, UUID, NUMERIC) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.fn_costing_record_in(UUID, UUID, UUID, NUMERIC, NUMERIC, TEXT, UUID, UUID, TEXT, TIMESTAMPTZ, BOOLEAN, VARCHAR, DATE) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.fn_costing_record_in(UUID, UUID, UUID, NUMERIC, NUMERIC, TEXT, UUID, UUID, TEXT, TIMESTAMPTZ, BOOLEAN, VARCHAR, DATE) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.fn_costing_record_out(UUID, UUID, UUID, NUMERIC, TEXT, UUID, UUID, TEXT, TIMESTAMPTZ, UUID) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.fn_costing_record_out(UUID, UUID, UUID, NUMERIC, TEXT, UUID, UUID, TEXT, TIMESTAMPTZ, UUID) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.fn_costing_record_out_batch(JSONB) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.fn_costing_record_out_batch(JSONB) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.fn_costing_record_in_batch(JSONB) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.fn_costing_record_in_batch(JSONB) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.fn_costing_get_product_valuation(UUID, UUID, UUID) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.fn_costing_get_product_valuation(UUID, UUID, UUID) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.fn_costing_audit_reconcile(UUID) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.fn_costing_audit_reconcile(UUID) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.bulk_delete_products(uuid, uuid[], boolean, boolean) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.bulk_delete_products(uuid, uuid[], boolean, boolean) TO authenticated, service_role;
