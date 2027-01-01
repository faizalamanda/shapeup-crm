-- Migration: 20261231120000_costing_engine_phase3_returns_and_merge.sql
-- Description: Fase 3B — Route ALL Secondary Stock ACID RPCs through Global Inventory Costing Engine
--   1. create_purchase_return_v1   (basis: 20261212100000) -> fn_costing_record_out(..., p_preferred_source_id => v_purchase_id)
--   2. void_purchase_return_v1     (basis: 20261212100000) -> fn_costing_record_in(..., 'purchase_return_void')
--   3. process_pos_return_v1       (basis: 20261101160000) -> fn_costing_record_in ('sales_return') & fn_costing_record_out ('pos_exchange')
--   4. process_quarantine_batch_v1 (basis: 20261127093000) -> fn_costing_record_in ('rma_receive') on 'terima' to main
--   5. process_rma_transition_v1   (basis: 20261128120000) -> fn_costing_record_in ('rma_receive') & fn_costing_record_out ('rma_exchange')
--   6. merge_product_to_alias_v1   (basis: 20261214154500) -> fn_costing_record_out ('merge') & fn_costing_record_in ('merge')
-- Default valuation_method remains 'AVERAGE' -> 0% regression for existing businesses.

-- ============================================================================
-- 1. create_purchase_return_v1 (Basis: 20261212100000 + Global Costing Engine)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.create_purchase_return_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_id UUID;
  v_p RECORD;
  v_return_id UUID;
  v_return_number TEXT;
  v_tx_id UUID;
  v_contact_id UUID;
  v_credit_amount NUMERIC;
  v_new_balance NUMERIC;
  v_payable_reduced NUMERIC;
  v_total_return NUMERIC;
  v_new_pay_status TEXT;
  v_move_timestamp TIMESTAMPTZ;
  v_allow_negative BOOLEAN := COALESCE((payload->>'allow_negative_stock')::BOOLEAN, false);
  v_new_returned_payable NUMERIC;
  v_net_remaining NUMERIC;
  v_err_msg TEXT;
  v_phys RECORD;
  v_move_id UUID;
  v_unit_cost NUMERIC;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;
  v_purchase_id := (payload->>'purchase_id')::UUID;

  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  SELECT * INTO v_p
  FROM public.purchases
  WHERE id = v_purchase_id AND business_id = v_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pembelian tidak ditemukan';
  END IF;
  IF COALESCE(v_p.document_status, 'ordered') <> 'ordered' THEN
    RAISE EXCEPTION 'Hanya pembelian berstatus Pesanan (Ordered) yang dapat diretur';
  END IF;
  IF COALESCE(v_p.receipt_status, 'full') = 'none' THEN
    RAISE EXCEPTION 'Belum ada barang yang diterima pada pembelian ini';
  END IF;

  v_contact_id := NULLIF(payload->>'contact_id', '')::UUID;
  IF v_contact_id IS NULL AND v_p.supplier_id IS NOT NULL THEN
    SELECT id INTO v_contact_id
    FROM public.contacts
    WHERE business_id = v_business_id AND legacy_supplier_id = v_p.supplier_id
    LIMIT 1;
  END IF;

  v_credit_amount := COALESCE((payload->>'supplier_credit_amount')::NUMERIC, 0);
  IF v_credit_amount > 0 AND v_contact_id IS NULL THEN
    RAISE EXCEPTION 'Kontak pemasok tidak ditemukan di tabel contacts untuk menyimpan kredit pemasok';
  END IF;

  v_return_number := COALESCE(NULLIF(payload->>'return_number', ''), 'PR-' || to_char(now(), 'YYMMDDHH24MISS'));
  v_payable_reduced := COALESCE((payload->>'payable_reduced_amount')::NUMERIC, 0);
  v_total_return := COALESCE((payload->>'total')::NUMERIC, 0);

  -- 1. Batch Post GL Journal
  IF payload ? 'journal_lines' AND jsonb_array_length(payload->'journal_lines') > 0 THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (
      v_business_id,
      (payload->>'return_date')::DATE,
      'Retur Pembelian ' || v_return_number || ' (' || v_p.purchase_number || ')'
    )
    RETURNING id INTO v_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
    FROM jsonb_to_recordset(payload->'journal_lines') AS x(account_id UUID, debit NUMERIC, credit NUMERIC);
  END IF;

  -- 2. Insert purchase_returns header
  INSERT INTO public.purchase_returns (
    business_id, purchase_id, supplier_id, contact_id, return_number, tax_return_number,
    return_date, status, settlement_method, refund_account_id, include_tax,
    subtotal, tax_amount, total, payable_reduced_amount, cash_refund_amount, supplier_credit_amount,
    reason, notes, transaction_id, created_by
  ) VALUES (
    v_business_id,
    v_purchase_id,
    v_p.supplier_id,
    v_contact_id,
    v_return_number,
    NULLIF(payload->>'tax_return_number', ''),
    (payload->>'return_date')::DATE,
    'posted',
    payload->>'settlement_method',
    NULLIF(payload->>'refund_account_id', '')::UUID,
    COALESCE((payload->>'include_tax')::BOOLEAN, true),
    COALESCE((payload->>'subtotal')::NUMERIC, 0),
    COALESCE((payload->>'tax_amount')::NUMERIC, 0),
    v_total_return,
    v_payable_reduced,
    COALESCE((payload->>'cash_refund_amount')::NUMERIC, 0),
    v_credit_amount,
    NULLIF(payload->>'reason', ''),
    NULLIF(payload->>'notes', ''),
    v_tx_id,
    auth.uid()
  ) RETURNING id INTO v_return_id;

  -- 3. Batch lock & validate purchase_items, then batch update qty_returned + batch insert purchase_return_items
  PERFORM 1
  FROM public.purchase_items pi
  JOIN jsonb_to_recordset(COALESCE(payload->'items', '[]'::jsonb)) AS req(purchase_item_id UUID, quantity NUMERIC)
    ON pi.id = req.purchase_item_id
  WHERE pi.purchase_id = v_purchase_id AND pi.business_id = v_business_id AND req.quantity > 0
  ORDER BY pi.id
  FOR UPDATE OF pi;

  SELECT 'Jumlah retur melebihi sisa barang yang sudah diterima untuk ' || pi.description
  INTO v_err_msg
  FROM public.purchase_items pi
  JOIN jsonb_to_recordset(COALESCE(payload->'items', '[]'::jsonb)) AS req(purchase_item_id UUID, quantity NUMERIC)
    ON pi.id = req.purchase_item_id
  WHERE pi.purchase_id = v_purchase_id AND pi.business_id = v_business_id
    AND req.quantity > 0
    AND (COALESCE(pi.qty_received, 0) - COALESCE(pi.qty_returned, 0)) < req.quantity
  LIMIT 1;

  IF v_err_msg IS NOT NULL THEN
    RAISE EXCEPTION '%', v_err_msg;
  END IF;

  UPDATE public.purchase_items pi
  SET qty_returned = COALESCE(pi.qty_returned, 0) + req.quantity
  FROM (
    SELECT purchase_item_id, SUM(quantity) AS quantity
    FROM jsonb_to_recordset(COALESCE(payload->'items', '[]'::jsonb)) AS x(purchase_item_id UUID, quantity NUMERIC)
    WHERE x.quantity > 0
    GROUP BY purchase_item_id
  ) req
  WHERE pi.id = req.purchase_item_id AND pi.purchase_id = v_purchase_id AND pi.business_id = v_business_id;

  INSERT INTO public.purchase_return_items (
    business_id, return_id, purchase_item_id, product_id, variant_id,
    description, is_physical, quantity, unit_cost, tax_amount, line_total, wac_at_return
  )
  SELECT
    v_business_id,
    v_return_id,
    pi.id,
    pi.product_id,
    pi.variant_id,
    pi.description,
    COALESCE(pi.is_physical, true),
    req.quantity,
    COALESCE(req.unit_cost, 0),
    COALESCE(req.tax_amount, 0),
    COALESCE(req.line_total, 0),
    COALESCE(req.wac_at_return, pr.cost_price, 0)
  FROM jsonb_to_recordset(COALESCE(payload->'items', '[]'::jsonb)) AS req(
    purchase_item_id UUID, quantity NUMERIC, unit_cost NUMERIC, tax_amount NUMERIC, line_total NUMERIC, wac_at_return NUMERIC
  )
  JOIN public.purchase_items pi ON pi.id = req.purchase_item_id AND pi.purchase_id = v_purchase_id AND pi.business_id = v_business_id
  LEFT JOIN public.products pr ON pr.id = pi.product_id AND pr.business_id = v_business_id
  WHERE req.quantity > 0;

  -- 4. Batch lock products (deadlock-free ordered), validate stock, update WAC (AVERAGE only), insert stock_moves & consume FIFO/LIFO layers
  v_move_timestamp := COALESCE(NULLIF(payload->>'move_timestamp', '')::TIMESTAMPTZ, now());
  IF jsonb_array_length(COALESCE(payload->'physical_items_aggregated', '[]'::jsonb)) > 0 THEN
    PERFORM 1
    FROM public.products pr
    JOIN (
      SELECT DISTINCT product_id
      FROM jsonb_to_recordset(payload->'physical_items_aggregated') AS x(product_id UUID)
    ) req ON pr.id = req.product_id
    WHERE pr.business_id = v_business_id
    ORDER BY pr.id
    FOR UPDATE OF pr;

    IF NOT v_allow_negative THEN
      SELECT 'Stok gudang "' || pr.name || '" tidak mencukupi untuk retur (tersedia: ' || COALESCE(pr.stock_quantity, 0) || ', diminta: ' || req.total_qty || ')'
      INTO v_err_msg
      FROM public.products pr
      JOIN (
        SELECT product_id, SUM(qty) AS total_qty
        FROM jsonb_to_recordset(payload->'physical_items_aggregated') AS x(product_id UUID, qty NUMERIC)
        GROUP BY product_id
      ) req ON pr.id = req.product_id
      WHERE pr.business_id = v_business_id AND COALESCE(pr.stock_quantity, 0) < req.total_qty
      LIMIT 1;

      IF v_err_msg IS NOT NULL THEN
        RAISE EXCEPTION '%', v_err_msg;
      END IF;
    END IF;

    -- Preserve exact legacy WAC recalculation for AVERAGE products (FIFO/LIFO cost_price is synced by fn_costing_record_out)
    UPDATE public.products pr
    SET cost_price = CASE
      WHEN (COALESCE(pr.stock_quantity, 0) - agg.total_qty) > 0 THEN
        GREATEST(0, ((COALESCE(pr.stock_quantity, 0) * COALESCE(pr.cost_price, 0)) - agg.total_inv_credit) / (COALESCE(pr.stock_quantity, 0) - agg.total_qty))
      ELSE COALESCE(pr.cost_price, 0)
    END
    FROM (
      SELECT product_id, SUM(qty) AS total_qty, SUM(COALESCE(inventory_credit, 0)) AS total_inv_credit
      FROM jsonb_to_recordset(payload->'physical_items_aggregated') AS x(product_id UUID, qty NUMERIC, inventory_credit NUMERIC)
      GROUP BY product_id
    ) agg
    WHERE pr.id = agg.product_id
      AND pr.business_id = v_business_id
      AND COALESCE(pr.valuation_method, 'AVERAGE') = 'AVERAGE';

    -- Canonical lock order loop: insert stock_moves and consume layers via Global Costing Engine (preferring origin PO layers)
    FOR v_phys IN
      SELECT x.product_id, x.variant_id, x.qty, COALESCE(x.inventory_credit, 0) AS inventory_credit
      FROM jsonb_to_recordset(payload->'physical_items_aggregated') AS x(
        product_id UUID, variant_id UUID, qty NUMERIC, inventory_credit NUMERIC
      )
      WHERE x.qty > 0
      ORDER BY x.product_id ASC, COALESCE(x.variant_id, '00000000-0000-0000-0000-000000000000'::uuid) ASC
    LOOP
      v_unit_cost := CASE WHEN v_phys.qty > 0 THEN ROUND(v_phys.inventory_credit / v_phys.qty, 4) ELSE 0 END;

      INSERT INTO public.stock_moves (
        business_id, product_id, variant_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
      ) VALUES (
        v_business_id, v_phys.product_id, v_phys.variant_id, v_return_number,
        v_phys.qty, v_unit_cost, 'delivery', 'purchase_return', v_return_id, 'main', 'done', v_move_timestamp
      )
      RETURNING id INTO v_move_id;

      PERFORM public.fn_costing_record_out(
        p_business_id => v_business_id,
        p_product_id => v_phys.product_id,
        p_variant_id => v_phys.variant_id,
        p_qty => v_phys.qty,
        p_source_type => 'purchase_return',
        p_source_id => v_return_id,
        p_stock_move_id => v_move_id,
        p_reference => v_return_number,
        p_consumed_at => v_move_timestamp,
        p_preferred_source_id => v_purchase_id
      );
    END LOOP;
  END IF;

  -- 5. Update Supplier Credit sub-ledger if applicable
  IF v_credit_amount > 0 THEN
    INSERT INTO public.supplier_credits (business_id, contact_id, balance, lifetime_issued)
    VALUES (v_business_id, v_contact_id, 0, 0)
    ON CONFLICT (business_id, contact_id) DO NOTHING;

    SELECT balance INTO v_new_balance
    FROM public.supplier_credits
    WHERE business_id = v_business_id AND contact_id = v_contact_id
    FOR UPDATE;

    v_new_balance := COALESCE(v_new_balance, 0) + v_credit_amount;

    UPDATE public.supplier_credits
    SET balance = v_new_balance,
        lifetime_issued = lifetime_issued + v_credit_amount,
        updated_at = now()
    WHERE business_id = v_business_id AND contact_id = v_contact_id;

    INSERT INTO public.supplier_credit_ledger (
      business_id, contact_id, supplier_id, entry_type, amount, balance_after,
      purchase_return_id, purchase_id, description, created_by
    ) VALUES (
      v_business_id, v_contact_id, v_p.supplier_id, 'issued', v_credit_amount, v_new_balance,
      v_return_id, v_purchase_id,
      'Kredit dari Retur Pembelian ' || v_return_number || ' (' || v_p.purchase_number || ')',
      auth.uid()
    );
  END IF;

  -- 6. Update purchase returned amounts & payment_status
  v_new_returned_payable := COALESCE(v_p.returned_payable_amount, 0) + v_payable_reduced;
  v_net_remaining := GREATEST(0, COALESCE(v_p.grand_total, 0) - COALESCE(v_p.amount_paid, 0) - v_new_returned_payable);

  IF v_net_remaining <= 0.01 THEN
    v_new_pay_status := 'paid';
  ELSIF COALESCE(v_p.amount_paid, 0) > 0 OR v_new_returned_payable > 0 THEN
    v_new_pay_status := 'partial';
  ELSE
    v_new_pay_status := 'unpaid';
  END IF;

  UPDATE public.purchases
  SET
    returned_payable_amount = v_new_returned_payable,
    returned_total_amount = COALESCE(returned_total_amount, 0) + v_total_return,
    payment_status = v_new_pay_status,
    updated_at = now()
  WHERE id = v_purchase_id AND business_id = v_business_id;

  RETURN jsonb_build_object(
    'success', true,
    'return_id', v_return_id,
    'return_number', v_return_number,
    'transaction_id', v_tx_id,
    'payment_status', v_new_pay_status
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;


-- ============================================================================
-- 2. void_purchase_return_v1 (Basis: 20261212100000 + Global Costing Engine)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.void_purchase_return_v1(p_business_id UUID, p_return_id UUID, p_reason TEXT DEFAULT NULL)
RETURNS jsonb AS $$
DECLARE
  v_ret RECORD;
  v_p RECORD;
  v_rev_tx_id UUID;
  v_reason TEXT := COALESCE(NULLIF(p_reason, ''), 'Dibatalkan / Void oleh pengguna');
  v_cur_bal NUMERIC;
  v_new_bal NUMERIC;
  v_new_returned_payable NUMERIC;
  v_net_remaining NUMERIC;
  v_new_pay_status TEXT;
  v_sm RECORD;
  v_move_id UUID;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = p_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = p_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', p_business_id;
  END IF;

  SELECT * INTO v_ret
  FROM public.purchase_returns
  WHERE id = p_return_id AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Retur pembelian tidak ditemukan';
  END IF;
  IF v_ret.status = 'void' THEN
    RAISE EXCEPTION 'Retur pembelian sudah berstatus Void';
  END IF;

  SELECT * INTO v_p
  FROM public.purchases
  WHERE id = v_ret.purchase_id AND business_id = p_business_id
  FOR UPDATE;

  IF COALESCE(v_ret.supplier_credit_amount, 0) > 0 THEN
    SELECT balance INTO v_cur_bal
    FROM public.supplier_credits
    WHERE business_id = p_business_id AND contact_id = v_ret.contact_id
    FOR UPDATE;

    IF COALESCE(v_cur_bal, 0) < v_ret.supplier_credit_amount THEN
      RAISE EXCEPTION 'Kredit pemasok dari retur ini sudah terpakai sebagian/seluruhnya (saldo tersisa: %, diperlukan: %)',
        COALESCE(v_cur_bal, 0), v_ret.supplier_credit_amount;
    END IF;

    v_new_bal := v_cur_bal - v_ret.supplier_credit_amount;
    UPDATE public.supplier_credits
    SET balance = v_new_bal,
        lifetime_issued = GREATEST(0, lifetime_issued - v_ret.supplier_credit_amount),
        updated_at = v_now
    WHERE business_id = p_business_id AND contact_id = v_ret.contact_id;

    INSERT INTO public.supplier_credit_ledger (
      business_id, contact_id, supplier_id, entry_type, amount, balance_after,
      purchase_return_id, purchase_id, description, created_by
    ) VALUES (
      p_business_id, v_ret.contact_id, v_ret.supplier_id, 'reversed', -v_ret.supplier_credit_amount, v_new_bal,
      v_ret.id, v_ret.purchase_id,
      'Void Retur Pembelian ' || v_ret.return_number || ' (' || v_reason || ')',
      auth.uid()
    );
  END IF;

  -- Batch reversing GL journal
  IF v_ret.transaction_id IS NOT NULL THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (p_business_id, current_date, 'VOID Retur Pembelian ' || v_ret.return_number || ' (' || v_reason || ')')
    RETURNING id INTO v_rev_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_rev_tx_id, account_id, credit, debit
    FROM public.journal_lines
    WHERE transaction_id = v_ret.transaction_id;
  END IF;

  -- Batch revert qty_returned on purchase_items
  UPDATE public.purchase_items pi
  SET qty_returned = GREATEST(0, COALESCE(pi.qty_returned, 0) - pri.total_qty)
  FROM (
    SELECT purchase_item_id, SUM(quantity) AS total_qty
    FROM public.purchase_return_items
    WHERE return_id = p_return_id AND business_id = p_business_id
    GROUP BY purchase_item_id
  ) pri
  WHERE pi.id = pri.purchase_item_id AND pi.business_id = p_business_id;

  -- Restore stock_moves + Global Costing Engine (handles AVERAGE WAC & FIFO/LIFO layer recreation atomically)
  FOR v_sm IN
    SELECT product_id, variant_id, qty, unit_cost
    FROM public.stock_moves
    WHERE business_id = p_business_id
      AND source_type = 'purchase_return'
      AND source_id = p_return_id
      AND bucket = 'main'
      AND status = 'done'
      AND type = 'delivery'
    ORDER BY product_id ASC, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid) ASC
  LOOP
    INSERT INTO public.stock_moves (
      business_id, product_id, variant_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      p_business_id, v_sm.product_id, v_sm.variant_id, 'VOID-' || v_ret.return_number,
      v_sm.qty, v_sm.unit_cost, 'receipt', 'purchase_return', p_return_id, 'main', 'done', v_now
    )
    RETURNING id INTO v_move_id;

    PERFORM public.fn_costing_record_in(
      p_business_id => p_business_id,
      p_product_id => v_sm.product_id,
      p_variant_id => v_sm.variant_id,
      p_qty => v_sm.qty,
      p_unit_cost => COALESCE(v_sm.unit_cost, 0),
      p_source_type => 'purchase_return_void',
      p_source_id => p_return_id,
      p_stock_move_id => v_move_id,
      p_reference => 'VOID-' || v_ret.return_number,
      p_received_at => v_now,
      p_qty_already_applied => true
    );
  END LOOP;

  UPDATE public.purchase_returns
  SET status = 'void',
      voided_at = v_now,
      voided_by = auth.uid(),
      void_reason = v_reason,
      reversal_transaction_id = v_rev_tx_id
  WHERE id = p_return_id AND business_id = p_business_id;

  v_new_returned_payable := GREATEST(0, COALESCE(v_p.returned_payable_amount, 0) - COALESCE(v_ret.payable_reduced_amount, 0));
  v_net_remaining := GREATEST(0, COALESCE(v_p.grand_total, 0) - COALESCE(v_p.amount_paid, 0) - v_new_returned_payable);

  IF v_net_remaining <= 0.01 THEN
    v_new_pay_status := 'paid';
  ELSIF COALESCE(v_p.amount_paid, 0) > 0 OR v_new_returned_payable > 0 THEN
    v_new_pay_status := 'partial';
  ELSE
    v_new_pay_status := 'unpaid';
  END IF;

  UPDATE public.purchases
  SET
    returned_payable_amount = v_new_returned_payable,
    returned_total_amount = GREATEST(0, COALESCE(returned_total_amount, 0) - COALESCE(v_ret.total, 0)),
    payment_status = v_new_pay_status,
    updated_at = v_now
  WHERE id = v_ret.purchase_id AND business_id = p_business_id;

  RETURN jsonb_build_object('success', true, 'return_id', p_return_id, 'reversal_transaction_id', v_rev_tx_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;


-- ============================================================================
-- 3. process_pos_return_v1 (Basis: 20261101160000 + Global Costing Engine)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.process_pos_return_v1(payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_business uuid := (payload->>'business_id')::uuid;
  v_actor uuid := (payload->>'actor_id')::uuid;
  v_order_id uuid := (payload->>'order_id')::uuid;
  v_idem text := payload->>'idempotency_key';
  v_ret jsonb := payload->'return';
  v_ou jsonb := payload->'order_update';
  v_jr jsonb := payload->'journal';
  v_sc jsonb := payload->'store_credit';
  v_existing record;
  v_order record;
  v_return_id uuid;
  v_return_number text := v_ret->>'return_number';
  v_item jsonb;
  v_item_id uuid;
  v_move_id uuid;
  v_cost_res jsonb;
  v_tx_id uuid;
  v_debit numeric;
  v_credit numeric;
  v_pay jsonb;
  v_pay_in numeric := 0;
  v_pay_out numeric := 0;
  v_new_paid numeric;
  v_new_grand numeric;
  v_pay_status text;
  v_new_status text;
  v_sc_balance numeric := NULL;
  v_sc_customer uuid;
  v_sc_amount numeric;
  v_now timestamptz := now();
BEGIN
  -- Guard (Rule 14): caller identity must be owner or staff of the business.
  IF v_actor IS NULL OR NOT (
    EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = v_business AND b.owner_id = v_actor)
    OR EXISTS (SELECT 1 FROM public.business_staff s WHERE s.business_id = v_business AND s.profile_id = v_actor)
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN: aktor bukan pemilik/staf unit bisnis ini' USING ERRCODE = '42501';
  END IF;

  -- Idempotency: same key => return the original result without re-posting.
  SELECT id, return_number, transaction_id INTO v_existing
  FROM public.pos_returns
  WHERE business_id = v_business AND idempotency_key = v_idem;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true, 'idempotent', true,
      'return_id', v_existing.id, 'return_number', v_existing.return_number,
      'transaction_id', v_existing.transaction_id
    );
  END IF;

  -- Serialize concurrent returns on the same order.
  SELECT id, status, grand_total, amount_paid, returned_total, exchanged_in_total
  INTO v_order
  FROM public.orders
  WHERE id = v_order_id AND business_id = v_business
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: pesanan tidak ditemukan' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'ORDER_CANCELLED: pesanan sudah dibatalkan' USING ERRCODE = 'P0001';
  END IF;

  -- Optimistic concurrency: payload was computed from a snapshot; reject if it moved.
  IF abs(COALESCE(v_order.grand_total, 0) - (payload->>'expected_grand_total')::numeric) > 0.5
     OR abs(COALESCE(v_order.returned_total, 0) - (payload->>'expected_returned_total')::numeric) > 0.5
     OR abs(COALESCE(v_order.exchanged_in_total, 0) - (payload->>'expected_exchanged_in_total')::numeric) > 0.5
     OR abs(COALESCE(v_order.amount_paid, 0) - (payload->>'expected_amount_paid')::numeric) > 0.5 THEN
    RAISE EXCEPTION 'STATE_CHANGED: data pesanan berubah, muat ulang lalu coba lagi' USING ERRCODE = 'P0001';
  END IF;

  -- Journal must balance before anything is written.
  SELECT COALESCE(SUM(COALESCE(x.debit, 0)), 0), COALESCE(SUM(COALESCE(x.credit, 0)), 0)
  INTO v_debit, v_credit
  FROM jsonb_to_recordset(COALESCE(v_jr->'lines', '[]'::jsonb)) AS x(account_id uuid, debit numeric, credit numeric);
  IF abs(v_debit - v_credit) > 0.5 THEN
    RAISE EXCEPTION 'JOURNAL_UNBALANCED: debit % <> kredit %', v_debit, v_credit USING ERRCODE = 'P0001';
  END IF;

  -- Return header
  INSERT INTO public.pos_returns (
    business_id, order_id, return_number, idempotency_key, return_kind, is_full,
    shift_id, cashier_id, cashier_name, customer_id, reason_code, reason_note,
    gross_refund, restocking_fee, credit_value, exchange_total, refund_total,
    payment_in_total, store_credit_issued, approved_by, approval_note,
    settlement_json, exchange_items, created_at
  ) VALUES (
    v_business, v_order_id, v_return_number, v_idem,
    COALESCE(v_ret->>'return_kind', 'return'),
    COALESCE((v_ret->>'is_full')::boolean, false),
    NULLIF(v_ret->>'shift_id', '')::uuid,
    v_actor,
    v_ret->>'cashier_name',
    NULLIF(v_ret->>'customer_id', '')::uuid,
    COALESCE(v_ret->>'reason_code', 'other'),
    v_ret->>'reason_note',
    COALESCE((v_ret->>'gross_refund')::numeric, 0),
    COALESCE((v_ret->>'restocking_fee')::numeric, 0),
    COALESCE((v_ret->>'credit_value')::numeric, 0),
    COALESCE((v_ret->>'exchange_total')::numeric, 0),
    COALESCE((v_ret->>'refund_total')::numeric, 0),
    COALESCE((v_ret->>'payment_in_total')::numeric, 0),
    COALESCE((v_ret->>'store_credit_issued')::numeric, 0),
    NULLIF(v_ret->>'approved_by', '')::uuid,
    v_ret->>'approval_note',
    COALESCE(v_ret->'settlement_json', '{}'::jsonb),
    COALESCE(v_ret->'exchange_items', '[]'::jsonb),
    v_now
  ) RETURNING id INTO v_return_id;

  -- Return items + stock movements + Global Costing Engine (restock to 'main' only)
  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(payload->'items', '[]'::jsonb)) LOOP
    INSERT INTO public.pos_return_items (
      return_id, business_id, order_id, order_item_ref, product_id, variant_id,
      name, variant_name, qty, unit_net_price, line_refund, unit_cost, disposition, created_at
    ) VALUES (
      v_return_id, v_business, v_order_id, v_item->>'order_item_ref',
      NULLIF(v_item->>'product_id', '')::uuid,
      NULLIF(v_item->>'variant_id', '')::uuid,
      COALESCE(v_item->>'name', 'Produk'), v_item->>'variant_name',
      (v_item->>'qty')::numeric,
      COALESCE((v_item->>'unit_net_price')::numeric, 0),
      COALESCE((v_item->>'line_refund')::numeric, 0),
      COALESCE((v_item->>'unit_cost')::numeric, 0),
      COALESCE(v_item->>'disposition', 'restock'),
      v_now
    ) RETURNING id INTO v_item_id;

    IF COALESCE((v_item->>'track_stock')::boolean, false)
       AND (v_item->>'disposition') IN ('restock', 'quarantine')
       AND NULLIF(v_item->>'product_id', '') IS NOT NULL THEN
      INSERT INTO public.stock_moves (
        business_id, product_id, variant_id, reference, qty, unit_cost, status, type,
        bucket, source_type, source_id, created_at
      ) VALUES (
        v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
        v_return_number, (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
        'done', 'receipt',
        CASE WHEN v_item->>'disposition' = 'quarantine' THEN 'quarantine' ELSE 'main' END,
        'order_return', v_item_id, v_now
      )
      RETURNING id INTO v_move_id;

      IF (v_item->>'disposition') = 'restock' THEN
        PERFORM public.fn_costing_record_in(
          p_business_id => v_business,
          p_product_id => (v_item->>'product_id')::uuid,
          p_variant_id => NULLIF(v_item->>'variant_id', '')::uuid,
          p_qty => (v_item->>'qty')::numeric,
          p_unit_cost => COALESCE((v_item->>'unit_cost')::numeric, 0),
          p_source_type => 'sales_return',
          p_source_id => v_return_id,
          p_stock_move_id => v_move_id,
          p_reference => v_return_number,
          p_received_at => v_now,
          p_qty_already_applied => true
        );
      END IF;
    END IF;
  END LOOP;

  -- Replacement items leaving the shelf (exchange) + Global Costing Engine
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(payload->'exchange_stock', '[]'::jsonb)) AS elem
    ORDER BY (elem->>'product_id')::uuid ASC, COALESCE(NULLIF(elem->>'variant_id', '')::uuid, '00000000-0000-0000-0000-000000000000'::uuid) ASC
  LOOP
    INSERT INTO public.stock_moves (
      business_id, product_id, variant_id, reference, qty, unit_cost, status, type,
      bucket, source_type, source_id, created_at
    ) VALUES (
      v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
      v_return_number, (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
      'done', 'delivery', 'main', 'order_exchange', v_return_id, v_now
    )
    RETURNING id INTO v_move_id;

    v_cost_res := public.fn_costing_record_out(
      p_business_id => v_business,
      p_product_id => (v_item->>'product_id')::uuid,
      p_variant_id => NULLIF(v_item->>'variant_id', '')::uuid,
      p_qty => (v_item->>'qty')::numeric,
      p_source_type => 'pos_exchange',
      p_source_id => v_return_id,
      p_stock_move_id => v_move_id,
      p_reference => v_return_number,
      p_consumed_at => v_now
    );

    IF COALESCE(v_cost_res->>'method', 'AVERAGE') <> 'AVERAGE' AND (v_cost_res->>'effective_unit_cost') IS NOT NULL THEN
      UPDATE public.stock_moves
      SET unit_cost = COALESCE((v_cost_res->>'effective_unit_cost')::numeric, unit_cost)
      WHERE id = v_move_id;
    END IF;
  END LOOP;

  -- Accounting journal (one header, balanced lines)
  IF v_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_jr->'lines', '[]'::jsonb)) > 0 THEN
    INSERT INTO public.transactions (business_id, order_id, date, description)
    VALUES (v_business, v_order_id, COALESCE(NULLIF(v_jr->>'date', '')::timestamptz, v_now), v_jr->>'description')
    RETURNING id INTO v_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
    FROM jsonb_to_recordset(v_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric)
    WHERE COALESCE(x.debit, 0) + COALESCE(x.credit, 0) > 0;

    UPDATE public.pos_returns SET transaction_id = v_tx_id WHERE id = v_return_id;
  END IF;

  -- Cash / bank / store credit movements (append-only order_payments)
  FOR v_pay IN SELECT * FROM jsonb_array_elements(COALESCE(payload->'payments', '[]'::jsonb)) LOOP
    INSERT INTO public.order_payments (
      business_id, order_id, shift_id, transaction_id, date, amount, payment_method,
      payment_method_account_id, cash_received, change_amount, reference_number, notes,
      payment_kind, return_id
    ) VALUES (
      v_business, v_order_id, NULLIF(v_ret->>'shift_id', '')::uuid, v_tx_id,
      current_date, (v_pay->>'amount')::numeric, COALESCE(v_pay->>'method', 'cash'),
      NULLIF(v_pay->>'account_id', '')::uuid,
      COALESCE((v_pay->>'cash_received')::numeric, 0),
      COALESCE((v_pay->>'change_amount')::numeric, 0),
      v_pay->>'reference_number', v_pay->>'notes',
      v_pay->>'kind', v_return_id
    );
    IF v_pay->>'kind' = 'payment' THEN
      v_pay_in := v_pay_in + (v_pay->>'amount')::numeric;
    ELSE
      v_pay_out := v_pay_out + (v_pay->>'amount')::numeric;
    END IF;
  END LOOP;

  -- Store credit issuance
  IF v_sc IS NOT NULL AND COALESCE((v_sc->>'amount')::numeric, 0) > 0 THEN
    v_sc_customer := (v_sc->>'customer_id')::uuid;
    v_sc_amount := (v_sc->>'amount')::numeric;

    INSERT INTO public.customer_store_credits (business_id, customer_id, balance, updated_at)
    VALUES (v_business, v_sc_customer, v_sc_amount, v_now)
    ON CONFLICT (business_id, customer_id)
    DO UPDATE SET balance = public.customer_store_credits.balance + EXCLUDED.balance, updated_at = v_now
    RETURNING balance INTO v_sc_balance;

    INSERT INTO public.store_credit_ledger (
      business_id, customer_id, entry_type, amount, balance_after, return_id, order_id, description, created_by
    ) VALUES (
      v_business, v_sc_customer, 'issued', v_sc_amount, v_sc_balance, v_return_id, v_order_id,
      COALESCE(v_sc->>'description', 'Saldo kredit dari retur ' || v_return_number), v_actor
    );
  END IF;

  -- Order update (derived dimensions; original line items are never rewritten)
  v_new_grand := GREATEST(0, (v_ou->>'grand_total')::numeric);
  v_new_paid := GREATEST(0, COALESCE(v_order.amount_paid, 0) + v_pay_in - v_pay_out);
  v_new_status := CASE WHEN v_ou->>'status' = 'cancelled' THEN 'cancelled' ELSE v_order.status END;
  v_pay_status := CASE
    WHEN v_new_status = 'cancelled' AND v_new_paid <= 0.01 THEN 'unpaid'
    WHEN v_new_paid >= v_new_grand - 0.01 THEN 'paid'
    WHEN v_new_paid > 0 THEN 'partial'
    ELSE 'unpaid'
  END;

  UPDATE public.orders
  SET grand_total = v_new_grand,
      amount_paid = v_new_paid,
      payment_status = v_pay_status,
      status = v_new_status,
      return_status = COALESCE(v_ou->>'return_status', return_status),
      returned_total = COALESCE(returned_total, 0) + COALESCE((v_ou->>'returned_total_delta')::numeric, 0),
      exchanged_in_total = COALESCE(exchanged_in_total, 0) + COALESCE((v_ou->>'exchanged_in_total_delta')::numeric, 0),
      items_json = COALESCE(to_jsonb(items_json), '[]'::jsonb) || COALESCE(v_ou->'items_json_append', '[]'::jsonb),
      updated_at = v_now
  WHERE id = v_order_id;

  RETURN jsonb_build_object(
    'success', true,
    'idempotent', false,
    'return_id', v_return_id,
    'return_number', v_return_number,
    'transaction_id', v_tx_id,
    'new_grand_total', v_new_grand,
    'new_amount_paid', v_new_paid,
    'payment_status', v_pay_status,
    'order_status', v_new_status,
    'store_credit_balance', v_sc_balance
  );
