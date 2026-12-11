-- Migration: 20261211100500_purchase_lifecycle_rpcs.sql
-- Description:
--   ACID Semi-Modular RPCs for Phase 2 Purchase Lifecycle:
--   1. create_purchase_transaction_v1 (instant ordered + full receipt, also inserts purchase_items)
--   2. save_purchase_draft_v1 (create/update draft or ordered WITHOUT posting journal/stock)
--   3. receive_purchase_goods_v1 (partial or full receipt on ordered purchase)
--   4. pay_purchase_v1 (ACID payment replacing manual rollback in pay/route.ts)
--   5. void_purchase_v1 (delete if draft, else append-only void with reversing journals & compensating stock_moves)

-- 1. Update create_purchase_transaction_v1 to also populate purchase_items, document_status='ordered', receipt_status='full'
CREATE OR REPLACE FUNCTION public.create_purchase_transaction_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_tx_id UUID;
  v_pay_tx_id UUID;
  v_purchase_id UUID;
  v_item jsonb;
  v_jl jsonb;
  v_current_qty NUMERIC;
  v_current_cost NUMERIC;
  v_new_qty NUMERIC;
  v_new_cost NUMERIC;
  v_move_timestamp TIMESTAMPTZ;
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

  -- Stock & WAC (Physical Items)
  v_move_timestamp := (payload->>'move_timestamp')::TIMESTAMPTZ;
  FOR v_item IN SELECT * FROM jsonb_array_elements(payload->'physical_items_aggregated') LOOP
    SELECT stock_quantity, cost_price INTO v_current_qty, v_current_cost
    FROM public.products
    WHERE id = (v_item->>'product_id')::UUID AND business_id = v_business_id
    FOR UPDATE;

    v_current_qty := COALESCE(v_current_qty, 0);
    v_current_cost := COALESCE(v_current_cost, 0);
    v_new_qty := v_current_qty + (v_item->>'qty')::NUMERIC;

    IF v_new_qty > 0 AND v_current_qty > 0 THEN
      v_new_cost := ((v_current_qty * v_current_cost) + (v_item->>'net_cost')::NUMERIC) / v_new_qty;
    ELSIF (v_item->>'qty')::NUMERIC > 0 THEN
      v_new_cost := (v_item->>'net_cost')::NUMERIC / (v_item->>'qty')::NUMERIC;
    ELSE
      v_new_cost := v_current_cost;
    END IF;

    UPDATE public.products
    SET cost_price = v_new_cost
    WHERE id = (v_item->>'product_id')::UUID AND business_id = v_business_id;

    INSERT INTO public.stock_moves (
      business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      v_business_id,
      (v_item->>'product_id')::UUID,
      COALESCE(NULLIF(payload->>'purchase_number', ''), 'PO-' || substring(v_purchase_tx_id::text from 1 for 6)),
      (v_item->>'qty')::NUMERIC,
      CASE WHEN (v_item->>'qty')::NUMERIC > 0 THEN (v_item->>'net_cost')::NUMERIC / (v_item->>'qty')::NUMERIC ELSE 0 END,
      'receipt', 'purchase', v_purchase_id, 'main', 'done', v_move_timestamp
    );
  END LOOP;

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
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 2. save_purchase_draft_v1: Create or update draft / ordered WITHOUT posting inventory or AP journal
CREATE OR REPLACE FUNCTION public.save_purchase_draft_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_id UUID;
  v_doc_status TEXT;
  v_existing_status TEXT;
  v_existing_receipt TEXT;
  v_item jsonb;
  v_idx INT := 0;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;
  v_purchase_id := NULLIF(payload->>'id', '')::UUID;
  v_doc_status := COALESCE(NULLIF(payload->>'document_status', ''), 'draft');

  IF v_doc_status NOT IN ('draft', 'ordered') THEN
    RAISE EXCEPTION 'Invalid document_status for save_purchase_draft_v1: %', v_doc_status;
  END IF;

  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  IF v_purchase_id IS NOT NULL THEN
    SELECT document_status, receipt_status INTO v_existing_status, v_existing_receipt
    FROM public.purchases
    WHERE id = v_purchase_id AND business_id = v_business_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Purchase not found';
    END IF;
    IF v_existing_status = 'void' THEN
      RAISE EXCEPTION 'Pembelian yang sudah di-void tidak dapat diubah';
    END IF;
    IF v_existing_receipt <> 'none' THEN
      RAISE EXCEPTION 'Pembelian yang sudah memiliki penerimaan barang tidak dapat diubah melalui draft';
    END IF;

    UPDATE public.purchases SET
      supplier_id = NULLIF(payload->>'supplier_id', '')::UUID,
      purchase_number = payload->>'purchase_number',
      supplier_reference = NULLIF(payload->>'supplier_reference', ''),
      date = (payload->>'date')::DATE,
      due_date = NULLIF(payload->>'due_date', '')::DATE,
      payment_terms = COALESCE(NULLIF(payload->>'payment_terms', ''), 'custom'),
      notes = NULLIF(payload->>'notes', ''),
      subtotal = (payload->>'subtotal')::NUMERIC,
      discount_amount = (payload->>'discount_amount')::NUMERIC,
      other_fees = (payload->>'other_fees')::NUMERIC,
      grand_total = (payload->>'grand_total')::NUMERIC,
      document_status = v_doc_status,
      ordered_at = CASE WHEN v_doc_status = 'ordered' THEN COALESCE(ordered_at, now()) ELSE ordered_at END,
      items_json = payload->'items_json',
      attachment_url = NULLIF(payload->>'attachment_url', ''),
      tax_mode = COALESCE(NULLIF(payload->>'tax_mode', ''), 'exclusive'),
      tax_creditable = COALESCE((payload->>'tax_creditable')::BOOLEAN, true),
      tax_total = COALESCE((payload->>'tax_total')::NUMERIC, 0),
      tax_lines = COALESCE(payload->'tax_lines', '[]'::jsonb),
      updated_at = now()
    WHERE id = v_purchase_id AND business_id = v_business_id;

    DELETE FROM public.purchase_items WHERE purchase_id = v_purchase_id AND business_id = v_business_id;
  ELSE
    INSERT INTO public.purchases (
      business_id, supplier_id, purchase_number, supplier_reference,
      date, due_date, payment_terms, notes,
      subtotal, discount_amount, other_fees, grand_total, amount_paid, payment_status,
      document_status, receipt_status, ordered_at,
      items_json, attachment_url,
      tax_mode, tax_creditable, tax_total, tax_lines
    ) VALUES (
      v_business_id,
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
      0,
      'unpaid',
      v_doc_status,
      'none',
      CASE WHEN v_doc_status = 'ordered' THEN now() ELSE NULL END,
      payload->'items_json',
      NULLIF(payload->>'attachment_url', ''),
      COALESCE(NULLIF(payload->>'tax_mode', ''), 'exclusive'),
      COALESCE((payload->>'tax_creditable')::BOOLEAN, true),
      COALESCE((payload->>'tax_total')::NUMERIC, 0),
      COALESCE(payload->'tax_lines', '[]'::jsonb)
    ) RETURNING id INTO v_purchase_id;
  END IF;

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
      0,
      COALESCE((v_item->>'is_physical')::BOOLEAN, true),
      v_idx
    );
    v_idx := v_idx + 1;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'purchase_id', v_purchase_id, 'document_status', v_doc_status);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 3. receive_purchase_goods_v1: Partial or full goods receipt on an ordered purchase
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
  v_current_qty NUMERIC;
  v_current_cost NUMERIC;
  v_new_qty NUMERIC;
  v_new_cost NUMERIC;
  v_move_timestamp TIMESTAMPTZ;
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

  -- Post Receipt Journal Transaction
  IF payload ? 'journal_lines' AND jsonb_array_length(payload->'journal_lines') > 0 THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (
      v_business_id,
      (payload->>'received_date')::DATE,
      'Penerimaan Barang ' || COALESCE(NULLIF(payload->>'receipt_number', ''), '') || ' (' || v_purchase_number || ')'
    )
    RETURNING id INTO v_tx_id;

    FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      VALUES (v_tx_id, (v_jl->>'account_id')::UUID, (v_jl->>'debit')::NUMERIC, (v_jl->>'credit')::NUMERIC);
    END LOOP;
  END IF;

  v_receipt_number := COALESCE(NULLIF(payload->>'receipt_number', ''), 'PN-' || to_char(now(), 'YYMMDDHH24MISS'));

  INSERT INTO public.purchase_receipts (
    business_id, purchase_id, receipt_number, received_date, transaction_id, status, notes, attachment_url, created_by
  ) VALUES (
    v_business_id, v_purchase_id, v_receipt_number, (payload->>'received_date')::DATE,
    v_tx_id, 'posted', NULLIF(payload->>'notes', ''), NULLIF(payload->>'attachment_url', ''), auth.uid()
  ) RETURNING id INTO v_receipt_id;

  -- Update purchase_items qty_received & insert purchase_receipt_items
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

  -- Physical stock_moves & WAC
  v_move_timestamp := COALESCE(NULLIF(payload->>'move_timestamp', '')::TIMESTAMPTZ, now());
  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(payload->'physical_items_aggregated', '[]'::jsonb)) LOOP
    SELECT stock_quantity, cost_price INTO v_current_qty, v_current_cost
    FROM public.products
    WHERE id = (v_item->>'product_id')::UUID AND business_id = v_business_id
    FOR UPDATE;

    v_current_qty := COALESCE(v_current_qty, 0);
    v_current_cost := COALESCE(v_current_cost, 0);
    v_new_qty := v_current_qty + (v_item->>'qty')::NUMERIC;

    IF v_new_qty > 0 AND v_current_qty > 0 THEN
      v_new_cost := ((v_current_qty * v_current_cost) + (v_item->>'net_cost')::NUMERIC) / v_new_qty;
    ELSIF (v_item->>'qty')::NUMERIC > 0 THEN
      v_new_cost := (v_item->>'net_cost')::NUMERIC / (v_item->>'qty')::NUMERIC;
    ELSE
      v_new_cost := v_current_cost;
    END IF;

    UPDATE public.products
    SET cost_price = v_new_cost
    WHERE id = (v_item->>'product_id')::UUID AND business_id = v_business_id;

    INSERT INTO public.stock_moves (
      business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      v_business_id,
      (v_item->>'product_id')::UUID,
      v_receipt_number,
      (v_item->>'qty')::NUMERIC,
      CASE WHEN (v_item->>'qty')::NUMERIC > 0 THEN (v_item->>'net_cost')::NUMERIC / (v_item->>'qty')::NUMERIC ELSE 0 END,
      'receipt', 'purchase', v_purchase_id, 'main', 'done', v_move_timestamp
    );
  END LOOP;

  -- Recalculate receipt_status on purchases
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
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 4. pay_purchase_v1: ACID payment recording (no manual rollback)
CREATE OR REPLACE FUNCTION public.pay_purchase_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_id UUID;
  v_p RECORD;
  v_num_amount NUMERIC;
  v_num_write_off NUMERIC;
  v_total_cleared NUMERIC;
  v_new_amount_paid NUMERIC;
  v_new_payment_status TEXT;
  v_pay_tx_id UUID;
  v_payment_id UUID;
  v_jl jsonb;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;
  v_purchase_id := (payload->>'purchase_id')::UUID;
  v_num_amount := (payload->>'amount')::NUMERIC;
  v_num_write_off := COALESCE((payload->>'write_off_amount')::NUMERIC, 0);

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
    RAISE EXCEPTION 'Purchase not found';
  END IF;
  IF v_p.document_status IN ('draft', 'void') THEN
    RAISE EXCEPTION 'Pembelian berstatus % tidak dapat dibayar', v_p.document_status;
  END IF;

  v_total_cleared := v_num_amount + v_num_write_off;
  v_new_amount_paid := COALESCE(v_p.amount_paid, 0) + v_total_cleared;

  IF v_new_amount_paid > (v_p.grand_total + 0.01) THEN
    RAISE EXCEPTION 'Pembayaran melebihi sisa tagihan';
  END IF;

  v_new_payment_status := CASE WHEN v_new_amount_paid >= (v_p.grand_total - 0.01) THEN 'paid' ELSE 'partial' END;

  INSERT INTO public.transactions (business_id, date, description)
  VALUES (v_business_id, (payload->>'date')::DATE, 'Pembayaran Pembelian: ' || v_p.purchase_number)
  RETURNING id INTO v_pay_tx_id;

  FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    VALUES (v_pay_tx_id, (v_jl->>'account_id')::UUID, (v_jl->>'debit')::NUMERIC, (v_jl->>'credit')::NUMERIC);
  END LOOP;

  INSERT INTO public.purchase_payments (
    business_id, purchase_id, transaction_id, date, amount,
    payment_method_account_id, write_off_amount, write_off_account_id,
    notes, attachment_url, is_advance, status
  ) VALUES (
    v_business_id, v_purchase_id, v_pay_tx_id, (payload->>'date')::DATE,
    v_num_amount,
    (payload->>'payment_method_account_id')::UUID,
    v_num_write_off,
    NULLIF(payload->>'write_off_account_id', '')::UUID,
    NULLIF(payload->>'notes', ''),
    NULLIF(payload->>'attachment_url', ''),
    (v_p.receipt_status = 'none'),
    'posted'
  ) RETURNING id INTO v_payment_id;

  UPDATE public.purchases
  SET amount_paid = v_new_amount_paid, payment_status = v_new_payment_status, updated_at = now()
  WHERE id = v_purchase_id AND business_id = v_business_id;

  RETURN jsonb_build_object(
    'success', true,
    'id', v_payment_id,
    'transaction_id', v_pay_tx_id,
    'amount_paid', v_new_amount_paid,
    'payment_status', v_new_payment_status
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 5. void_purchase_v1: Physical delete only for draft; append-only void for ordered
CREATE OR REPLACE FUNCTION public.void_purchase_v1(p_business_id UUID, p_purchase_id UUID, p_reason TEXT DEFAULT NULL)
RETURNS jsonb AS $$
DECLARE
  v_p RECORD;
  v_rev_tx_id UUID;
  v_rec RECORD;
  v_pay RECORD;
  v_sm RECORD;
  v_reason TEXT := COALESCE(NULLIF(p_reason, ''), 'Dibatalkan / Void oleh pengguna');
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
    RAISE EXCEPTION 'Purchase not found';
  END IF;

  IF v_p.document_status = 'void' THEN
    RAISE EXCEPTION 'Pembelian sudah berstatus Void';
  END IF;

  -- Draft has no ledger or stock: safe physical delete
  IF v_p.document_status = 'draft' THEN
    DELETE FROM public.purchases WHERE id = p_purchase_id AND business_id = p_business_id;
    RETURN jsonb_build_object('success', true, 'action', 'deleted_draft');
  END IF;

  -- 1. Reverse main transaction (if any)
  IF v_p.transaction_id IS NOT NULL THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (p_business_id, current_date, 'VOID Pembelian: ' || v_p.purchase_number || ' (' || v_reason || ')')
    RETURNING id INTO v_rev_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_rev_tx_id, account_id, credit, debit
    FROM public.journal_lines
    WHERE transaction_id = v_p.transaction_id;
  END IF;

  -- 2. Reverse posted receipts
  FOR v_rec IN
    SELECT * FROM public.purchase_receipts
    WHERE purchase_id = p_purchase_id AND business_id = p_business_id AND status = 'posted'
  LOOP
    IF v_rec.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (p_business_id, current_date, 'VOID Penerimaan ' || v_rec.receipt_number || ' (' || v_p.purchase_number || ')')
      RETURNING id INTO v_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_rec.transaction_id;

      UPDATE public.purchase_receipts
      SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason, reversal_transaction_id = v_rev_tx_id
      WHERE id = v_rec.id;
    ELSE
      UPDATE public.purchase_receipts
      SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason
      WHERE id = v_rec.id;
    END IF;
  END LOOP;

  -- 3. Reverse posted payments
  FOR v_pay IN
    SELECT * FROM public.purchase_payments
    WHERE purchase_id = p_purchase_id AND business_id = p_business_id AND status = 'posted'
  LOOP
    IF v_pay.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (p_business_id, current_date, 'VOID Pembayaran ' || v_p.purchase_number)
      RETURNING id INTO v_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_pay.transaction_id;

      UPDATE public.purchase_payments
      SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason, reversal_transaction_id = v_rev_tx_id
      WHERE id = v_pay.id;
    END IF;
  END LOOP;

  -- 4. Compensating negative stock_moves (append-only)
  FOR v_sm IN
    SELECT product_id, SUM(qty) AS net_qty, MAX(unit_cost) AS unit_cost
    FROM public.stock_moves
    WHERE business_id = p_business_id AND source_type = 'purchase' AND source_id = p_purchase_id AND bucket = 'main' AND status = 'done'
    GROUP BY product_id
    HAVING SUM(qty) > 0
  LOOP
    INSERT INTO public.stock_moves (
      business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      p_business_id,
      v_sm.product_id,
      'VOID-' || v_p.purchase_number,
      -v_sm.net_qty,
      v_sm.unit_cost,
      'adjustment',
      'purchase',
      p_purchase_id,
      'main',
      'done',
      now()
    );
  END LOOP;

  UPDATE public.purchases
  SET
    document_status = 'void',
    voided_at = now(),
    voided_by = auth.uid(),
    void_reason = v_reason,
    reversal_transaction_id = COALESCE(v_rev_tx_id, reversal_transaction_id),
    updated_at = now()
  WHERE id = p_purchase_id AND business_id = p_business_id;

  RETURN jsonb_build_object('success', true, 'action', 'voided');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

