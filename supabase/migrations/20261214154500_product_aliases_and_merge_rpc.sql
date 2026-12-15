-- Migration: 20261214154500_product_aliases_and_merge_rpc.sql
-- Description:
--   B2B Product Alias & Merge Architecture (Gelombang 1):
--   1. Add archived_at to public.products so merged/retired products are excluded from POS, Invoice, Opname, and Reports while preserving historical audit trails.
--   2. Create public.product_aliases (supports optional supplier_id and optional variant_id) with Owner + Staff union RLS.
--   3. Create ACID RPC merge_product_to_alias_v1(payload jsonb) with deterministic locking, append-only stock_moves transfer, proportional WAC recalculation, open PO item redirection, and soft-archive.

-- 1. Soft-archive column on public.products
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_products_biz_active
  ON public.products (business_id)
  WHERE archived_at IS NULL;

-- 2. Table public.product_aliases
CREATE TABLE IF NOT EXISTS public.product_aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  variant_id UUID REFERENCES public.product_variants(id) ON DELETE CASCADE,
  supplier_id UUID REFERENCES public.suppliers(id) ON DELETE SET NULL,
  alias_name TEXT NOT NULL,
  alias_sku TEXT,
  last_unit_price NUMERIC,
  conversion_factor NUMERIC NOT NULL DEFAULT 1 CHECK (conversion_factor > 0),
  vendor_uom TEXT,
  notes TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_product_aliases_biz_product
  ON public.product_aliases (business_id, product_id);

