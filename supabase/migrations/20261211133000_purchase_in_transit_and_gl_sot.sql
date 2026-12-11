-- Migration: 20261211133000_purchase_in_transit_and_gl_sot.sql
-- Description:
--   1. Make uq_stock_moves_document_product_variant_type bucket & reference aware so partial purchase receipts
--      and in_transit -> main transfers never collide on the same purchase_id.
--   2. Update v_stock_moves_ledger (security_invoker = true) so inbound purchase in_transit moves
--      (bucket = 'in_transit', source_type = 'purchase', type = 'receipt') add to in_transit_stock
--      and transfer/adjustment moves subtract from in_transit_stock.
--   3. Create v_purchase_ledger_balances (security_invoker = true) as Single Source of Truth for
--      recognized Accounts Payable (COA 201000) per purchase directly from journal_lines.
--   4. Update save_purchase_draft_v1, receive_purchase_goods_v1, and void_purchase_v1 to post
--      COA 102100 (Persediaan Dalam Perjalanan) + stock_moves(bucket='in_transit') on Simpan & Pesan,
--      reclassify 102100 -> 102000 + in_transit -> main on Terima Barang, and reverse cleanly on Void.

-- 1. Bucket & reference aware unique index on stock_moves
DROP INDEX IF EXISTS public.uq_stock_moves_document_product_variant_type;

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_moves_document_product_variant_type
  ON public.stock_moves (
    business_id,
    source_type,
    source_id,
    product_id,
    COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid),
    bucket,
    type,
    COALESCE(reference, '')
  )
  WHERE source_id IS NOT NULL;

-- 2. Update v_stock_moves_ledger to support inbound purchase in_transit stock
DROP VIEW IF EXISTS public.v_stock_moves_ledger CASCADE;

CREATE VIEW public.v_stock_moves_ledger
WITH (security_invoker = true) AS
SELECT
    sm.*,

    -- 1. Saldo Berjalan Gudang Utama (On-Hand Siap Jual di Rak)
    SUM(
        CASE
            WHEN sm.status = 'done' AND sm.bucket = 'main' THEN
                CASE
                    WHEN sm.type IN ('receipt', 'refund') THEN sm.qty
                    WHEN sm.type = 'delivery' THEN -sm.qty
                    WHEN sm.type = 'adjustment' AND (sm.origin_location_id IS NULL OR (sm.destination_location_id IS NOT NULL AND sm.origin_location_id IS NULL)) THEN sm.qty
                    WHEN sm.type = 'adjustment' THEN -sm.qty
                    WHEN sm.type = 'transfer' AND sm.destination_location_id IS NOT NULL THEN sm.qty
                    WHEN sm.type = 'transfer' THEN -sm.qty
                    ELSE 0
                END
            ELSE 0
        END
    ) OVER (
        PARTITION BY sm.product_id, COALESCE(sm.variant_id, '00000000-0000-0000-0000-000000000000'::uuid)
        ORDER BY sm.created_at ASC, sm.id ASC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    ) AS system_stock,

    -- 2. Saldo Berjalan Karantina Retur
    SUM(
        CASE
            WHEN sm.bucket = 'quarantine' AND sm.status != 'cancelled' THEN
                CASE
                    WHEN sm.type = 'receipt' THEN sm.qty
                    WHEN sm.type IN ('delivery', 'transfer', 'adjustment') THEN -sm.qty
                    ELSE 0
                END
            ELSE 0
        END
    ) OVER (
        PARTITION BY sm.product_id, COALESCE(sm.variant_id, '00000000-0000-0000-0000-000000000000'::uuid)
        ORDER BY sm.created_at ASC, sm.id ASC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    ) AS quarantine_stock,

    -- 3. Saldo Berjalan Dalam Perjalanan / Pengiriman (In-Transit)
    SUM(
        CASE
            WHEN sm.bucket = 'in_transit' AND sm.status != 'cancelled' THEN
                CASE
                    WHEN sm.type = 'delivery' THEN sm.qty
                    WHEN sm.type = 'receipt' AND sm.source_type = 'purchase' THEN sm.qty
                    WHEN sm.type IN ('receipt', 'transfer', 'adjustment') THEN -sm.qty
                    ELSE 0
                END
            ELSE 0
        END
    ) OVER (
        PARTITION BY sm.product_id, COALESCE(sm.variant_id, '00000000-0000-0000-0000-000000000000'::uuid)
        ORDER BY sm.created_at ASC, sm.id ASC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    ) AS in_transit_stock