END;
$$;

REVOKE ALL ON FUNCTION public.process_pos_return_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_pos_return_v1(jsonb) TO service_role;


-- ============================================================================
-- 4. process_quarantine_batch_v1 (Basis: 20261127093000 + Global Costing Engine)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.process_quarantine_batch_v1(payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_business uuid := (payload->>'business_id')::uuid;
  v_actor uuid := NULLIF(payload->>'actor_id', '')::uuid;
  v_action text := payload->>'action'; -- 'terima' | 'hilang' | 'rtv'
  v_inv_acc uuid := NULLIF(payload->>'inventory_account_id', '')::uuid;
  v_quar_acc uuid := NULLIF(payload->>'quarantine_account_id', '')::uuid;
  v_loss_acc uuid := NULLIF(payload->>'loss_account_id', '')::uuid;
  v_ap_acc uuid := NULLIF(payload->>'payable_account_id', '')::uuid;
  v_move_id_txt text;
  v_move_id uuid;
  v_arrival_move_id uuid;
  v_move record;
  v_existing_rel uuid;
  v_unit_cost numeric;
  v_line_val numeric;
  v_val_from_quar numeric := 0;
  v_val_from_main numeric := 0;
  v_has_quar_gl boolean := false;
  v_processed int := 0;
  v_tx_id uuid := NULL;
  v_now timestamptz := now();
  v_dummy_origin uuid := '00000000-0000-0000-0000-000000000000'::uuid;
  v_debit_acc uuid;
  v_desc text;
BEGIN
  -- Multi-Tenant Security Guard (AGENTS.md Rule 14)
  IF v_actor IS NULL OR NOT (
    EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = v_business AND b.owner_id = v_actor)
    OR EXISTS (SELECT 1 FROM public.business_staff s WHERE s.business_id = v_business AND s.profile_id = v_actor)
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN: Anda tidak memiliki akses ke unit bisnis ini' USING ERRCODE = '42501';
  END IF;

  IF v_action NOT IN ('terima', 'hilang', 'rtv') THEN
    RAISE EXCEPTION 'INVALID_ACTION: aksi harus terima, hilang, atau rtv' USING ERRCODE = 'P0001';
  END IF;

  -- Detect if 102100 has active balance to protect legacy rows created before 102100 existed
  IF v_quar_acc IS NOT NULL AND v_inv_acc IS NOT NULL AND v_quar_acc <> v_inv_acc THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.journal_lines jl
      JOIN public.transactions t ON t.id = jl.transaction_id
      WHERE t.business_id = v_business AND jl.account_id = v_quar_acc AND jl.debit > 0
    ) INTO v_has_quar_gl;
  END IF;

  FOR v_move_id_txt IN SELECT jsonb_array_elements_text(COALESCE(payload->'move_ids', '[]'::jsonb)) LOOP
    v_move_id := v_move_id_txt::uuid;

    SELECT m.*, p.name AS prod_name, p.cost_price AS prod_cost, pv.cost_price AS var_cost
    INTO v_move
    FROM public.stock_moves m
    JOIN public.products p ON p.id = m.product_id
    LEFT JOIN public.product_variants pv ON pv.id = m.variant_id
    WHERE m.id = v_move_id AND m.business_id = v_business
    FOR UPDATE OF m;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    -- Idempotency check: skip if already resolved
    SELECT id INTO v_existing_rel
    FROM public.stock_moves
    WHERE source_id = v_move_id
      AND type IN ('transfer', 'adjustment', 'delivery')
      AND status = 'done'
    LIMIT 1;

    IF FOUND THEN
      CONTINUE;
    END IF;

    v_unit_cost := COALESCE(NULLIF(v_move.unit_cost, 0), v_move.var_cost, v_move.prod_cost, 0);
    v_line_val := ROUND(COALESCE(v_move.qty, 0) * v_unit_cost);

    IF v_action = 'terima' THEN
      -- 1) Offsetting Quarantine Release (-qty in quarantine)
      INSERT INTO public.stock_moves (
        business_id, product_id, variant_id, reference, bucket, type,
        source_type, source_id, qty, unit_cost, status, created_at
      ) VALUES (
        v_business, v_move.product_id, v_move.variant_id,
        v_move.reference || ' (Keluar Karantina)', 'quarantine', 'transfer',
        'order_return_release', v_move.id, v_move.qty, v_unit_cost, 'done', v_now
      );

      -- 2) Main Warehouse Arrival (+qty on physical shelf, variant-aware!)
      INSERT INTO public.stock_moves (
        business_id, product_id, variant_id, reference, bucket, type,
        source_type, source_id, qty, unit_cost, status, created_at
      ) VALUES (
        v_business, v_move.product_id, v_move.variant_id,
        v_move.reference || ' (Terima Gudang)', 'main', 'receipt',
        'order_return_receive', COALESCE(v_move.source_id, v_move.id), v_move.qty, v_unit_cost, 'done', v_now
      )
      RETURNING id INTO v_arrival_move_id;

      -- Create cost layer in main warehouse via Global Costing Engine
      PERFORM public.fn_costing_record_in(
        p_business_id => v_business,
        p_product_id => v_move.product_id,
        p_variant_id => v_move.variant_id,
        p_qty => v_move.qty,
        p_unit_cost => v_unit_cost,
        p_source_type => 'rma_receive',
        p_source_id => COALESCE(v_move.source_id, v_move.id),
        p_stock_move_id => v_arrival_move_id,
        p_reference => v_move.reference || ' (Terima Gudang)',
        p_received_at => v_now,
        p_qty_already_applied => true
      );

      -- Legacy 'order' cancellations already debited 102000 in orderLedger.ts -> 0 journal needed!
      -- Only reclassify 102100 -> 102000 for moves booked into 102100:
      IF v_has_quar_gl AND v_move.source_type IN ('rma_receipt', 'pos_return', 'order_return') THEN
        v_val_from_quar := v_val_from_quar + v_line_val;
      END IF;

    ELSIF v_action = 'hilang' THEN
      INSERT INTO public.stock_moves (
        business_id, product_id, variant_id, reference, bucket, type,
        source_type, source_id, origin_location_id, qty, unit_cost, status, created_at
      ) VALUES (
        v_business, v_move.product_id, v_move.variant_id,
        v_move.reference || ' (Hilang/Rusak)', 'quarantine', 'adjustment',
        'order_return_loss', v_move.id, v_dummy_origin, v_move.qty, v_unit_cost, 'done', v_now
      );

      IF v_has_quar_gl AND v_move.source_type IN ('rma_receipt', 'pos_return', 'order_return') THEN
        v_val_from_quar := v_val_from_quar + v_line_val;
      ELSE
        v_val_from_main := v_val_from_main + v_line_val;
      END IF;

    ELSIF v_action = 'rtv' THEN
      INSERT INTO public.stock_moves (
        business_id, product_id, variant_id, reference, bucket, type,
        source_type, source_id, qty, unit_cost, status, created_at
      ) VALUES (
        v_business, v_move.product_id, v_move.variant_id,
        v_move.reference || ' (Klaim Supplier)', 'quarantine', 'delivery',
        'order_return_rtv', v_move.id, v_move.qty, v_unit_cost, 'done', v_now
      );

      IF v_has_quar_gl AND v_move.source_type IN ('rma_receipt', 'pos_return', 'order_return') THEN
        v_val_from_quar := v_val_from_quar + v_line_val;
      ELSE
        v_val_from_main := v_val_from_main + v_line_val;
      END IF;
    END IF;

    v_processed := v_processed + 1;
  END LOOP;

  -- Post balanced journal entry preserving exact source asset account (102100 vs legacy 102000)
  IF v_processed > 0 AND (v_val_from_quar + v_val_from_main) > 0 THEN
    IF v_action = 'terima' AND v_val_from_quar > 0 AND v_inv_acc IS NOT NULL AND v_quar_acc IS NOT NULL THEN
      v_debit_acc := v_inv_acc;
      v_desc := 'Reklasifikasi Retur Karantina ke Gudang Utama (' || v_processed || ' item)';
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (v_business, v_now, v_desc) RETURNING id INTO v_tx_id;
      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      VALUES
        (v_tx_id, v_inv_acc, v_val_from_quar, 0),
        (v_tx_id, v_quar_acc, 0, v_val_from_quar);

    ELSIF v_action IN ('hilang', 'rtv') THEN
      v_debit_acc := CASE WHEN v_action = 'rtv' THEN v_ap_acc ELSE v_loss_acc END;
      v_desc := CASE
        WHEN v_action = 'rtv' THEN 'Klaim Retur Cacat Pabrik ke Supplier / RTV (' || v_processed || ' item)'
        ELSE 'Kerugian Retur / Barang Rusak Karantina (' || v_processed || ' item)'
      END;

      IF v_debit_acc IS NOT NULL AND (v_quar_acc IS NOT NULL OR v_inv_acc IS NOT NULL) THEN
        INSERT INTO public.transactions (business_id, date, description)
        VALUES (v_business, v_now, v_desc) RETURNING id INTO v_tx_id;

        INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
        VALUES (v_tx_id, v_debit_acc, v_val_from_quar + v_val_from_main, 0);

        IF v_val_from_quar > 0 AND v_quar_acc IS NOT NULL THEN
          INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
          VALUES (v_tx_id, v_quar_acc, 0, v_val_from_quar);
        END IF;

        IF v_val_from_main > 0 AND v_inv_acc IS NOT NULL THEN
          INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
          VALUES (v_tx_id, v_inv_acc, 0, v_val_from_main);
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'processed_count', v_processed,
    'transaction_id', v_tx_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.process_quarantine_batch_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_quarantine_batch_v1(jsonb) TO service_role;


