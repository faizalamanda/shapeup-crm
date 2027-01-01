-- Migration: 20261231110000_costing_engine_phase2_purchases.sql
-- Description: Fase 2 — Route ALL Purchase ACID RPCs through Global Inventory Costing Engine
--   1. create_purchase_transaction_v1 (basis: 20261211100500) -> calls fn_costing_record_in() + variant_id + shortage variance GL
--   2. receive_purchase_goods_v1     (basis: 20261211133000) -> calls fn_costing_record_in() + variant_id + shortage variance GL
--   3. void_purchase_v1              (basis: 20261230100000) -> preserves batch payment & supplier_credit restore + calls fn_costing_record_out()
-- Default valuation_method remains 'AVERAGE' -> 0% regression for existing businesses.

-- ============================================================================
-- 1. create_purchase_transaction_v1 (Instant Simpan & Terima Barang)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.create_purchase_transaction_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_tx_id UUID;
  v_pay_tx_id UUID;
  v_purchase_id UUID;
  v_item jsonb;
  v_jl jsonb;
  v_move_timestamp TIMESTAMPTZ;
  v_move_id UUID;
  v_variant_id UUID;
  v_item_qty NUMERIC;
  v_unit_cost NUMERIC;
  v_ref TEXT;
  v_cost_res JSONB;
  v_total_shortage_var NUMERIC := 0;
  v_acc_cogs UUID;
  v_acc_inv UUID;
  v_idx INT := 0;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;

  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  INSERT INTO public.transactions (business_id, date, description)
  VALUES (v_business_id, (payload->>'date')::DATE, 'Pembelian: ' || (payload->>'purchase_number'))
  RETURNING id INTO v_purchase_tx_id;

  FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    VALUES (v_purchase_tx_id, (v_jl->>'account_id')::UUID, (v_jl->>'debit')::NUMERIC, (v_jl->>'credit')::NUMERIC);
  END LOOP;

  INSERT INTO public.purchases (
    business_id, transaction_id, supplier_id, purchase_number, supplier_reference,
    date, due_date, payment_terms, notes,
    subtotal, discount_amount, other_fees, grand_total, amount_paid, payment_status,
    document_status, receipt_status, ordered_at,
    items_json, attachment_url,
    tax_mode, tax_creditable, tax_total, tax_lines
  ) VALUES (
    v_business_id, v_purchase_tx_id,
    NULLIF(payload->>'supplier_id', '')::UUID,
    payload->>'purchase_number',
    NULLIF(payload->>'supplier_reference', ''),
    (payload->>'date')::DATE,
    NULLIF(payload->>'due_date', '')::DATE,
    COALESCE(NULLIF(payload->>'payment_terms', ''), 'custom'),
    NULLIF(payload->>'notes', ''),
    (payload->>'subtotal')::NUMERIC,
    (payload->>'discount_amount')::NUMERIC,
    (payload->>'other_fees')::NUMERIC,
    (payload->>'grand_total')::NUMERIC,
    (payload->>'amount_paid')::NUMERIC,
    payload->>'payment_status',
    'ordered',
    'full',
    now(),
    payload->'items_json',
    NULLIF(payload->>'attachment_url', ''),
    COALESCE(NULLIF(payload->>'tax_mode', ''), 'exclusive'),
    COALESCE((payload->>'tax_creditable')::BOOLEAN, true),
    COALESCE((payload->>'tax_total')::NUMERIC, 0),
    COALESCE(payload->'tax_lines', '[]'::jsonb)
  ) RETURNING id INTO v_purchase_id;

  -- Insert normalized purchase_items (already fully received)
  FOR v_item IN SELECT * FROM jsonb_array_elements(payload->'items_json') LOOP
    INSERT INTO public.purchase_items (
      business_id, purchase_id, product_id, variant_id, description,
      quantity, unit_price, qty_received, is_physical, sort_order
    ) VALUES (
      v_business_id,
      v_purchase_id,
      NULLIF(v_item->>'product_id', '')::UUID,
      NULLIF(v_item->>'variant_id', '')::UUID,
      COALESCE(NULLIF(v_item->>'name', ''), 'Item'),
      (v_item->>'quantity')::NUMERIC,
      (v_item->>'price')::NUMERIC,
      (v_item->>'quantity')::NUMERIC,
      COALESCE((v_item->>'is_physical')::BOOLEAN, true),
      v_idx
    );
    v_idx := v_idx + 1;
  END LOOP;

  -- Stock & Global Costing Engine (Physical Items — supports AVERAGE, FIFO, LIFO & Variants)
  v_move_timestamp := COALESCE(NULLIF(payload->>'move_timestamp', '')::TIMESTAMPTZ, now());
  v_ref := COALESCE(NULLIF(payload->>'purchase_number', ''), 'PO-' || substring(v_purchase_tx_id::text from 1 for 6));

  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(payload->'physical_items_aggregated', '[]'::jsonb)) AS elem
    ORDER BY
      (elem->>'product_id')::UUID ASC,
      COALESCE(NULLIF(elem->>'variant_id', '')::UUID, '00000000-0000-0000-0000-000000000000'::uuid) ASC
  LOOP
    v_item_qty := COALESCE((v_item->>'qty')::NUMERIC, 0);
    IF v_item_qty <= 0 THEN
      CONTINUE;
    END IF;

    v_variant_id := NULLIF(v_item->>'variant_id', '')::UUID;
    v_unit_cost := ROUND((v_item->>'net_cost')::NUMERIC / v_item_qty, 4);

    INSERT INTO public.stock_moves (
      business_id, product_id, variant_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      v_business_id,
      (v_item->>'product_id')::UUID,
      v_variant_id,
      v_ref,
      v_item_qty,
      v_unit_cost,
      'receipt', 'purchase', v_purchase_id, 'main', 'done', v_move_timestamp
    )
    RETURNING id INTO v_move_id;

    v_cost_res := public.fn_costing_record_in(
      p_business_id => v_business_id,
      p_product_id => (v_item->>'product_id')::UUID,
      p_variant_id => v_variant_id,
      p_qty => v_item_qty,
      p_unit_cost => v_unit_cost,
      p_source_type => 'purchase',
      p_source_id => v_purchase_id,
      p_stock_move_id => v_move_id,
      p_reference => v_ref,
      p_received_at => v_move_timestamp,
      p_qty_already_applied => true
    );

    v_total_shortage_var := v_total_shortage_var + COALESCE((v_cost_res->>'shortage_variance')::NUMERIC, 0);
  END LOOP;

  -- If FIFO/LIFO purchase settled prior negative-stock shortages at a different unit cost,
  -- post balanced COGS adjustment (501000 vs 102000) atomically so GL 102000 matches active layers 100%.
  v_total_shortage_var := ROUND(v_total_shortage_var);
  IF v_total_shortage_var <> 0 THEN
    v_acc_cogs := COALESCE(
      NULLIF(payload->>'cogs_account_id', '')::UUID,
      (SELECT id FROM public.accounts WHERE business_id = v_business_id AND code = '501000' LIMIT 1)
    );
    v_acc_inv := COALESCE(
      NULLIF(payload->>'inventory_account_id', '')::UUID,
      (SELECT id FROM public.accounts WHERE business_id = v_business_id AND code = '102000' LIMIT 1)
    );

    IF v_acc_cogs IS NOT NULL AND v_acc_inv IS NOT NULL THEN
      IF v_total_shortage_var > 0 THEN
        INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit, description)
        VALUES
          (v_purchase_tx_id, v_acc_cogs, v_total_shortage_var, 0, 'Penyesuaian HPP Pelunasan Stok Minus (' || v_ref || ')'),
          (v_purchase_tx_id, v_acc_inv, 0, v_total_shortage_var, 'Penyesuaian Persediaan Pelunasan Stok Minus (' || v_ref || ')');
      ELSE
        INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit, description)
        VALUES
          (v_purchase_tx_id, v_acc_inv, ABS(v_total_shortage_var), 0, 'Penyesuaian Persediaan Pelunasan Stok Minus (' || v_ref || ')'),
          (v_purchase_tx_id, v_acc_cogs, 0, ABS(v_total_shortage_var), 'Penyesuaian HPP Pelunasan Stok Minus (' || v_ref || ')');
      END IF;
    END IF;
  END IF;

  -- Payment Handling (if any)
  IF (payload->>'amount_paid')::NUMERIC > 0 THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (v_business_id, (payload->>'date')::DATE, 'Pembayaran Awal Pembelian: ' || (payload->>'purchase_number'))
    RETURNING id INTO v_pay_tx_id;

    IF payload ? 'payment_journal_lines' AND jsonb_array_length(payload->'payment_journal_lines') > 0 THEN
      FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'payment_journal_lines') LOOP
        INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
        VALUES (v_pay_tx_id, (v_jl->>'account_id')::UUID, (v_jl->>'debit')::NUMERIC, (v_jl->>'credit')::NUMERIC);
      END LOOP;
    END IF;

    INSERT INTO public.purchase_payments (
      business_id, purchase_id, transaction_id, date, amount, payment_method_account_id, notes, attachment_url, is_advance
    ) VALUES (
      v_business_id, v_purchase_id, v_pay_tx_id, (payload->>'date')::DATE,
      (payload->>'amount_paid')::NUMERIC,
      NULLIF(payload->>'payment_method_account_id', '')::UUID,
      'Uang Muka / Pembayaran Awal',
      NULLIF(payload->>'attachment_url', ''),
      false
    );
  END IF;

  RETURN jsonb_build_object('success', true, 'purchase_id', v_purchase_id, 'transaction_id', v_purchase_tx_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 2. receive_purchase_goods_v1 (Partial / Full Receipt from Ordered PO)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.receive_purchase_goods_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_id UUID;
  v_doc_status TEXT;
  v_purchase_number TEXT;
  v_receipt_id UUID;
  v_receipt_number TEXT;
  v_tx_id UUID;
  v_item jsonb;
  v_jl jsonb;
  v_pi RECORD;
  v_recv_qty NUMERIC;
  v_move_timestamp TIMESTAMPTZ;
  v_move_id UUID;
  v_variant_id UUID;
  v_item_qty NUMERIC;
  v_unit_cost NUMERIC;
  v_cost_res JSONB;
  v_total_shortage_var NUMERIC := 0;
  v_acc_cogs UUID;
  v_acc_inv UUID;
  v_total_items INT := 0;
  v_full_items INT := 0;
  v_any_received BOOLEAN := false;
  v_new_receipt_status TEXT;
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

  SELECT document_status, purchase_number INTO v_doc_status, v_purchase_number
  FROM public.purchases
  WHERE id = v_purchase_id AND business_id = v_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Purchase not found';
  END IF;
  IF v_doc_status <> 'ordered' THEN
    RAISE EXCEPTION 'Hanya pembelian berstatus Dipesan yang dapat menerima barang (status saat ini: %)', v_doc_status;
  END IF;

  v_receipt_number := COALESCE(NULLIF(payload->>'receipt_number', ''), 'PN-' || to_char(now(), 'YYMMDDHH24MISS'));

  IF payload ? 'journal_lines' AND jsonb_array_length(payload->'journal_lines') > 0 THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (
      v_business_id,
      (payload->>'received_date')::DATE,
      'Penerimaan Barang ' || v_receipt_number || ' (' || v_purchase_number || ')'
    )
    RETURNING id INTO v_tx_id;

    FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      VALUES (v_tx_id, (v_jl->>'account_id')::UUID, (v_jl->>'debit')::NUMERIC, (v_jl->>'credit')::NUMERIC);
    END LOOP;
  END IF;

  INSERT INTO public.purchase_receipts (
    business_id, purchase_id, receipt_number, received_date, transaction_id, status, notes, attachment_url, created_by
  ) VALUES (
    v_business_id, v_purchase_id, v_receipt_number, (payload->>'received_date')::DATE,
    v_tx_id, 'posted', NULLIF(payload->>'notes', ''), NULLIF(payload->>'attachment_url', ''), auth.uid()
  ) RETURNING id INTO v_receipt_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(payload->'items') LOOP
    v_recv_qty := (v_item->>'quantity')::NUMERIC;
    IF v_recv_qty <= 0 THEN
      CONTINUE;
    END IF;

    SELECT * INTO v_pi
    FROM public.purchase_items
    WHERE id = (v_item->>'purchase_item_id')::UUID AND purchase_id = v_purchase_id AND business_id = v_business_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Purchase item not found: %', v_item->>'purchase_item_id';
    END IF;
    IF (v_pi.qty_received + v_recv_qty) > v_pi.quantity THEN
      RAISE EXCEPTION 'Jumlah diterima melebihi sisa pesanan untuk %', v_pi.description;
    END IF;

    UPDATE public.purchase_items
    SET qty_received = qty_received + v_recv_qty
    WHERE id = v_pi.id;

    INSERT INTO public.purchase_receipt_items (
      business_id, receipt_id, purchase_item_id, product_id, quantity, unit_cost
    ) VALUES (
      v_business_id, v_receipt_id, v_pi.id, v_pi.product_id, v_recv_qty, COALESCE((v_item->>'unit_cost')::NUMERIC, v_pi.unit_price)
    );
  END LOOP;

  -- Receipt into main warehouse bucket & Global Costing Engine
  v_move_timestamp := COALESCE(NULLIF(payload->>'move_timestamp', '')::TIMESTAMPTZ, now());
  FOR v_item IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(payload->'physical_items_aggregated', '[]'::jsonb)) AS elem
    ORDER BY
      (elem->>'product_id')::UUID ASC,
      COALESCE(NULLIF(elem->>'variant_id', '')::UUID, '00000000-0000-0000-0000-000000000000'::uuid) ASC
  LOOP
    v_item_qty := COALESCE((v_item->>'qty')::NUMERIC, 0);
    IF v_item_qty <= 0 THEN
      CONTINUE;
    END IF;

    v_variant_id := NULLIF(v_item->>'variant_id', '')::UUID;
    v_unit_cost := ROUND((v_item->>'net_cost')::NUMERIC / v_item_qty, 4);

    INSERT INTO public.stock_moves (
      business_id, product_id, variant_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      v_business_id,
      (v_item->>'product_id')::UUID,
      v_variant_id,
      v_receipt_number,
      v_item_qty,
      v_unit_cost,
      'receipt', 'purchase', v_purchase_id, 'main', 'done', v_move_timestamp
    )
    RETURNING id INTO v_move_id;

    v_cost_res := public.fn_costing_record_in(
      p_business_id => v_business_id,
      p_product_id => (v_item->>'product_id')::UUID,
      p_variant_id => v_variant_id,
      p_qty => v_item_qty,
      p_unit_cost => v_unit_cost,
      p_source_type => 'purchase',
      p_source_id => v_purchase_id,
      p_stock_move_id => v_move_id,
      p_reference => v_receipt_number,
      p_received_at => v_move_timestamp,
      p_qty_already_applied => true
    );

    v_total_shortage_var := v_total_shortage_var + COALESCE((v_cost_res->>'shortage_variance')::NUMERIC, 0);
  END LOOP;

  -- Post balanced shortage variance adjustment if applicable
  v_total_shortage_var := ROUND(v_total_shortage_var);
  IF v_total_shortage_var <> 0 THEN
    IF v_tx_id IS NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (
        v_business_id,
        (payload->>'received_date')::DATE,
        'Penyesuaian HPP Penerimaan ' || v_receipt_number || ' (' || v_purchase_number || ')'
      )
      RETURNING id INTO v_tx_id;

      UPDATE public.purchase_receipts
      SET transaction_id = v_tx_id
      WHERE id = v_receipt_id;
    END IF;

    v_acc_cogs := COALESCE(
      NULLIF(payload->>'cogs_account_id', '')::UUID,
      (SELECT id FROM public.accounts WHERE business_id = v_business_id AND code = '501000' LIMIT 1)
    );
    v_acc_inv := COALESCE(
      NULLIF(payload->>'inventory_account_id', '')::UUID,
      (SELECT id FROM public.accounts WHERE business_id = v_business_id AND code = '102000' LIMIT 1)
    );

    IF v_acc_cogs IS NOT NULL AND v_acc_inv IS NOT NULL THEN
      IF v_total_shortage_var > 0 THEN
        INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit, description)
        VALUES
          (v_tx_id, v_acc_cogs, v_total_shortage_var, 0, 'Penyesuaian HPP Pelunasan Stok Minus (' || v_receipt_number || ')'),
          (v_tx_id, v_acc_inv, 0, v_total_shortage_var, 'Penyesuaian Persediaan Pelunasan Stok Minus (' || v_receipt_number || ')');
      ELSE
        INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit, description)
        VALUES
          (v_tx_id, v_acc_inv, ABS(v_total_shortage_var), 0, 'Penyesuaian Persediaan Pelunasan Stok Minus (' || v_receipt_number || ')'),
          (v_tx_id, v_acc_cogs, 0, ABS(v_total_shortage_var), 'Penyesuaian HPP Pelunasan Stok Minus (' || v_receipt_number || ')');
      END IF;
    END IF;
  END IF;

  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE qty_received >= quantity),
    BOOL_OR(qty_received > 0)
  INTO v_total_items, v_full_items, v_any_received
  FROM public.purchase_items
  WHERE purchase_id = v_purchase_id AND business_id = v_business_id;

  IF NOT COALESCE(v_any_received, false) THEN
    v_new_receipt_status := 'none';
  ELSIF v_total_items > 0 AND v_full_items = v_total_items THEN
    v_new_receipt_status := 'full';
  ELSE
    v_new_receipt_status := 'partial';
  END IF;

  UPDATE public.purchases
  SET receipt_status = v_new_receipt_status, updated_at = now()
  WHERE id = v_purchase_id AND business_id = v_business_id;

  RETURN jsonb_build_object(
    'success', true,
    'receipt_id', v_receipt_id,
    'receipt_number', v_receipt_number,
    'receipt_status', v_new_receipt_status
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 3. void_purchase_v1 (Basis: 20261230100000 + Global Costing Engine layer reversal)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.void_purchase_v1(p_business_id UUID, p_purchase_id UUID, p_reason TEXT DEFAULT NULL)
RETURNS jsonb AS $$
DECLARE
  v_p RECORD;
  v_reason TEXT := COALESCE(NULLIF(trim(COALESCE(p_reason, '')), ''), 'Dibatalkan pengguna');
  v_main_rev_tx_id UUID;
  v_rec_rev_tx_id UUID;
  v_pay_rev_tx_id UUID;
  v_rec RECORD;
  v_pay RECORD;
  v_sm RECORD;
  v_void_move_id UUID;
  v_contact_id UUID;
  v_cur_credit_bal NUMERIC;
  v_new_credit_bal NUMERIC;
  v_active_in_batch INT;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = p_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = p_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', p_business_id;
  END IF;

  SELECT * INTO v_p
  FROM public.purchases
  WHERE id = p_purchase_id AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pembelian tidak ditemukan';
  END IF;

  IF v_p.document_status = 'void' THEN
    RAISE EXCEPTION 'Pembelian sudah berstatus void';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.purchase_returns
    WHERE purchase_id = p_purchase_id AND business_id = p_business_id AND status = 'posted'
  ) THEN
    RAISE EXCEPTION 'Pembelian tidak dapat di-void karena masih memiliki retur aktif. Batalkan (void) retur terlebih dahulu.';
  END IF;

  IF v_p.document_status = 'draft' THEN
    DELETE FROM public.purchases WHERE id = p_purchase_id AND business_id = p_business_id;
    RETURN jsonb_build_object('success', true, 'action', 'deleted_draft');
  END IF;

  IF v_p.transaction_id IS NOT NULL THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (p_business_id, current_date, 'VOID Pembelian: ' || v_p.purchase_number || ' (' || v_reason || ')')
    RETURNING id INTO v_main_rev_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_main_rev_tx_id, account_id, credit, debit
    FROM public.journal_lines
    WHERE transaction_id = v_p.transaction_id;
  END IF;

  FOR v_rec IN
    SELECT * FROM public.purchase_receipts
    WHERE purchase_id = p_purchase_id AND business_id = p_business_id AND status = 'posted'
  LOOP
    IF v_rec.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (p_business_id, current_date, 'VOID Penerimaan ' || v_rec.receipt_number || ' (' || v_p.purchase_number || ')')
      RETURNING id INTO v_rec_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_rec_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_rec.transaction_id;

      UPDATE public.purchase_receipts
      SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason, reversal_transaction_id = v_rec_rev_tx_id
      WHERE id = v_rec.id;
    ELSE
      UPDATE public.purchase_receipts
      SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason
      WHERE id = v_rec.id;
    END IF;
  END LOOP;

  FOR v_pay IN
    SELECT * FROM public.purchase_payments
    WHERE purchase_id = p_purchase_id AND business_id = p_business_id AND status = 'posted'
    ORDER BY id ASC
  LOOP
    v_pay_rev_tx_id := NULL;
    IF v_pay.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (p_business_id, current_date, 'VOID Pembayaran ' || v_p.purchase_number)
      RETURNING id INTO v_pay_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_pay_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_pay.transaction_id;
    END IF;

    UPDATE public.purchase_payments
    SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason, reversal_transaction_id = v_pay_rev_tx_id
    WHERE id = v_pay.id;

    -- Restore supplier credit if payment came from 105200
    IF COALESCE(v_pay.is_supplier_credit, false) THEN
      SELECT contact_id INTO v_contact_id
      FROM public.supplier_credit_ledger
      WHERE business_id = p_business_id AND purchase_payment_id = v_pay.id
      LIMIT 1;

      IF v_contact_id IS NULL AND v_p.supplier_id IS NOT NULL THEN
        SELECT id INTO v_contact_id
        FROM public.contacts
        WHERE business_id = p_business_id AND legacy_supplier_id = v_p.supplier_id
        LIMIT 1;
      END IF;

      IF v_contact_id IS NOT NULL THEN
        INSERT INTO public.supplier_credits (business_id, contact_id, balance, lifetime_issued, lifetime_redeemed)
        VALUES (p_business_id, v_contact_id, 0, 0, 0)
        ON CONFLICT (business_id, contact_id) DO NOTHING;

        SELECT balance INTO v_cur_credit_bal
        FROM public.supplier_credits
        WHERE business_id = p_business_id AND contact_id = v_contact_id
        FOR UPDATE;

        v_new_credit_bal := COALESCE(v_cur_credit_bal, 0) + v_pay.amount;

        UPDATE public.supplier_credits
        SET balance = v_new_credit_bal,
            lifetime_redeemed = GREATEST(0, lifetime_redeemed - v_pay.amount),
            updated_at = now()
        WHERE business_id = p_business_id AND contact_id = v_contact_id;

        INSERT INTO public.supplier_credit_ledger (
          business_id, contact_id, supplier_id, entry_type, amount, balance_after,
          purchase_id, purchase_payment_id, description, created_by
        ) VALUES (
          p_business_id, v_contact_id, v_p.supplier_id, 'reversed', v_pay.amount, v_new_credit_bal,
          v_p.id, v_pay.id,
          'Pengembalian Kredit (Void Pembelian ' || v_p.purchase_number || ')',
          auth.uid()
        );
      END IF;
    END IF;

    -- Sync parent batch status if this payment belonged to a multi-bill batch
    IF v_pay.batch_id IS NOT NULL THEN
      SELECT COUNT(*) INTO v_active_in_batch
      FROM public.purchase_payments
      WHERE business_id = p_business_id AND batch_id = v_pay.batch_id AND COALESCE(status, 'posted') = 'posted';

      UPDATE public.purchase_payment_batches
      SET status = CASE WHEN v_active_in_batch = 0 THEN 'void' ELSE 'partial_void' END,
          voided_at = CASE WHEN v_active_in_batch = 0 THEN now() ELSE voided_at END,
          voided_by = CASE WHEN v_active_in_batch = 0 THEN auth.uid() ELSE voided_by END,
          void_reason = CASE WHEN v_active_in_batch = 0 THEN v_reason ELSE void_reason END,
          updated_at = now()
      WHERE id = v_pay.batch_id AND business_id = p_business_id;
    END IF;
  END LOOP;

  -- Compensating stock_moves + Global Costing Engine layer reversal (preferring this PO's own layers)
  FOR v_sm IN
    SELECT product_id, variant_id, SUM(qty) AS net_qty, MAX(unit_cost) AS unit_cost
    FROM public.stock_moves
    WHERE business_id = p_business_id AND source_type = 'purchase' AND source_id = p_purchase_id AND bucket = 'main' AND status = 'done'
    GROUP BY product_id, variant_id
    HAVING SUM(qty) > 0
    ORDER BY product_id ASC, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid) ASC
  LOOP
    INSERT INTO public.stock_moves (
      business_id, product_id, variant_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      p_business_id, v_sm.product_id, v_sm.variant_id, 'VOID-' || v_p.purchase_number, -v_sm.net_qty, v_sm.unit_cost,
      'adjustment', 'purchase', p_purchase_id, 'main', 'done', now()
    )
    RETURNING id INTO v_void_move_id;

    PERFORM public.fn_costing_record_out(
      p_business_id => p_business_id,
      p_product_id => v_sm.product_id,
      p_variant_id => v_sm.variant_id,
      p_qty => v_sm.net_qty,
      p_source_type => 'purchase_void',
      p_source_id => p_purchase_id,
      p_stock_move_id => v_void_move_id,
      p_reference => 'VOID-' || v_p.purchase_number,
      p_consumed_at => now(),
      p_preferred_source_id => p_purchase_id
    );
  END LOOP;

  UPDATE public.purchases
  SET
    document_status = 'void',
    voided_at = now(),
    voided_by = auth.uid(),
    void_reason = v_reason,
    reversal_transaction_id = COALESCE(v_main_rev_tx_id, reversal_transaction_id),
    updated_at = now()
  WHERE id = p_purchase_id AND business_id = p_business_id;

  RETURN jsonb_build_object('success', true, 'action', 'voided');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

NOTIFY pgrst, 'reload schema';