FROM public.stock_moves sm;

GRANT SELECT ON public.v_stock_moves_ledger TO authenticated, anon, service_role;

-- 3. Single Source of Truth View: v_purchase_ledger_balances (GL COA 201000 per purchase)
DROP VIEW IF EXISTS public.v_purchase_ledger_balances CASCADE;

CREATE VIEW public.v_purchase_ledger_balances
WITH (security_invoker = true) AS
WITH purchase_txs AS (
  SELECT id AS purchase_id, business_id, transaction_id AS tx_id
  FROM public.purchases
  WHERE transaction_id IS NOT NULL
  UNION
  SELECT id AS purchase_id, business_id, reversal_transaction_id AS tx_id
  FROM public.purchases
  WHERE reversal_transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, transaction_id AS tx_id
  FROM public.purchase_receipts
  WHERE transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, reversal_transaction_id AS tx_id
  FROM public.purchase_receipts
  WHERE reversal_transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, transaction_id AS tx_id
  FROM public.purchase_payments
  WHERE transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, reversal_transaction_id AS tx_id
  FROM public.purchase_payments
  WHERE reversal_transaction_id IS NOT NULL
)
SELECT
  p.id AS purchase_id,
  p.business_id,
  COALESCE(SUM(CASE WHEN a.code = '201000' THEN jl.credit ELSE 0 END), 0)::NUMERIC AS gl_payable_credit,
  COALESCE(SUM(CASE WHEN a.code = '201000' THEN jl.debit ELSE 0 END), 0)::NUMERIC AS gl_payable_debit,
  GREATEST(
    0,
    COALESCE(SUM(CASE WHEN a.code = '201000' THEN jl.credit - jl.debit ELSE 0 END), 0)
  )::NUMERIC AS gl_payable_balance
FROM public.purchases p
LEFT JOIN purchase_txs pt ON pt.purchase_id = p.id
LEFT JOIN public.journal_lines jl ON jl.transaction_id = pt.tx_id
LEFT JOIN public.accounts a ON a.id = jl.account_id
GROUP BY p.id, p.business_id;

GRANT SELECT ON public.v_purchase_ledger_balances TO authenticated, anon, service_role;