-- ============================================================================
-- 5. process_rma_transition_v1 (Basis: 20261128120000 + Global Costing Engine)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.process_rma_transition_v1(payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mode text := payload->>'mode';
  v_business uuid := (payload->>'business_id')::uuid;
  v_actor uuid := NULLIF(payload->>'actor_id', '')::uuid;
  v_order_id uuid := (payload->>'order_id')::uuid;
  v_rma_id uuid := NULLIF(payload->>'rma_id', '')::uuid;
  v_idem text := payload->>'idempotency_key';
  v_hdr jsonb := COALESCE(payload->'header', '{}'::jsonb);
  v_ou jsonb := payload->'order_update';
  v_inv_jr jsonb := payload->'inventory_journal';
  v_fin_jr jsonb := payload->'settlement_journal';
  v_dep_jr jsonb := payload->'deposit_transfer_journal';
  v_alloc jsonb := payload->'cross_invoice_allocation';
  v_sc jsonb := payload->'store_credit';
  v_existing record;
  v_order record;
  v_target_order record;
  v_rma public.rma_requests%ROWTYPE;
  v_rma_number text;
  v_item jsonb;
  v_item_id uuid;
  v_q_move_id uuid;
  v_r_move_id uuid;
  v_exch_move_id uuid;
  v_cost_res jsonb;
  v_disp text;
  v_inv_tx_id uuid := NULL;
  v_fin_tx_id uuid := NULL;
  v_dep_tx_id uuid := NULL;
  v_alloc_tx_id uuid := NULL;
  v_alloc_amt numeric := 0;
  v_alloc_target_id uuid := NULL;
  v_alloc_target_num text := NULL;
  v_target_new_paid numeric := 0;
  v_target_pay_status text := NULL;
  v_debit numeric;
  v_credit numeric;
  v_pay jsonb;
  v_pay_in numeric := 0;
  v_pay_out numeric := 0;
  v_new_grand numeric;
  v_new_paid numeric;
  v_pay_status text;
  v_sc_balance numeric := NULL;
  v_now timestamptz := now();
  v_dummy_origin uuid := '00000000-0000-0000-0000-000000000000'::uuid;
BEGIN
  -- Strict Multi-Tenant Guard (AGENTS.md Rule 14)
  IF v_actor IS NULL OR NOT (
    EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = v_business AND b.owner_id = v_actor)
    OR EXISTS (SELECT 1 FROM public.business_staff s WHERE s.business_id = v_business AND s.profile_id = v_actor)
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN: Akses ke unit bisnis ditolak' USING ERRCODE = '42501';
  END IF;

  IF v_mode IS NULL OR v_mode NOT IN ('create', 'inspect', 'settle', 'express') THEN
    RAISE EXCEPTION 'INVALID_MODE: mode harus create, inspect, settle, atau express' USING ERRCODE = 'P0001';
  END IF;

  -- Lock parent order to prevent concurrent return race conditions
  SELECT id, status, grand_total, amount_paid, returned_total, exchanged_in_total, payment_status
  INTO v_order
  FROM public.orders
  WHERE id = v_order_id AND business_id = v_business
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Pesanan/Invoice tidak ditemukan' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'ORDER_CANCELLED: Pesanan sudah dibatalkan' USING ERRCODE = 'P0001';
  END IF;

  -- Validate balanced journals upfront before writing anything
  IF v_inv_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_inv_jr->'lines', '[]'::jsonb)) > 0 THEN
    SELECT COALESCE(SUM(COALESCE(x.debit, 0)), 0), COALESCE(SUM(COALESCE(x.credit, 0)), 0)
    INTO v_debit, v_credit
    FROM jsonb_to_recordset(v_inv_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
    IF ABS(v_debit - v_credit) > 0.5 THEN
      RAISE EXCEPTION 'JOURNAL_UNBALANCED (Inventory): debit % <> kredit %', v_debit, v_credit USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF v_fin_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_fin_jr->'lines', '[]'::jsonb)) > 0 THEN
    SELECT COALESCE(SUM(COALESCE(x.debit, 0)), 0), COALESCE(SUM(COALESCE(x.credit, 0)), 0)
    INTO v_debit, v_credit
    FROM jsonb_to_recordset(v_fin_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
    IF ABS(v_debit - v_credit) > 0.5 THEN
      RAISE EXCEPTION 'JOURNAL_UNBALANCED (Settlement): debit % <> kredit %', v_debit, v_credit USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF v_dep_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_dep_jr->'lines', '[]'::jsonb)) > 0 THEN
    SELECT COALESCE(SUM(COALESCE(x.debit, 0)), 0), COALESCE(SUM(COALESCE(x.credit, 0)), 0)
    INTO v_debit, v_credit
    FROM jsonb_to_recordset(v_dep_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
    IF ABS(v_debit - v_credit) > 0.5 THEN
      RAISE EXCEPTION 'JOURNAL_UNBALANCED (DepositTransfer): debit % <> kredit %', v_debit, v_credit USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- STEP A: Create RMA Header & Items (for 'create' or 'express')
  IF v_mode IN ('create', 'express') THEN
    SELECT id, rma_number INTO v_existing
    FROM public.rma_requests
    WHERE business_id = v_business AND idempotency_key = v_idem;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'success', true,
        'idempotent', true,
        'rma_id', v_existing.id,
        'rma_number', v_existing.rma_number
      );
    END IF;

    v_rma_number := v_hdr->>'rma_number';

    INSERT INTO public.rma_requests (
      business_id, order_id, customer_id, rma_number, idempotency_key, channel,
      fulfillment_stage, settlement_stage, settlement_method,
      reason_code, reason_note, return_courier, return_tracking_number,
      gross_return_amount, restocking_fee, net_credit_amount,
      refund_paid_amount, credit_memo_amount, store_credit_issued,
      exchange_total, shortfall_collected, settlement_json, exchange_items,
      approved_by, approval_note, created_by, created_by_name,
      received_at, inspected_at, settled_at, created_at, updated_at
    ) VALUES (
      v_business, v_order_id, NULLIF(v_hdr->>'customer_id', '')::uuid,
      v_rma_number, v_idem, COALESCE(v_hdr->>'channel', 'Manual'),
      CASE WHEN v_mode = 'express' THEN COALESCE(v_hdr->>'fulfillment_stage', 'inspected') ELSE 'approved' END,
      CASE WHEN v_mode = 'express' THEN 'settled' ELSE 'pending' END,
      NULLIF(v_hdr->>'settlement_method', ''),
      COALESCE(v_hdr->>'reason_code', 'defective'),
      v_hdr->>'reason_note',
      v_hdr->>'return_courier',
      v_hdr->>'return_tracking_number',
      COALESCE((v_hdr->>'gross_return_amount')::numeric, 0),
      COALESCE((v_hdr->>'restocking_fee')::numeric, 0),
      COALESCE((v_hdr->>'net_credit_amount')::numeric, 0),
      COALESCE((v_hdr->>'refund_paid_amount')::numeric, 0),
      COALESCE((v_hdr->>'credit_memo_amount')::numeric, 0),
      COALESCE((v_hdr->>'store_credit_issued')::numeric, 0),
      COALESCE((v_hdr->>'exchange_total')::numeric, 0),
      COALESCE((v_hdr->>'shortfall_collected')::numeric, 0),
      COALESCE(v_hdr->'settlement_json', '{}'::jsonb),
      COALESCE(v_hdr->'exchange_items', '[]'::jsonb),
      NULLIF(v_hdr->>'approved_by', '')::uuid,
      v_hdr->>'approval_note',
      v_actor,
      v_hdr->>'created_by_name',
      CASE WHEN v_mode = 'express' THEN v_now ELSE NULL END,
      CASE WHEN v_mode = 'express' THEN v_now ELSE NULL END,
      CASE WHEN v_mode = 'express' THEN v_now ELSE NULL END,
      v_now, v_now
    ) RETURNING id INTO v_rma_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(payload->'items', '[]'::jsonb)) LOOP
      v_disp := CASE WHEN v_mode = 'express' THEN COALESCE(v_item->>'disposition', 'restock') ELSE 'pending' END;
      v_q_move_id := NULL;
      v_r_move_id := NULL;

      INSERT INTO public.rma_items (
        rma_id, business_id, order_id, order_item_ref, product_id, variant_id,
        name, variant_name, sku, qty, unit_net_price, line_refund, unit_cost,
        track_stock, disposition, created_at
      ) VALUES (
        v_rma_id, v_business, v_order_id, v_item->>'order_item_ref',
        NULLIF(v_item->>'product_id', '')::uuid,
        NULLIF(v_item->>'variant_id', '')::uuid,
        COALESCE(v_item->>'name', 'Produk'),
        v_item->>'variant_name',
        v_item->>'sku',
        (v_item->>'qty')::numeric,
        COALESCE((v_item->>'unit_net_price')::numeric, 0),
        COALESCE((v_item->>'line_refund')::numeric, 0),
        COALESCE((v_item->>'unit_cost')::numeric, 0),
        COALESCE((v_item->>'track_stock')::boolean, false),
        v_disp,
        v_now
      ) RETURNING id INTO v_item_id;

      -- If express mode, immediately write event-sourced stock movements across all 5 dispositions
      IF v_mode = 'express' AND COALESCE((v_item->>'track_stock')::boolean, false) AND NULLIF(v_item->>'product_id', '') IS NOT NULL THEN
        IF v_disp = 'restock' THEN
          INSERT INTO public.stock_moves (
            business_id, product_id, variant_id, reference, qty, unit_cost,
            status, type, bucket, source_type, source_id, created_at
          ) VALUES (
            v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
            v_rma_number || ' (Terima Gudang)', (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
            'done', 'receipt', 'main', 'rma_receive', v_item_id, v_now
          ) RETURNING id INTO v_r_move_id;
          UPDATE public.rma_items SET resolution_move_id = v_r_move_id WHERE id = v_item_id;

          PERFORM public.fn_costing_record_in(
            p_business_id => v_business,
            p_product_id => (v_item->>'product_id')::uuid,
            p_variant_id => NULLIF(v_item->>'variant_id', '')::uuid,
            p_qty => (v_item->>'qty')::numeric,
            p_unit_cost => COALESCE((v_item->>'unit_cost')::numeric, 0),
            p_source_type => 'rma_receive',
            p_source_id => v_rma_id,
            p_stock_move_id => v_r_move_id,
            p_reference => v_rma_number || ' (Terima Gudang)',
            p_received_at => v_now,
            p_qty_already_applied => true
          );

        ELSIF v_disp = 'quarantine' THEN
          INSERT INTO public.stock_moves (
            business_id, product_id, variant_id, reference, qty, unit_cost,
            status, type, bucket, source_type, source_id, created_at
          ) VALUES (
            v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
            v_rma_number, (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
            'done', 'receipt', 'quarantine', 'rma_receipt', v_item_id, v_now
          ) RETURNING id INTO v_q_move_id;
          UPDATE public.rma_items SET quarantine_move_id = v_q_move_id WHERE id = v_item_id;

        ELSIF v_disp IN ('writeoff', 'rtv_vendor', 'lost_in_transit') THEN
          -- Full Event Sourcing audit trail (+qty arrival in QC quarantine, immediately offset by -qty so quarantine_stock nets to 0)
          INSERT INTO public.stock_moves (
            business_id, product_id, variant_id, reference, qty, unit_cost,
            status, type, bucket, source_type, source_id, created_at
          ) VALUES (
            v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
            v_rma_number || ' (Masuk QC)', (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
            'done', 'receipt', 'quarantine', 'rma_receipt', v_item_id, v_now
          ) RETURNING id INTO v_q_move_id;

          INSERT INTO public.stock_moves (
            business_id, product_id, variant_id, reference, qty, unit_cost,
            status, type, bucket, origin_location_id, source_type, source_id, created_at
          ) VALUES (
            v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
            v_rma_number || CASE
              WHEN v_disp = 'rtv_vendor' THEN ' (Klaim Supplier)'
              WHEN v_disp = 'lost_in_transit' THEN ' (Hilang Kurir)'
              ELSE ' (Rusak/Scrap)'
            END,
            (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
            'done',
            CASE WHEN v_disp = 'rtv_vendor' THEN 'delivery' ELSE 'adjustment' END,
            'quarantine',
            CASE WHEN v_disp = 'rtv_vendor' THEN NULL ELSE v_dummy_origin END,
            CASE WHEN v_disp = 'rtv_vendor' THEN 'rma_rtv' ELSE 'rma_loss' END,
            v_q_move_id,
            v_now + interval '1 millisecond'
          ) RETURNING id INTO v_r_move_id;

          UPDATE public.rma_items
          SET quarantine_move_id = v_q_move_id,
              resolution_move_id = v_r_move_id
          WHERE id = v_item_id;
        END IF;
      END IF;
    END LOOP;
  ELSE
    -- Lock existing RMA header for 'inspect' or 'settle'
    SELECT * INTO v_rma
    FROM public.rma_requests
    WHERE id = v_rma_id AND business_id = v_business
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RMA_NOT_FOUND: Dokumen RMA tidak ditemukan' USING ERRCODE = 'P0002';
    END IF;
    v_rma_number := v_rma.rma_number;
  END IF;

  -- STEP B: Inspect & Physical Disposition Transition (for 'inspect')
  IF v_mode = 'inspect' THEN
    IF v_rma.fulfillment_stage IN ('inspected', 'rejected', 'cancelled') THEN
      RAISE EXCEPTION 'RMA_ALREADY_INSPECTED: Pemeriksaan fisik RMA ini sudah selesai diproses' USING ERRCODE = 'P0001';
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(payload->'items', '[]'::jsonb)) LOOP
      v_item_id := (v_item->>'rma_item_id')::uuid;
      v_disp := COALESCE(v_item->>'disposition', 'restock');
      v_q_move_id := NULL;
      v_r_move_id := NULL;

      IF COALESCE((v_item->>'track_stock')::boolean, false) AND NULLIF(v_item->>'product_id', '') IS NOT NULL THEN
        IF v_disp = 'quarantine' THEN
          INSERT INTO public.stock_moves (
            business_id, product_id, variant_id, reference, qty, unit_cost,
            status, type, bucket, source_type, source_id, created_at
          ) VALUES (
            v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
            v_rma_number, (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
            'done', 'receipt', 'quarantine', 'rma_receipt', v_item_id, v_now
          ) RETURNING id INTO v_q_move_id;

        ELSIF v_disp = 'restock' THEN
          INSERT INTO public.stock_moves (
            business_id, product_id, variant_id, reference, qty, unit_cost,
            status, type, bucket, source_type, source_id, created_at
          ) VALUES (
            v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
            v_rma_number || ' (Terima Gudang)', (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
            'done', 'receipt', 'main', 'rma_receive', v_item_id, v_now
          ) RETURNING id INTO v_r_move_id;

          PERFORM public.fn_costing_record_in(
            p_business_id => v_business,
            p_product_id => (v_item->>'product_id')::uuid,
            p_variant_id => NULLIF(v_item->>'variant_id', '')::uuid,
            p_qty => (v_item->>'qty')::numeric,
            p_unit_cost => COALESCE((v_item->>'unit_cost')::numeric, 0),
            p_source_type => 'rma_receive',
            p_source_id => v_rma_id,
            p_stock_move_id => v_r_move_id,
            p_reference => v_rma_number || ' (Terima Gudang)',
            p_received_at => v_now,
            p_qty_already_applied => true
          );

        ELSIF v_disp IN ('writeoff', 'rtv_vendor', 'lost_in_transit') THEN
          INSERT INTO public.stock_moves (
            business_id, product_id, variant_id, reference, qty, unit_cost,
            status, type, bucket, source_type, source_id, created_at
          ) VALUES (
            v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
            v_rma_number || ' (Masuk QC)', (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
            'done', 'receipt', 'quarantine', 'rma_receipt', v_item_id, v_now
          ) RETURNING id INTO v_q_move_id;

          INSERT INTO public.stock_moves (
            business_id, product_id, variant_id, reference, qty, unit_cost,
            status, type, bucket, origin_location_id, source_type, source_id, created_at
          ) VALUES (
            v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
            v_rma_number || CASE
              WHEN v_disp = 'rtv_vendor' THEN ' (Klaim Supplier)'
              WHEN v_disp = 'lost_in_transit' THEN ' (Hilang Kurir)'
              ELSE ' (Rusak/Scrap)'
            END,
            (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
            'done',
            CASE WHEN v_disp = 'rtv_vendor' THEN 'delivery' ELSE 'adjustment' END,
            'quarantine',
            CASE WHEN v_disp = 'rtv_vendor' THEN NULL ELSE v_dummy_origin END,
            CASE WHEN v_disp = 'rtv_vendor' THEN 'rma_rtv' ELSE 'rma_loss' END,
            v_q_move_id,
            v_now + interval '1 millisecond'
          ) RETURNING id INTO v_r_move_id;
        END IF;
      END IF;

      UPDATE public.rma_items
      SET disposition = v_disp,
          quarantine_move_id = COALESCE(v_q_move_id, quarantine_move_id),
          resolution_move_id = COALESCE(v_r_move_id, resolution_move_id)
      WHERE id = v_item_id AND rma_id = v_rma_id;
    END LOOP;

    UPDATE public.rma_requests
    SET fulfillment_stage = COALESCE(v_hdr->>'fulfillment_stage', 'inspected'),
        return_courier = COALESCE(NULLIF(v_hdr->>'return_courier', ''), return_courier),
        return_tracking_number = COALESCE(NULLIF(v_hdr->>'return_tracking_number', ''), return_tracking_number),
        received_at = COALESCE(received_at, v_now),
        inspected_at = v_now,
        updated_at = v_now
    WHERE id = v_rma_id;
  END IF;

  -- Post Inventory / COPQ Journal (for 'inspect' or 'express')
  IF v_inv_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_inv_jr->'lines', '[]'::jsonb)) > 0 THEN
    INSERT INTO public.transactions (business_id, order_id, date, description)
    VALUES (
      v_business, v_order_id,
      COALESCE(NULLIF(v_inv_jr->>'date', '')::timestamptz, v_now),
      v_inv_jr->>'description'
    ) RETURNING id INTO v_inv_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_inv_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
    FROM jsonb_to_recordset(v_inv_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric)
    WHERE COALESCE(x.debit, 0) + COALESCE(x.credit, 0) > 0;

    UPDATE public.rma_requests
    SET disposition_transaction_id = v_inv_tx_id,
        receipt_transaction_id = COALESCE(receipt_transaction_id, v_inv_tx_id)
    WHERE id = v_rma_id;
  END IF;

  -- STEP C: Financial Settlement & Order/Invoice Automatic Update (for 'settle' or 'express')
  IF v_mode IN ('settle', 'express') THEN
    IF v_mode = 'settle' THEN
      IF v_rma.settlement_stage = 'settled' THEN
        RAISE EXCEPTION 'RMA_ALREADY_SETTLED: Hak pelanggan pada RMA ini sudah diselesaikan' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    -- Optimistic concurrency check on Order snapshot
    IF payload ? 'expected_grand_total' THEN
      IF ABS(COALESCE(v_order.grand_total, 0) - (payload->>'expected_grand_total')::numeric) > 0.5
         OR ABS(COALESCE(v_order.amount_paid, 0) - (payload->>'expected_amount_paid')::numeric) > 0.5 THEN
        RAISE EXCEPTION 'STATE_CHANGED: Data tagihan/pembayaran berubah, silakan muat ulang' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    -- Replacement items leaving main warehouse shelf (if exchange) + Global Costing Engine
    FOR v_item IN
      SELECT elem
      FROM jsonb_array_elements(COALESCE(payload->'exchange_stock', '[]'::jsonb)) AS elem
      ORDER BY (elem->>'product_id')::uuid ASC, COALESCE(NULLIF(elem->>'variant_id', '')::uuid, '00000000-0000-0000-0000-000000000000'::uuid) ASC
    LOOP
      INSERT INTO public.stock_moves (
        business_id, product_id, variant_id, reference, qty, unit_cost,
        status, type, bucket, source_type, source_id, created_at
      ) VALUES (
        v_business, (v_item->>'product_id')::uuid, NULLIF(v_item->>'variant_id', '')::uuid,
        v_rma_number || ' (Pengganti)', (v_item->>'qty')::numeric, COALESCE((v_item->>'unit_cost')::numeric, 0),
        'done', 'delivery', 'main', 'rma_exchange', v_rma_id, v_now
      )
      RETURNING id INTO v_exch_move_id;

      v_cost_res := public.fn_costing_record_out(
        p_business_id => v_business,
        p_product_id => (v_item->>'product_id')::uuid,
        p_variant_id => NULLIF(v_item->>'variant_id', '')::uuid,
        p_qty => (v_item->>'qty')::numeric,
        p_source_type => 'rma_exchange',
        p_source_id => v_rma_id,
        p_stock_move_id => v_exch_move_id,
        p_reference => v_rma_number || ' (Pengganti)',
        p_consumed_at => v_now
      );

      IF COALESCE(v_cost_res->>'method', 'AVERAGE') <> 'AVERAGE' AND (v_cost_res->>'effective_unit_cost') IS NOT NULL THEN
        UPDATE public.stock_moves
        SET unit_cost = COALESCE((v_cost_res->>'effective_unit_cost')::numeric, unit_cost)
        WHERE id = v_exch_move_id;
      END IF;
    END LOOP;

    -- Settlement Accounting Journal (Credit Memo / Refund / Store Credit / Exchange)
    IF v_fin_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_fin_jr->'lines', '[]'::jsonb)) > 0 THEN
      INSERT INTO public.transactions (business_id, order_id, date, description)
      VALUES (
        v_business, v_order_id,
        COALESCE(NULLIF(v_fin_jr->>'date', '')::timestamptz, v_now),
        v_fin_jr->>'description'
      ) RETURNING id INTO v_fin_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_fin_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
      FROM jsonb_to_recordset(v_fin_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric)
      WHERE COALESCE(x.debit, 0) + COALESCE(x.credit, 0) > 0;
    END IF;

    -- Optional Deposit Transfer Journal (Dr 103000 / Cr 202000 on source order so Cash-Basis P&L nets cleanly to 0)
    IF v_dep_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_dep_jr->'lines', '[]'::jsonb)) > 0 THEN
      INSERT INTO public.transactions (business_id, order_id, date, description)
      VALUES (
        v_business, v_order_id,
        COALESCE(NULLIF(v_dep_jr->>'date', '')::timestamptz, v_now),
        v_dep_jr->>'description'
      ) RETURNING id INTO v_dep_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_dep_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
      FROM jsonb_to_recordset(v_dep_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric)
      WHERE COALESCE(x.debit, 0) + COALESCE(x.credit, 0) > 0;
    END IF;

    -- Append-only Cash / Bank movements in order_payments
    FOR v_pay IN SELECT * FROM jsonb_array_elements(COALESCE(payload->'payments', '[]'::jsonb)) LOOP
      INSERT INTO public.order_payments (
        business_id, order_id, shift_id, transaction_id, date, amount, payment_method,
        payment_method_account_id, cash_received, change_amount, reference_number, notes,
        payment_kind, rma_id
      ) VALUES (
        v_business, v_order_id, NULLIF(v_pay->>'shift_id', '')::uuid, v_fin_tx_id,
        current_date, (v_pay->>'amount')::numeric, COALESCE(v_pay->>'method', 'Bank Transfer'),
        NULLIF(v_pay->>'account_id', '')::uuid,
        COALESCE((v_pay->>'cash_received')::numeric, 0),
        COALESCE((v_pay->>'change_amount')::numeric, 0),
        v_rma_number, v_pay->>'notes',
        v_pay->>'kind', v_rma_id
      );
      IF v_pay->>'kind' = 'payment' THEN
        v_pay_in := v_pay_in + (v_pay->>'amount')::numeric;
      ELSE
        v_pay_out := v_pay_out + (v_pay->>'amount')::numeric;
      END IF;
    END LOOP;

    -- Store Credit Issuance (Append-Only Ledger)
    IF v_sc IS NOT NULL AND COALESCE((v_sc->>'amount')::numeric, 0) > 0 AND NULLIF(v_sc->>'customer_id', '') IS NOT NULL THEN
      INSERT INTO public.customer_store_credits (business_id, customer_id, balance, lifetime_issued, updated_at)
      VALUES (v_business, (v_sc->>'customer_id')::uuid, (v_sc->>'amount')::numeric, (v_sc->>'amount')::numeric, v_now)
      ON CONFLICT (business_id, customer_id)
      DO UPDATE SET
        balance = public.customer_store_credits.balance + EXCLUDED.balance,
        lifetime_issued = COALESCE(public.customer_store_credits.lifetime_issued, 0) + EXCLUDED.lifetime_issued,
        updated_at = v_now
      RETURNING balance INTO v_sc_balance;

      INSERT INTO public.store_credit_ledger (
        business_id, customer_id, entry_type, amount, balance_after,
        rma_id, order_id, description, created_by
      ) VALUES (
        v_business, (v_sc->>'customer_id')::uuid, 'issued', (v_sc->>'amount')::numeric, v_sc_balance,
        v_rma_id, v_order_id,
        COALESCE(v_sc->>'description', 'Saldo kredit dari RMA ' || v_rma_number), v_actor
      );
    END IF;

    -- Zoho-Style 1-Click Direct Allocation to Another Unpaid Invoice (1-Roundtrip Atomic!)
    IF v_alloc IS NOT NULL AND NULLIF(v_alloc->>'target_order_id', '') IS NOT NULL THEN
      SELECT id, order_number, grand_total, amount_paid, status
      INTO v_target_order
      FROM public.orders
      WHERE id = (v_alloc->>'target_order_id')::uuid AND business_id = v_business
      FOR UPDATE;

      IF FOUND THEN
        IF v_target_order.status <> 'cancelled' THEN
          v_alloc_amt := LEAST(
            COALESCE((v_alloc->>'amount')::numeric, 0),
            GREATEST(0, COALESCE(v_target_order.grand_total, 0) - COALESCE(v_target_order.amount_paid, 0))
          );

          IF v_alloc_amt > 0.01 THEN
            v_alloc_target_id := v_target_order.id;
            v_alloc_target_num := v_target_order.order_number;

            INSERT INTO public.transactions (business_id, order_id, date, description)
            VALUES (
              v_business, v_target_order.id, v_now,
              'Pembayaran Invoice #' || v_target_order.order_number || ' via Saldo Kredit RMA ' || v_rma_number
            ) RETURNING id INTO v_alloc_tx_id;

            INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
            VALUES
              (v_alloc_tx_id, (v_alloc->>'store_credit_account_id')::uuid, v_alloc_amt, 0),
              (v_alloc_tx_id, (v_alloc->>'receivable_account_id')::uuid, 0, v_alloc_amt);

            INSERT INTO public.order_payments (
              business_id, order_id, transaction_id, date, amount, payment_method,
              payment_method_account_id, cash_received, change_amount, reference_number,
              notes, payment_kind, rma_id
            ) VALUES (
              v_business, v_target_order.id, v_alloc_tx_id, current_date, v_alloc_amt,
              'Saldo Kredit Pelanggan', (v_alloc->>'store_credit_account_id')::uuid,
              0, 0, v_rma_number,
              'Potong tagihan dari Saldo Kredit RMA ' || v_rma_number,
              'payment', v_rma_id
            );

            IF NULLIF(v_alloc->>'customer_id', '') IS NOT NULL THEN
              UPDATE public.customer_store_credits
              SET balance = GREATEST(0, balance - v_alloc_amt),
                  lifetime_redeemed = COALESCE(lifetime_redeemed, 0) + v_alloc_amt,
                  updated_at = v_now
              WHERE business_id = v_business AND customer_id = (v_alloc->>'customer_id')::uuid
              RETURNING balance INTO v_sc_balance;

              INSERT INTO public.store_credit_ledger (
                business_id, customer_id, entry_type, amount, balance_after,
                rma_id, order_id, description, created_by
              ) VALUES (
                v_business, (v_alloc->>'customer_id')::uuid, 'redeemed', -v_alloc_amt, COALESCE(v_sc_balance, 0),
                v_rma_id, v_target_order.id,
                'Alokasi langsung ke piutang #' || v_target_order.order_number || ' dari RMA ' || v_rma_number,
                v_actor
              );
            END IF;

            v_target_new_paid := COALESCE(v_target_order.amount_paid, 0) + v_alloc_amt;
            v_target_pay_status := CASE
              WHEN v_target_new_paid >= COALESCE(v_target_order.grand_total, 0) - 0.01 THEN 'paid'
              WHEN v_target_new_paid > 0 THEN 'partial'
              ELSE 'unpaid'
            END;

            UPDATE public.orders
            SET amount_paid = v_target_new_paid,
                payment_status = v_target_pay_status,
                payment_method = 'Saldo Kredit Pelanggan',
                updated_at = v_now
            WHERE id = v_target_order.id;
          END IF;
        END IF;
      END IF;
    END IF;

    -- Update Order / Invoice Balances Automatically (1:1 Parity with AR Ledger 103000)
    IF v_ou IS NOT NULL THEN
      v_new_grand := GREATEST(0, (v_ou->>'grand_total')::numeric);
      v_new_paid := GREATEST(0, COALESCE(v_order.amount_paid, 0) + v_pay_in - v_pay_out);
      v_pay_status := CASE
        WHEN v_new_paid >= v_new_grand - 0.01 AND v_new_grand > 0 THEN 'paid'
        WHEN v_new_grand = 0 AND v_new_paid = 0 THEN 'paid'
        WHEN v_new_paid > 0 THEN 'partial'
        ELSE 'unpaid'
      END;

      UPDATE public.orders
      SET grand_total = v_new_grand,
          amount_paid = v_new_paid,
          payment_status = v_pay_status,
          return_status = COALESCE(v_ou->>'return_status', return_status),
          returned_total = COALESCE(returned_total, 0) + COALESCE((v_ou->>'returned_total_delta')::numeric, 0),
          exchanged_in_total = COALESCE(exchanged_in_total, 0) + COALESCE((v_ou->>'exchanged_in_total_delta')::numeric, 0),
          updated_at = v_now
      WHERE id = v_order_id;
    END IF;

    -- Finalize RMA Header Settlement Metadata
    IF v_mode = 'settle' THEN
      UPDATE public.rma_requests
      SET settlement_stage = 'settled',
          settlement_method = COALESCE(v_hdr->>'settlement_method', settlement_method),
          restocking_fee = COALESCE((v_hdr->>'restocking_fee')::numeric, restocking_fee),
          net_credit_amount = COALESCE((v_hdr->>'net_credit_amount')::numeric, net_credit_amount),
          refund_paid_amount = COALESCE((v_hdr->>'refund_paid_amount')::numeric, 0),
          credit_memo_amount = COALESCE((v_hdr->>'credit_memo_amount')::numeric, 0),
          store_credit_issued = COALESCE((v_hdr->>'store_credit_issued')::numeric, 0),
          exchange_total = COALESCE((v_hdr->>'exchange_total')::numeric, 0),
          shortfall_collected = COALESCE((v_hdr->>'shortfall_collected')::numeric, 0),
          settlement_json = COALESCE(v_hdr->'settlement_json', settlement_json),
          exchange_items = COALESCE(v_hdr->'exchange_items', exchange_items),
          settlement_transaction_id = v_fin_tx_id,
          settled_at = v_now,
          updated_at = v_now
      WHERE id = v_rma_id;
    ELSIF v_mode = 'express' AND v_fin_tx_id IS NOT NULL THEN
      UPDATE public.rma_requests
      SET settlement_transaction_id = v_fin_tx_id
      WHERE id = v_rma_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'idempotent', false,
    'rma_id', v_rma_id,
    'rma_number', v_rma_number,
    'inventory_transaction_id', v_inv_tx_id,
    'settlement_transaction_id', v_fin_tx_id,
    'deposit_transfer_transaction_id', v_dep_tx_id,
    'new_grand_total', v_new_grand,
    'new_amount_paid', v_new_paid,
    'payment_status', v_pay_status,
    'store_credit_balance', v_sc_balance,
    'allocated_amount', v_alloc_amt,
    'allocated_target_order_id', v_alloc_target_id,
    'allocated_target_order_number', v_alloc_target_num
  );