CREATE INDEX IF NOT EXISTS idx_product_aliases_biz_supplier
  ON public.product_aliases (business_id, supplier_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_product_aliases_unique
  ON public.product_aliases (
    business_id,
    COALESCE(supplier_id, '00000000-0000-0000-0000-000000000000'::uuid),
    product_id,
    COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    LOWER(BTRIM(alias_name))
  );

ALTER TABLE public.product_aliases ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can manage product_aliases for their business" ON public.product_aliases;
CREATE POLICY "Users can manage product_aliases for their business" ON public.product_aliases
  FOR ALL
  TO authenticated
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

-- 3. ACID RPC: merge_product_to_alias_v1
CREATE OR REPLACE FUNCTION public.merge_product_to_alias_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_source_id UUID;
  v_target_id UUID;
  v_target_variant_id UUID;
  v_supplier_id UUID;
  v_user_id UUID;
  v_alias_name TEXT;
  v_alias_sku TEXT;
  v_conversion NUMERIC;
  v_vendor_uom TEXT;

  v_first_lock UUID;
  v_second_lock UUID;

  v_src RECORD;
  v_tgt RECORD;
  v_tgt_var RECORD;

  v_quarantine_qty NUMERIC := 0;
  v_src_qty NUMERIC := 0;
  v_src_cost NUMERIC := 0;
  v_tgt_qty NUMERIC := 0;
  v_tgt_cost NUMERIC := 0;
  v_added_qty NUMERIC := 0;
  v_new_qty NUMERIC := 0;
  v_new_cost NUMERIC := 0;
  v_transfer_ref TEXT;
  v_now TIMESTAMPTZ := now();
  v_alias_id UUID;
  v_open_po_updated INT := 0;
BEGIN
  v_business_id := NULLIF(payload->>'business_id', '')::UUID;
  v_source_id := NULLIF(payload->>'source_product_id', '')::UUID;
  v_target_id := NULLIF(payload->>'target_product_id', '')::UUID;
  v_target_variant_id := NULLIF(payload->>'target_variant_id', '')::UUID;
  v_supplier_id := NULLIF(payload->>'supplier_id', '')::UUID;
  v_user_id := NULLIF(payload->>'user_id', '')::UUID;
  v_alias_name := NULLIF(BTRIM(payload->>'alias_name'), '');
  v_alias_sku := NULLIF(BTRIM(payload->>'alias_sku'), '');
  v_vendor_uom := NULLIF(BTRIM(payload->>'vendor_uom'), '');
  v_conversion := COALESCE(NULLIF(payload->>'conversion_factor', '')::NUMERIC, 1);

  IF v_business_id IS NULL OR v_source_id IS NULL OR v_target_id IS NULL THEN
    RAISE EXCEPTION 'Parameter business_id, source_product_id, dan target_product_id wajib diisi.';
  END IF;

  IF v_source_id = v_target_id THEN
    RAISE EXCEPTION 'Produk asal dan produk utama tidak boleh sama.';
  END IF;

  IF v_conversion <= 0 THEN
    RAISE EXCEPTION 'Faktor konversi harus lebih dari 0.';
  END IF;

  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  -- Deterministic lock order to prevent deadlocks
  IF v_source_id < v_target_id THEN
    v_first_lock := v_source_id;
    v_second_lock := v_target_id;
  ELSE
    v_first_lock := v_target_id;
    v_second_lock := v_source_id;
  END IF;

  PERFORM id FROM public.products WHERE id = v_first_lock AND business_id = v_business_id FOR UPDATE;
  PERFORM id FROM public.products WHERE id = v_second_lock AND business_id = v_business_id FOR UPDATE;

  SELECT id, name, sku, cost_price, stock_quantity, archived_at
  INTO v_src
  FROM public.products
  WHERE id = v_source_id AND business_id = v_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Produk asal tidak ditemukan.';
  END IF;

  IF v_src.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Produk "%" sudah diarsipkan sebelumnya.', v_src.name;
  END IF;

  SELECT id, name, sku, cost_price, stock_quantity, archived_at
  INTO v_tgt
  FROM public.products
  WHERE id = v_target_id AND business_id = v_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Produk utama tujuan tidak ditemukan.';
  END IF;

  IF v_tgt.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Produk utama "%" sudah diarsipkan dan tidak dapat dipilih sebagai tujuan.', v_tgt.name;
  END IF;

  IF v_target_variant_id IS NOT NULL THEN
    SELECT id, name, cost_price, stock_quantity
    INTO v_tgt_var
    FROM public.product_variants
    WHERE id = v_target_variant_id AND product_id = v_target_id AND business_id = v_business_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Varian tujuan tidak ditemukan pada produk utama.';
    END IF;
  END IF;

  -- Guardrail 1: Source product must not have variants
  IF EXISTS (
    SELECT 1 FROM public.product_variants
    WHERE product_id = v_source_id AND business_id = v_business_id
  ) THEN
    RAISE EXCEPTION 'Produk "%" memiliki varian. Merge otomatis saat ini hanya mendukung produk tunggal.', v_src.name;
  END IF;

  -- Guardrail 2: No active quarantine stock
  SELECT COALESCE(SUM(qty), 0)
  INTO v_quarantine_qty
  FROM public.stock_moves
  WHERE business_id = v_business_id
    AND product_id = v_source_id
    AND bucket = 'quarantine'
    AND status = 'done';

  IF v_quarantine_qty <> 0 THEN
    RAISE EXCEPTION 'Produk "%" masih memiliki stok karantina/retur (%). Selesaikan karantina sebelum merge.', v_src.name, v_quarantine_qty;
  END IF;

  -- Guardrail 3: Source stock must not be negative
  v_src_qty := COALESCE(v_src.stock_quantity, 0);
  v_src_cost := COALESCE(v_src.cost_price, 0);

  IF v_src_qty < 0 THEN
    RAISE EXCEPTION 'Stok produk "%" bernilai minus (%). Lakukan penyesuaian stok terlebih dahulu.', v_src.name, v_src_qty;
  END IF;

  v_alias_name := COALESCE(v_alias_name, v_src.name);
  v_alias_sku := COALESCE(v_alias_sku, NULLIF(BTRIM(v_src.sku), ''));

  -- Transfer remaining stock & recalculate proportional WAC
  IF v_src_qty > 0 THEN
    v_added_qty := v_src_qty * v_conversion;
    v_transfer_ref := 'MERGE-' || LEFT(v_source_id::TEXT, 8);

    IF v_target_variant_id IS NOT NULL THEN
      v_tgt_qty := COALESCE(v_tgt_var.stock_quantity, 0);
      v_tgt_cost := COALESCE(v_tgt_var.cost_price, 0);
      v_new_qty := v_tgt_qty + v_added_qty;

      IF v_new_qty > 0 THEN
        v_new_cost := ((GREATEST(v_tgt_qty, 0) * v_tgt_cost) + (v_src_qty * v_src_cost)) / v_new_qty;
      ELSE
        v_new_cost := v_tgt_cost;
      END IF;

      UPDATE public.product_variants
      SET cost_price = ROUND(v_new_cost)
      WHERE id = v_target_variant_id AND business_id = v_business_id;
    ELSE
      v_tgt_qty := COALESCE(v_tgt.stock_quantity, 0);
      v_tgt_cost := COALESCE(v_tgt.cost_price, 0);
      v_new_qty := v_tgt_qty + v_added_qty;

      IF v_new_qty > 0 THEN
        v_new_cost := ((GREATEST(v_tgt_qty, 0) * v_tgt_cost) + (v_src_qty * v_src_cost)) / v_new_qty;
      ELSE
        v_new_cost := v_tgt_cost;
      END IF;

      UPDATE public.products
      SET cost_price = ROUND(v_new_cost),
          updated_at = v_now
      WHERE id = v_target_id AND business_id = v_business_id;
    END IF;

    -- Append-only stock_moves: out from source, in to target
    INSERT INTO public.stock_moves (
      business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      v_business_id, v_source_id, v_transfer_ref, -v_src_qty, v_src_cost,
      'transfer', 'product_merge', v_source_id, 'main', 'done', v_now
    );

    INSERT INTO public.stock_moves (
      business_id, product_id, variant_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      v_business_id, v_target_id, v_target_variant_id, v_transfer_ref, v_added_qty,
      CASE WHEN v_added_qty > 0 THEN (v_src_qty * v_src_cost) / v_added_qty ELSE 0 END,
      'transfer', 'product_merge', v_source_id, 'main', 'done', v_now
    );
  END IF;

  -- Redirect open purchase_items (draft / unreceived ordered POs) while keeping vendor description
  UPDATE public.purchase_items pi
  SET product_id = v_target_id,
      variant_id = v_target_variant_id
  FROM public.purchases p
  WHERE pi.purchase_id = p.id
    AND pi.business_id = v_business_id
    AND pi.product_id = v_source_id
    AND p.business_id = v_business_id
    AND p.document_status IN ('draft', 'ordered')
    AND p.receipt_status <> 'full';
  GET DIAGNOSTICS v_open_po_updated = ROW_COUNT;

  -- Re-point any existing aliases from source product to target product without triggering 23505 unique_violation
  DELETE FROM public.product_aliases src_a
  WHERE src_a.business_id = v_business_id
    AND src_a.product_id = v_source_id
    AND EXISTS (
      SELECT 1 FROM public.product_aliases tgt_a
      WHERE tgt_a.business_id = v_business_id
        AND tgt_a.product_id = v_target_id
        AND COALESCE(tgt_a.supplier_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(src_a.supplier_id, '00000000-0000-0000-0000-000000000000'::uuid)
        AND COALESCE(tgt_a.variant_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(COALESCE(src_a.variant_id, v_target_variant_id), '00000000-0000-0000-0000-000000000000'::uuid)
        AND LOWER(BTRIM(tgt_a.alias_name)) = LOWER(BTRIM(src_a.alias_name))
    );

  UPDATE public.product_aliases
  SET product_id = v_target_id,
      variant_id = COALESCE(variant_id, v_target_variant_id),
      updated_at = v_now
  WHERE business_id = v_business_id
    AND product_id = v_source_id;

  -- Insert or update alias record
  INSERT INTO public.product_aliases (
    business_id, product_id, variant_id, supplier_id, alias_name, alias_sku,
    last_unit_price, conversion_factor, vendor_uom, created_by, created_at, updated_at
  ) VALUES (
    v_business_id, v_target_id, v_target_variant_id, v_supplier_id, v_alias_name, v_alias_sku,
    CASE WHEN v_src_cost > 0 THEN v_src_cost ELSE NULL END,
    v_conversion, v_vendor_uom, v_user_id, v_now, v_now
  )
  ON CONFLICT (
    business_id,
    COALESCE(supplier_id, '00000000-0000-0000-0000-000000000000'::uuid),
    product_id,
    COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    LOWER(BTRIM(alias_name))
  )
  DO UPDATE SET
    alias_sku = COALESCE(EXCLUDED.alias_sku, public.product_aliases.alias_sku),
    last_unit_price = COALESCE(EXCLUDED.last_unit_price, public.product_aliases.last_unit_price),
    conversion_factor = EXCLUDED.conversion_factor,
    vendor_uom = COALESCE(EXCLUDED.vendor_uom, public.product_aliases.vendor_uom),
    updated_at = v_now
  RETURNING id INTO v_alias_id;

  -- Soft-archive source product
  UPDATE public.products
  SET archived_at = v_now,
      updated_at = v_now
  WHERE id = v_source_id AND business_id = v_business_id;

  RETURN jsonb_build_object(
    'success', true,
    'alias_id', v_alias_id,
    'source_product_id', v_source_id,
    'target_product_id', v_target_id,
    'target_variant_id', v_target_variant_id,
    'transferred_qty', v_src_qty,
    'added_target_qty', v_added_qty,
    'new_target_cost', ROUND(v_new_cost),
    'open_po_items_updated', v_open_po_updated
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

GRANT EXECUTE ON FUNCTION public.merge_product_to_alias_v1(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.merge_product_to_alias_v1(jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';