-- 4. Update save_purchase_draft_v1:
--    - draft: 0 journal, 0 stock_moves
--    - ordered: post journal (Dr 102100 Persediaan Dalam Perjalanan / Cr 201000 Hutang Usaha)
--               + stock_moves(bucket='in_transit', type='receipt')
CREATE OR REPLACE FUNCTION public.save_purchase_draft_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_id UUID;
  v_doc_status TEXT;
  v_existing_status TEXT;
  v_existing_receipt TEXT;
  v_existing_tx_id UUID;
  v_tx_id UUID;
  v_item jsonb;
  v_jl jsonb;
  v_idx INT := 0;
  v_move_timestamp TIMESTAMPTZ;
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
    SELECT document_status, receipt_status, transaction_id
    INTO v_existing_status, v_existing_receipt, v_existing_tx_id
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

  -- When ordered: post journal (102100 In-Transit / 201000 AP) & record in_transit stock_moves
  IF v_doc_status = 'ordered' AND payload ? 'journal_lines' AND jsonb_array_length(payload->'journal_lines') > 0 THEN
    IF v_existing_tx_id IS NOT NULL THEN
      v_tx_id := v_existing_tx_id;
      UPDATE public.transactions
      SET date = (payload->>'date')::DATE, description = 'Pembelian (Dipesan): ' || (payload->>'purchase_number')
      WHERE id = v_tx_id;
      DELETE FROM public.journal_lines WHERE transaction_id = v_tx_id;
    ELSE
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (v_business_id, (payload->>'date')::DATE, 'Pembelian (Dipesan): ' || (payload->>'purchase_number'))
      RETURNING id INTO v_tx_id;

      UPDATE public.purchases SET transaction_id = v_tx_id WHERE id = v_purchase_id;
    END IF;

    FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      VALUES (v_tx_id, (v_jl->>'account_id')::UUID, (v_jl->>'debit')::NUMERIC, (v_jl->>'credit')::NUMERIC);
    END LOOP;

    -- Refresh unreceived in_transit stock moves for this order (none received yet)
    DELETE FROM public.stock_moves
    WHERE business_id = v_business_id AND source_type = 'purchase' AND source_id = v_purchase_id AND bucket = 'in_transit';

    v_move_timestamp := COALESCE(NULLIF(payload->>'move_timestamp', '')::TIMESTAMPTZ, now());
    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(payload->'physical_items_aggregated', '[]'::jsonb)) LOOP
      INSERT INTO public.stock_moves (
        business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
      ) VALUES (
        v_business_id,
        (v_item->>'product_id')::UUID,
        payload->>'purchase_number',
        (v_item->>'qty')::NUMERIC,
        CASE WHEN (v_item->>'qty')::NUMERIC > 0 THEN (v_item->>'net_cost')::NUMERIC / (v_item->>'qty')::NUMERIC ELSE 0 END,
        'receipt', 'purchase', v_purchase_id, 'in_transit', 'done', v_move_timestamp
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object('success', true, 'purchase_id', v_purchase_id, 'document_status', v_doc_status, 'transaction_id', v_tx_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 5. Update receive_purchase_goods_v1: transfer in_transit -> main + reclassify 102100 -> 102000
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
  v_has_in_transit BOOLEAN := false;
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

  SELECT EXISTS (
    SELECT 1 FROM public.stock_moves
    WHERE business_id = v_business_id AND source_type = 'purchase' AND source_id = v_purchase_id AND bucket = 'in_transit'
  ) INTO v_has_in_transit;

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

    -- Append-only transfer out of in_transit bucket (if order recorded in_transit)
    IF v_has_in_transit THEN
      INSERT INTO public.stock_moves (
        business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
      ) VALUES (
        v_business_id,
        (v_item->>'product_id')::UUID,
        v_receipt_number,
        (v_item->>'qty')::NUMERIC,
        CASE WHEN (v_item->>'qty')::NUMERIC > 0 THEN (v_item->>'net_cost')::NUMERIC / (v_item->>'qty')::NUMERIC ELSE 0 END,
        'transfer', 'purchase', v_purchase_id, 'in_transit', 'done', v_move_timestamp
      );
    END IF;

    -- Receipt into main warehouse bucket (updates on-hand stock)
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

-- 6. Update void_purchase_v1: also clear remaining in_transit stock_moves append-only
CREATE OR REPLACE FUNCTION public.void_purchase_v1(p_business_id UUID, p_purchase_id UUID, p_reason TEXT DEFAULT NULL)
RETURNS jsonb AS $$
DECLARE
  v_p RECORD;
  v_main_rev_tx_id UUID;
  v_rec_rev_tx_id UUID;
  v_pay_rev_tx_id UUID;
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
  LOOP
    IF v_pay.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (p_business_id, current_date, 'VOID Pembayaran ' || v_p.purchase_number)
      RETURNING id INTO v_pay_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_pay_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_pay.transaction_id;

      UPDATE public.purchase_payments
      SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason, reversal_transaction_id = v_pay_rev_tx_id
      WHERE id = v_pay.id;
    END IF;
  END LOOP;

  -- Compensating negative stock_moves for main warehouse (append-only)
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
      p_business_id, v_sm.product_id, 'VOID-' || v_p.purchase_number, -v_sm.net_qty, v_sm.unit_cost,
      'adjustment', 'purchase', p_purchase_id, 'main', 'done', now()
    );
  END LOOP;

  -- Compensating transfer out of in_transit bucket for any unreceived quantity (append-only)
  FOR v_sm IN
    SELECT
      product_id,
      SUM(CASE WHEN type = 'receipt' THEN qty ELSE -qty END) AS net_in_transit,
      MAX(unit_cost) AS unit_cost
    FROM public.stock_moves
    WHERE business_id = p_business_id AND source_type = 'purchase' AND source_id = p_purchase_id AND bucket = 'in_transit' AND status = 'done'
    GROUP BY product_id
    HAVING SUM(CASE WHEN type = 'receipt' THEN qty ELSE -qty END) > 0
  LOOP
    INSERT INTO public.stock_moves (
      business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      p_business_id, v_sm.product_id, 'VOID-' || v_p.purchase_number, v_sm.net_in_transit, v_sm.unit_cost,
      'transfer', 'purchase', p_purchase_id, 'in_transit', 'done', now()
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


-- 7. Update update_purchase_transaction_v1 to also persist supplier_reference, payment_terms, notes & purchase_items
CREATE OR REPLACE FUNCTION public.update_purchase_transaction_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_id UUID;
  v_main_tx_id UUID;
  v_pay_tx_id UUID;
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
  v_purchase_id := (payload->>'id')::UUID;

  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  SELECT transaction_id INTO v_main_tx_id FROM public.purchases WHERE id = v_purchase_id AND business_id = v_business_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Purchase not found';
  END IF;

  PERFORM public._revert_purchase_wac_v1(v_business_id, v_purchase_id);
  DELETE FROM public.stock_moves WHERE source_type = 'purchase' AND source_id = v_purchase_id AND business_id = v_business_id;

  IF v_main_tx_id IS NOT NULL THEN
    UPDATE public.transactions
    SET date = (payload->>'date')::DATE, description = 'Pembelian: ' || (payload->>'purchase_number')
    WHERE id = v_main_tx_id;
    DELETE FROM public.journal_lines WHERE transaction_id = v_main_tx_id;
  ELSE
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (v_business_id, (payload->>'date')::DATE, 'Pembelian: ' || (payload->>'purchase_number'))
    RETURNING id INTO v_main_tx_id;
  END IF;

  FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    VALUES (v_main_tx_id, (v_jl->>'account_id')::UUID, (v_jl->>'debit')::NUMERIC, (v_jl->>'credit')::NUMERIC);
  END LOOP;

  UPDATE public.purchases SET
    transaction_id = v_main_tx_id,
    supplier_id = NULLIF(payload->>'supplier_id', '')::UUID,
    purchase_number = payload->>'purchase_number',
    supplier_reference = NULLIF(payload->>'supplier_reference', ''),
    payment_terms = COALESCE(NULLIF(payload->>'payment_terms', ''), 'custom'),
    notes = NULLIF(payload->>'notes', ''),
    date = (payload->>'date')::DATE,
    due_date = NULLIF(payload->>'due_date', '')::DATE,
    subtotal = (payload->>'subtotal')::NUMERIC,
    discount_amount = (payload->>'discount_amount')::NUMERIC,
    other_fees = (payload->>'other_fees')::NUMERIC,
    grand_total = (payload->>'grand_total')::NUMERIC,
    amount_paid = (payload->>'amount_paid')::NUMERIC,
    payment_status = payload->>'payment_status',
    items_json = payload->'items_json',
    attachment_url = NULLIF(payload->>'attachment_url', ''),
    tax_mode = COALESCE(NULLIF(payload->>'tax_mode', ''), 'exclusive'),
    tax_creditable = COALESCE((payload->>'tax_creditable')::BOOLEAN, true),
    tax_total = COALESCE((payload->>'tax_total')::NUMERIC, 0),
    tax_lines = COALESCE(payload->'tax_lines', '[]'::jsonb),
    updated_at = now()
  WHERE id = v_purchase_id AND business_id = v_business_id;

  DELETE FROM public.purchase_items WHERE purchase_id = v_purchase_id AND business_id = v_business_id;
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
      COALESCE(NULLIF(payload->>'purchase_number', ''), 'PO-' || substring(v_main_tx_id::text from 1 for 6)),
      (v_item->>'qty')::NUMERIC,
      CASE WHEN (v_item->>'qty')::NUMERIC > 0 THEN (v_item->>'net_cost')::NUMERIC / (v_item->>'qty')::NUMERIC ELSE 0 END,
      'receipt', 'purchase', v_purchase_id, 'main', 'done', v_move_timestamp
    );
  END LOOP;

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

  RETURN jsonb_build_object('success', true, 'purchase_id', v_purchase_id, 'transaction_id', v_main_tx_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 8. Idempotent COA backfill for 102200 (Persediaan Dalam Perjalanan) across existing businesses
INSERT INTO public.accounts (code, name, type, sub_type, business_id)
SELECT '102200', 'Persediaan Dalam Perjalanan', 'ASSET', 'current_assets', id
FROM public.businesses
ON CONFLICT (business_id, code) DO NOTHING;