END;
$$;

REVOKE ALL ON FUNCTION public.process_rma_transition_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_rma_transition_v1(jsonb) TO service_role;


-- ============================================================================
-- 6. merge_product_to_alias_v1 (Basis: 20261214154500 + Global Costing Engine)
-- ============================================================================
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
  v_tgt_cost NUMERIC := 0;
  v_added_qty NUMERIC := 0;
  v_tgt_unit_cost NUMERIC := 0;
  v_new_cost NUMERIC := 0;
  v_transfer_ref TEXT;
  v_now TIMESTAMPTZ := now();
  v_alias_id UUID;
  v_open_po_updated INT := 0;
  v_src_move_id UUID;
  v_tgt_move_id UUID;
  v_cost_res JSONB;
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
    v_tgt_cost := COALESCE(v_tgt_var.cost_price, 0);
  ELSE
    v_tgt_cost := COALESCE(v_tgt.cost_price, 0);
  END IF;

  v_new_cost := v_tgt_cost;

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

  -- Transfer remaining stock & route through Global Costing Engine (handles AVERAGE WAC & FIFO/LIFO layers)
  IF v_src_qty > 0 THEN
    v_added_qty := v_src_qty * v_conversion;
    v_transfer_ref := 'MERGE-' || LEFT(v_source_id::TEXT, 8);
    v_tgt_unit_cost := CASE WHEN v_added_qty > 0 THEN ROUND((v_src_qty * v_src_cost) / v_added_qty, 4) ELSE 0 END;

    -- Append-only stock_moves: out from source
    INSERT INTO public.stock_moves (
      business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      v_business_id, v_source_id, v_transfer_ref, -v_src_qty, v_src_cost,
      'transfer', 'product_merge', v_source_id, 'main', 'done', v_now
    )
    RETURNING id INTO v_src_move_id;

    -- Deplete any remaining source FIFO/LIFO layers cleanly
    PERFORM public.fn_costing_record_out(
      p_business_id => v_business_id,
      p_product_id => v_source_id,
      p_variant_id => NULL,
      p_qty => v_src_qty,
      p_source_type => 'merge',
      p_source_id => v_source_id,
      p_stock_move_id => v_src_move_id,
      p_reference => v_transfer_ref,
      p_consumed_at => v_now
    );

    -- Append-only stock_moves: in to target
    INSERT INTO public.stock_moves (
      business_id, product_id, variant_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      v_business_id, v_target_id, v_target_variant_id, v_transfer_ref, v_added_qty,
      v_tgt_unit_cost,
      'transfer', 'product_merge', v_source_id, 'main', 'done', v_now
    )
    RETURNING id INTO v_tgt_move_id;

    -- Record incoming stock in target via Global Costing Engine (updates WAC for AVERAGE or creates layer for FIFO/LIFO)
    v_cost_res := public.fn_costing_record_in(
      p_business_id => v_business_id,
      p_product_id => v_target_id,
      p_variant_id => v_target_variant_id,
      p_qty => v_added_qty,
      p_unit_cost => v_tgt_unit_cost,
      p_source_type => 'merge',
      p_source_id => v_source_id,
      p_stock_move_id => v_tgt_move_id,
      p_reference => v_transfer_ref,
      p_received_at => v_now,
      p_qty_already_applied => true
    );

    v_new_cost := COALESCE((v_cost_res->>'new_cost_price')::NUMERIC, v_tgt_cost);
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
