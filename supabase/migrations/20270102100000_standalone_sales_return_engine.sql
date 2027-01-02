-- ============================================================================
-- ShapeUp CRM — Standalone Sales Return / Credit Note Engine (Phase 1)
-- Date: 2027-01-02
--
-- Architecture:
--   - Unified Schema: reuses public.rma_requests & public.rma_items with
--     order_id = NULL and is_standalone = true (0% regression on order-linked RMAs).
--   - Dedicated Lean ACID RPCs:
--       1. public.create_standalone_return_v1(payload jsonb)
--       2. public.void_standalone_return_v1(payload jsonb)
--   - Hard PostgreSQL CHECK constraints (Make Illegal States Unrepresentable).
--   - Full Global Inventory Costing Engine sync (fn_costing_record_in / out,
--     p_qty_already_applied => true, canonical lock ordering anti-deadlock).
--   - Zero DELETE Policy (Append-Only Same-Date Reversal Void).
-- ============================================================================

-- 1. Backward-Compatible Schema Alterations (Metadata-Only in Postgres 11+)
ALTER TABLE public.rma_requests
  ALTER COLUMN order_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS is_standalone boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS external_reference_no text,
  ADD COLUMN IF NOT EXISTS void_reason text,
  ADD COLUMN IF NOT EXISTS voided_at timestamptz,
  ADD COLUMN IF NOT EXISTS voided_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS void_transaction_id uuid;

ALTER TABLE public.rma_requests
  DROP CONSTRAINT IF EXISTS chk_rma_requests_order_or_standalone;
ALTER TABLE public.rma_requests
  ADD CONSTRAINT chk_rma_requests_order_or_standalone
  CHECK (is_standalone = true OR order_id IS NOT NULL);

ALTER TABLE public.rma_requests
  DROP CONSTRAINT IF EXISTS chk_rma_standalone_no_guest_credit;
ALTER TABLE public.rma_requests
  ADD CONSTRAINT chk_rma_standalone_no_guest_credit
  CHECK (
    NOT (
      is_standalone = true
      AND settlement_method IN ('store_credit', 'apply_other_invoice')
      AND customer_id IS NULL
    )
  );

ALTER TABLE public.rma_requests
  DROP CONSTRAINT IF EXISTS chk_rma_standalone_non_negative_amounts;
ALTER TABLE public.rma_requests
  ADD CONSTRAINT chk_rma_standalone_non_negative_amounts
  CHECK (
    gross_return_amount >= 0
    AND restocking_fee >= 0
    AND net_credit_amount >= 0
  );

ALTER TABLE public.rma_items
  ALTER COLUMN order_id DROP NOT NULL,
  ALTER COLUMN order_item_ref DROP NOT NULL;

ALTER TABLE public.rma_items
  DROP CONSTRAINT IF EXISTS rma_items_disposition_check;
ALTER TABLE public.rma_items
  ADD CONSTRAINT rma_items_disposition_check
  CHECK (
    disposition IN (
      'pending',
      'restock',
      'quarantine',
      'writeoff',
      'rtv_vendor',
      'lost_in_transit',
      'no_return'
    )
  );

-- Guard against legacy DB schema drift on customer_store_credits & store_credit_ledger
ALTER TABLE public.customer_store_credits
  ADD COLUMN IF NOT EXISTS lifetime_issued numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lifetime_redeemed numeric NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'store_credit_ledger'
      AND column_name = 'order_id'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE public.store_credit_ledger ALTER COLUMN order_id DROP NOT NULL;
  END IF;
END $$;

-- Partial indexes for sub-5ms standalone lookup without bloating order-linked index
CREATE INDEX IF NOT EXISTS idx_rma_requests_biz_standalone
  ON public.rma_requests (business_id, created_at DESC)
  WHERE is_standalone = true;

CREATE INDEX IF NOT EXISTS idx_rma_requests_ext_ref
  ON public.rma_requests (business_id, external_reference_no)
  WHERE external_reference_no IS NOT NULL;

-- ============================================================================
-- 2. RPC: create_standalone_return_v1 (Single-Roundtrip ACID Executor)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.create_standalone_return_v1(payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_business uuid := (payload->>'business_id')::uuid;
  v_actor uuid := NULLIF(payload->>'actor_id', '')::uuid;
  v_idem text := NULLIF(payload->>'idempotency_key', '');
  v_hdr jsonb := COALESCE(payload->'header', '{}'::jsonb);
  v_rec_jr jsonb := payload->'recognition_journal';
  v_set_jr jsonb := payload->'settlement_journal';
  v_inv_jr jsonb := payload->'inventory_journal';
  v_alloc jsonb := payload->'cross_invoice_allocation';

  v_customer_id uuid := NULLIF(v_hdr->>'customer_id', '')::uuid;
  v_settlement_method text := NULLIF(v_hdr->>'settlement_method', '');
  v_is_guest boolean := COALESCE((v_hdr->>'is_guest')::boolean, false);
  v_period_date date := COALESCE(NULLIF(v_hdr->>'period_date', '')::date, CURRENT_DATE);
  v_tx_date timestamptz := COALESCE(NULLIF(v_hdr->>'transaction_date', '')::timestamptz, now());
  v_now timestamptz := now();
  v_zero_uuid uuid := '00000000-0000-0000-0000-000000000000'::uuid;

  v_existing record;
  v_seq int;
  v_rma_number text;
  v_rma_id uuid;
  v_item jsonb;
  v_item_id uuid;
  v_prod_id uuid;
  v_var_id uuid;
  v_qty numeric;
  v_unit_cost numeric;
  v_disp text;
  v_track_stock boolean;
  v_move_id uuid;

  v_debit numeric;
  v_credit numeric;
  v_rec_tx_id uuid := NULL;
  v_set_tx_id uuid := NULL;
  v_inv_tx_id uuid := NULL;

  v_sc_issued numeric := COALESCE((v_hdr->>'store_credit_issued')::numeric, 0);
  v_refund_paid numeric := COALESCE((v_hdr->>'refund_paid_amount')::numeric, 0);
  v_sc_balance numeric := NULL;

  v_target_order record;
  v_target_order_id uuid := NULL;
  v_alloc_amt numeric := 0;
  v_target_new_paid numeric := 0;
  v_target_pay_status text := NULL;
  v_has_costing_fn boolean := false;
BEGIN
  -- 1. Strict Multi-Tenant Guard (AGENTS.md Rule 14)
  IF v_actor IS NULL OR NOT (
    EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = v_business AND b.owner_id = v_actor)
    OR EXISTS (SELECT 1 FROM public.business_staff s WHERE s.business_id = v_business AND s.profile_id = v_actor)
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN: Akses ke unit bisnis ditolak' USING ERRCODE = '42501';
  END IF;

  IF v_idem IS NULL THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD: idempotency_key wajib diisi' USING ERRCODE = 'P0001';
  END IF;

  -- 2. Idempotency Guard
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

  -- 3. Upfront Balanced Journal Validation (before any write)
  IF v_rec_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_rec_jr->'lines', '[]'::jsonb)) > 0 THEN
    SELECT COALESCE(SUM(COALESCE(x.debit, 0)), 0), COALESCE(SUM(COALESCE(x.credit, 0)), 0)
    INTO v_debit, v_credit
    FROM jsonb_to_recordset(v_rec_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
    IF ABS(v_debit - v_credit) > 0.5 THEN
      RAISE EXCEPTION 'JOURNAL_UNBALANCED (Recognition): debit % <> kredit %', v_debit, v_credit USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF v_set_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_set_jr->'lines', '[]'::jsonb)) > 0 THEN
    SELECT COALESCE(SUM(COALESCE(x.debit, 0)), 0), COALESCE(SUM(COALESCE(x.credit, 0)), 0)
    INTO v_debit, v_credit
    FROM jsonb_to_recordset(v_set_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
    IF ABS(v_debit - v_credit) > 0.5 THEN
      RAISE EXCEPTION 'JOURNAL_UNBALANCED (Settlement): debit % <> kredit %', v_debit, v_credit USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF v_inv_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_inv_jr->'lines', '[]'::jsonb)) > 0 THEN
    SELECT COALESCE(SUM(COALESCE(x.debit, 0)), 0), COALESCE(SUM(COALESCE(x.credit, 0)), 0)
    INTO v_debit, v_credit
    FROM jsonb_to_recordset(v_inv_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
    IF ABS(v_debit - v_credit) > 0.5 THEN
      RAISE EXCEPTION 'JOURNAL_UNBALANCED (Inventory): debit % <> kredit %', v_debit, v_credit USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- 4. Atomic Sequential Numbering Upsert (CN-YYYYMMDD-XXXX)
  v_rma_number := NULLIF(v_hdr->>'rma_number', '');
  IF v_rma_number IS NULL THEN
    INSERT INTO public.business_counters (business_id, counter_type, period_date, last_val, created_at, updated_at)
    VALUES (v_business, 'standalone_rma', v_period_date, 1, v_now, v_now)
    ON CONFLICT (business_id, counter_type, period_date)
    DO UPDATE SET last_val = business_counters.last_val + 1, updated_at = v_now
    RETURNING last_val INTO v_seq;

    v_rma_number := 'CN-' || to_char(v_period_date, 'YYYYMMDD') || '-' || lpad(v_seq::text, 4, '0');
  END IF;

  -- 5. Insert Standalone RMA Header (order_id = NULL, is_standalone = true)
  INSERT INTO public.rma_requests (
    business_id, order_id, customer_id, rma_number, idempotency_key,
    channel, is_standalone, external_reference_no,
    fulfillment_stage, settlement_stage, settlement_method,
    reason_code, reason_note,
    gross_return_amount, restocking_fee, net_credit_amount,
    refund_paid_amount, credit_memo_amount, store_credit_issued,
    exchange_total, shortfall_collected, settlement_json,
    approved_by, approval_note, created_by, created_by_name,
    received_at, inspected_at, settled_at, created_at, updated_at
  ) VALUES (
    v_business, NULL, v_customer_id, v_rma_number, v_idem,
    COALESCE(NULLIF(v_hdr->>'channel', ''), 'Standalone'), true, NULLIF(v_hdr->>'external_reference_no', ''),
    COALESCE(NULLIF(v_hdr->>'fulfillment_stage', ''), 'inspected'),
    'settled',
    v_settlement_method,
    COALESCE(NULLIF(v_hdr->>'reason_code', ''), 'legacy_return'),
    v_hdr->>'reason_note',
    COALESCE((v_hdr->>'gross_return_amount')::numeric, 0),
    COALESCE((v_hdr->>'restocking_fee')::numeric, 0),
    COALESCE((v_hdr->>'net_credit_amount')::numeric, 0),
    v_refund_paid,
    0,
    v_sc_issued,
    0,
    0,
    COALESCE(v_hdr->'settlement_json', '{}'::jsonb),
    NULLIF(v_hdr->>'approved_by', '')::uuid,
    NULLIF(v_hdr->>'approval_note', ''),
    v_actor,
    NULLIF(v_hdr->>'created_by_name', ''),
    v_tx_date, v_tx_date, v_tx_date, v_tx_date, v_now
  )
  RETURNING id INTO v_rma_id;

  -- 6. Post Recognition Journal (Dr 401100 / Cr 202000 or Cr 101xxx for guest)
  IF v_rec_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_rec_jr->'lines', '[]'::jsonb)) > 0 THEN
    INSERT INTO public.transactions (business_id, order_id, date, description)
    VALUES (
      v_business,
      NULL,
      v_tx_date,
      replace(COALESCE(v_rec_jr->>'description', 'Retur Penjualan Mandiri ' || v_rma_number), '__RMA_NUMBER__', v_rma_number)
    )
    RETURNING id INTO v_rec_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_rec_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
    FROM jsonb_to_recordset(v_rec_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
  END IF;

  -- 7. Atomic Store Credit Sub-Ledger UPSERT (Registered Customers Only)
  IF NOT v_is_guest AND v_customer_id IS NOT NULL AND v_sc_issued > 0 THEN
    INSERT INTO public.customer_store_credits (
      business_id, customer_id, balance, lifetime_issued, lifetime_redeemed, updated_at
    ) VALUES (
      v_business, v_customer_id, v_sc_issued, v_sc_issued, 0, v_now
    )
    ON CONFLICT (business_id, customer_id)
    DO UPDATE SET
      balance = customer_store_credits.balance + EXCLUDED.balance,
      lifetime_issued = COALESCE(customer_store_credits.lifetime_issued, 0) + EXCLUDED.lifetime_issued,
      updated_at = v_now
    RETURNING balance INTO v_sc_balance;

    INSERT INTO public.store_credit_ledger (
      business_id, customer_id, entry_type, amount, balance_after,
      rma_id, order_id, description, created_by
    ) VALUES (
      v_business, v_customer_id, 'issued', v_sc_issued, v_sc_balance,
      v_rma_id, NULL, 'Saldo kredit dari Retur Mandiri ' || v_rma_number, v_actor
    );

    -- 7A. Cross-Invoice Allocation (apply_other_invoice)
    IF v_settlement_method = 'apply_other_invoice' AND v_alloc IS NOT NULL THEN
      v_target_order_id := NULLIF(v_alloc->>'target_order_id', '')::uuid;
      v_alloc_amt := COALESCE((v_alloc->>'amount')::numeric, 0);

      IF v_target_order_id IS NULL OR v_alloc_amt <= 0 THEN
        RAISE EXCEPTION 'INVALID_ALLOCATION: Nota tujuan dan nominal alokasi wajib valid' USING ERRCODE = 'P0001';
      END IF;

      SELECT id, order_number, status, grand_total, amount_paid, payment_status
      INTO v_target_order
      FROM public.orders
      WHERE id = v_target_order_id AND business_id = v_business
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'TARGET_ORDER_NOT_FOUND: Nota tujuan tidak ditemukan' USING ERRCODE = 'P0002';
      END IF;
      IF v_target_order.status = 'cancelled' THEN
        RAISE EXCEPTION 'TARGET_ORDER_CANCELLED: Nota tujuan sudah dibatalkan' USING ERRCODE = 'P0001';
      END IF;

      v_alloc_amt := LEAST(v_alloc_amt, v_sc_issued, GREATEST(0, COALESCE(v_target_order.grand_total, 0) - COALESCE(v_target_order.amount_paid, 0)));
      IF v_alloc_amt <= 0 THEN
        RAISE EXCEPTION 'TARGET_ORDER_ALREADY_PAID: Nota tujuan sudah lunas' USING ERRCODE = 'P0001';
      END IF;

      -- Deduct redeemed credit from customer_store_credits
      UPDATE public.customer_store_credits
      SET balance = GREATEST(0, balance - v_alloc_amt),
          lifetime_redeemed = COALESCE(lifetime_redeemed, 0) + v_alloc_amt,
          updated_at = v_now
      WHERE business_id = v_business AND customer_id = v_customer_id
      RETURNING balance INTO v_sc_balance;

      INSERT INTO public.store_credit_ledger (
        business_id, customer_id, entry_type, amount, balance_after,
        rma_id, order_id, description, created_by
      ) VALUES (
        v_business, v_customer_id, 'redeemed', -v_alloc_amt, v_sc_balance,
        v_rma_id, v_target_order_id,
        'Alokasi Saldo Kredit dari ' || v_rma_number || ' ke #' || v_target_order.order_number,
        v_actor
      );

      -- Post Allocation Journal FIRST so order_payments.transaction_id links cleanly (NO forbidden Cash Basis keywords!)
      IF v_set_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_set_jr->'lines', '[]'::jsonb)) > 0 THEN
        INSERT INTO public.transactions (business_id, order_id, date, description)
        VALUES (
          v_business,
          v_target_order_id,
          v_tx_date,
          replace(COALESCE(v_set_jr->>'description', 'Alokasi Saldo Kredit dari ' || v_rma_number), '__RMA_NUMBER__', v_rma_number)
        )
        RETURNING id INTO v_set_tx_id;

        INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
        SELECT
          v_set_tx_id,
          x.account_id,
          CASE WHEN COALESCE(x.debit, 0) > 0 THEN v_alloc_amt ELSE 0 END,
          CASE WHEN COALESCE(x.credit, 0) > 0 THEN v_alloc_amt ELSE 0 END
        FROM jsonb_to_recordset(v_set_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
      END IF;

      -- Insert order_payments on target invoice (1:1 production schema match)
      INSERT INTO public.order_payments (
        business_id, order_id, transaction_id, date, amount, payment_method,
        payment_method_account_id, cash_received, change_amount, reference_number,
        notes, payment_kind, rma_id
      ) VALUES (
        v_business,
        v_target_order_id,
        v_set_tx_id,
        v_period_date,
        v_alloc_amt,
        'Saldo Kredit Pelanggan',
        NULLIF(v_alloc->>'store_credit_account_id', '')::uuid,
        0,
        0,
        v_rma_number,
        'Alokasi Saldo Kredit dari ' || v_rma_number,
        'payment',
        v_rma_id
      );

      v_target_new_paid := COALESCE(v_target_order.amount_paid, 0) + v_alloc_amt;
      v_target_pay_status := CASE
        WHEN v_target_new_paid >= COALESCE(v_target_order.grand_total, 0) - 0.01 THEN 'paid'
        WHEN v_target_new_paid > 0.01 THEN 'partial'
        ELSE 'unpaid'
      END;

      UPDATE public.orders
      SET amount_paid = v_target_new_paid,
          payment_status = v_target_pay_status
      WHERE id = v_target_order_id AND business_id = v_business;

    -- 7B. Immediate Cash/Bank Refund for Registered Customer
    ELSIF v_settlement_method = 'refund' AND v_refund_paid > 0 THEN
      UPDATE public.customer_store_credits
      SET balance = GREATEST(0, balance - v_refund_paid),
          lifetime_redeemed = COALESCE(lifetime_redeemed, 0) + v_refund_paid,
          updated_at = v_now
      WHERE business_id = v_business AND customer_id = v_customer_id
      RETURNING balance INTO v_sc_balance;

      INSERT INTO public.store_credit_ledger (
        business_id, customer_id, entry_type, amount, balance_after,
        rma_id, order_id, description, created_by
      ) VALUES (
        v_business, v_customer_id, 'redeemed', -v_refund_paid, v_sc_balance,
        v_rma_id, NULL, 'Pencairan Saldo Kredit ' || v_rma_number, v_actor
      );

      IF v_set_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_set_jr->'lines', '[]'::jsonb)) > 0 THEN
        INSERT INTO public.transactions (business_id, order_id, date, description)
        VALUES (
          v_business,
          NULL,
          v_tx_date,
          replace(COALESCE(v_set_jr->>'description', 'Pencairan Saldo Kredit ' || v_rma_number), '__RMA_NUMBER__', v_rma_number)
        )
        RETURNING id INTO v_set_tx_id;

        INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
        SELECT v_set_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
        FROM jsonb_to_recordset(v_set_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
      END IF;
    END IF;
  END IF;

  -- Check once whether Global Costing Engine fn_costing_record_in exists
  SELECT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'fn_costing_record_in'
  ) INTO v_has_costing_fn;

  -- 8. Insert RMA Items & Physical Stock Moves in Canonical Lock Order (Anti-Deadlock)
  FOR v_item IN
    SELECT value
    FROM jsonb_array_elements(COALESCE(payload->'items', '[]'::jsonb)) AS t(value)
    ORDER BY (value->>'product_id') ASC NULLS LAST,
             COALESCE(NULLIF(value->>'variant_id', ''), '00000000-0000-0000-0000-000000000000') ASC
  LOOP
    v_prod_id := NULLIF(v_item->>'product_id', '')::uuid;
    v_var_id := NULLIF(v_item->>'variant_id', '')::uuid;
    v_qty := COALESCE((v_item->>'qty')::numeric, 0);
    v_unit_cost := COALESCE((v_item->>'unit_cost')::numeric, 0);
    v_disp := COALESCE(NULLIF(v_item->>'disposition', ''), 'restock');
    v_track_stock := COALESCE((v_item->>'track_stock')::boolean, false);
    v_move_id := NULL;

    INSERT INTO public.rma_items (
      rma_id, business_id, order_id, order_item_ref,
      product_id, variant_id, name, variant_name, sku,
      qty, unit_net_price, line_refund, unit_cost,
      track_stock, disposition, created_at
    ) VALUES (
      v_rma_id, v_business, NULL, NULL,
      v_prod_id, v_var_id,
      COALESCE(v_item->>'name', 'Produk'),
      NULLIF(v_item->>'variant_name', ''),
      NULLIF(v_item->>'sku', ''),
      v_qty,
      COALESCE((v_item->>'unit_net_price')::numeric, 0),
      COALESCE((v_item->>'line_refund')::numeric, 0),
      v_unit_cost,
      v_track_stock,
      v_disp,
      v_now
    )
    RETURNING id INTO v_item_id;

    -- Physical Stock Movement (source_id = v_item_id prevents uq_stock_moves collision across variants/dispositions!)
    IF v_track_stock AND v_prod_id IS NOT NULL AND v_qty > 0 THEN
      IF v_disp = 'restock' THEN
        INSERT INTO public.stock_moves (
          business_id, product_id, variant_id, qty, type, status, bucket,
          source_type, source_id, reference, unit_cost, created_at
        ) VALUES (
          v_business, v_prod_id, v_var_id, v_qty, 'receipt', 'done', 'main',
          'rma_receive', v_item_id, v_rma_number, v_unit_cost, v_tx_date
        )
        RETURNING id INTO v_move_id;

        UPDATE public.rma_items SET resolution_move_id = v_move_id WHERE id = v_item_id;

        -- Sync Global Inventory Costing Engine (AVERAGE / FIFO / LIFO) with p_qty_already_applied => true
        IF v_has_costing_fn THEN
          PERFORM public.fn_costing_record_in(
            p_business_id => v_business,
            p_product_id => v_prod_id,
            p_variant_id => v_var_id,
            p_qty => v_qty,
            p_unit_cost => v_unit_cost,
            p_source_type => 'rma_receive',
            p_source_id => v_rma_id,
            p_stock_move_id => v_move_id,
            p_reference => v_rma_number,
            p_received_at => v_tx_date,
            p_qty_already_applied => true
          );
        END IF;

      ELSIF v_disp = 'quarantine' THEN
        -- Isolated in quarantine (102100); NO costing layer created until QC accepts into main!
        INSERT INTO public.stock_moves (
          business_id, product_id, variant_id, qty, type, status, bucket,
          source_type, source_id, reference, unit_cost, created_at
        ) VALUES (
          v_business, v_prod_id, v_var_id, v_qty, 'receipt', 'done', 'quarantine',
          'rma_receipt', v_item_id, v_rma_number, v_unit_cost, v_tx_date
        )
        RETURNING id INTO v_move_id;

        UPDATE public.rma_items SET quarantine_move_id = v_move_id WHERE id = v_item_id;
      END IF;
      -- 'writeoff' & 'no_return': intentionally 0 stock_moves in main!
    END IF;
  END LOOP;

  -- 9. Post Inventory & COGS Journal
  IF v_inv_jr IS NOT NULL AND jsonb_array_length(COALESCE(v_inv_jr->'lines', '[]'::jsonb)) > 0 THEN
    INSERT INTO public.transactions (business_id, order_id, date, description)
    VALUES (
      v_business,
      NULL,
      v_tx_date,
      replace(COALESCE(v_inv_jr->>'description', 'Pemulihan Persediaan Retur Mandiri ' || v_rma_number), '__RMA_NUMBER__', v_rma_number)
    )
    RETURNING id INTO v_inv_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_inv_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
    FROM jsonb_to_recordset(v_inv_jr->'lines') AS x(account_id uuid, debit numeric, credit numeric);
  END IF;

  -- 10. Link Transaction IDs back to Header
  UPDATE public.rma_requests
  SET settlement_transaction_id = v_rec_tx_id,
      receipt_transaction_id = v_set_tx_id,
      disposition_transaction_id = v_inv_tx_id,
      updated_at = v_now
  WHERE id = v_rma_id;

  RETURN jsonb_build_object(
    'success', true,
    'idempotent', false,
    'rma_id', v_rma_id,
    'rma_number', v_rma_number,
    'recognition_transaction_id', v_rec_tx_id,
    'settlement_transaction_id', v_set_tx_id,
    'inventory_transaction_id', v_inv_tx_id,
    'store_credit_balance', v_sc_balance,
    'allocated_amount', v_alloc_amt,
    'allocated_target_order_id', v_target_order_id
  );
END;
$$;

-- ============================================================================
-- 3. RPC: void_standalone_return_v1 (Append-Only Same-Date Reversal Void)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.void_standalone_return_v1(payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_business uuid := (payload->>'business_id')::uuid;
  v_actor uuid := NULLIF(payload->>'actor_id', '')::uuid;
  v_rma_id uuid := (payload->>'rma_id')::uuid;
  v_reason text := trim(COALESCE(payload->>'void_reason', ''));
  v_now timestamptz := now();
  v_zero_uuid uuid := '00000000-0000-0000-0000-000000000000'::uuid;

  -- Explicit %ROWTYPE prevents SQLSTATE 55000 ("record v_rma is not assigned yet")
  v_rma public.rma_requests%ROWTYPE;
  v_sc_bal numeric;
  v_tx_id uuid;
  v_rev_tx_id uuid := NULL;
  v_orig_tx record;
  v_item_row record;
  v_void_move_id uuid;
  v_has_costing_out boolean := false;
BEGIN
  -- 1. Strict Multi-Tenant Guard
  IF v_actor IS NULL OR NOT (
    EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = v_business AND b.owner_id = v_actor)
    OR EXISTS (SELECT 1 FROM public.business_staff s WHERE s.business_id = v_business AND s.profile_id = v_actor)
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN: Akses ke unit bisnis ditolak' USING ERRCODE = '42501';
  END IF;

  IF length(v_reason) < 5 THEN
    RAISE EXCEPTION 'INVALID_VOID_REASON: Alasan pembatalan wajib minimal 5 karakter' USING ERRCODE = 'P0001';
  END IF;

  -- 2. Lock Standalone RMA Header
  SELECT * INTO v_rma
  FROM public.rma_requests
  WHERE id = v_rma_id AND business_id = v_business AND is_standalone = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RMA_NOT_FOUND: Dokumen Retur Mandiri tidak ditemukan' USING ERRCODE = 'P0002';
  END IF;

  -- Nested IF guard (idempotent)
  IF v_rma.fulfillment_stage = 'cancelled' THEN
    RETURN jsonb_build_object(
      'success', true,
      'idempotent', true,
      'rma_id', v_rma.id,
      'rma_number', v_rma.rma_number
    );
  END IF;

  -- 3. Guard against Voiding Allocated or Already-Spent Store Credit
  IF v_rma.settlement_method = 'apply_other_invoice' THEN
    RAISE EXCEPTION 'VOID_ALLOCATED_NOT_SUPPORTED: Retur ini sudah dialokasikan ke piutang nota lain. Batalkan pembayaran alokasi di nota tujuan terlebih dahulu.' USING ERRCODE = 'P0001';
  END IF;

  IF v_rma.settlement_method = 'store_credit' AND v_rma.customer_id IS NOT NULL AND COALESCE(v_rma.store_credit_issued, 0) > 0 THEN
    SELECT balance INTO v_sc_bal
    FROM public.customer_store_credits
    WHERE business_id = v_business AND customer_id = v_rma.customer_id
    FOR UPDATE;

    IF COALESCE(v_sc_bal, 0) < v_rma.store_credit_issued - 0.01 THEN
      RAISE EXCEPTION 'CREDIT_ALREADY_USED: Saldo kredit dari retur ini sudah sebagian/seluruhnya digunakan oleh pelanggan.' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.customer_store_credits
    SET balance = GREATEST(0, balance - v_rma.store_credit_issued),
        updated_at = v_now
    WHERE business_id = v_business AND customer_id = v_rma.customer_id
    RETURNING balance INTO v_sc_bal;

    INSERT INTO public.store_credit_ledger (
      business_id, customer_id, entry_type, amount, balance_after,
      rma_id, order_id, description, created_by
    ) VALUES (
      v_business, v_rma.customer_id, 'reversed', -v_rma.store_credit_issued, v_sc_bal,
      v_rma.id, NULL, 'Void Retur Mandiri ' || v_rma.rma_number || ' (' || v_reason || ')', v_actor
    );
  END IF;

  -- 4. Post Same-Date Reversal Journals for all linked transactions
  FOR v_tx_id IN
    SELECT DISTINCT tx_id
    FROM unnest(ARRAY[
      v_rma.settlement_transaction_id,
      v_rma.receipt_transaction_id,
      v_rma.disposition_transaction_id
    ]) AS tx_id
    WHERE tx_id IS NOT NULL
  LOOP
    SELECT id, date, description, order_id INTO v_orig_tx
    FROM public.transactions
    WHERE id = v_tx_id AND business_id = v_business;

    IF FOUND THEN
      INSERT INTO public.transactions (business_id, order_id, date, description)
      VALUES (
        v_business,
        v_orig_tx.order_id,
        v_orig_tx.date,
        '[VOID] ' || v_orig_tx.description || ' — Alasan: ' || v_reason
      )
      RETURNING id INTO v_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_orig_tx.id;
    END IF;
  END LOOP;

  -- 5. Reverse Physical Stock Moves in Canonical Lock Order
  SELECT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'fn_costing_record_out'
  ) INTO v_has_costing_out;

  FOR v_item_row IN
    SELECT *
    FROM public.rma_items
    WHERE rma_id = v_rma.id AND business_id = v_business
    ORDER BY product_id ASC NULLS LAST,
             COALESCE(variant_id, v_zero_uuid) ASC
  LOOP
    IF v_item_row.track_stock AND v_item_row.product_id IS NOT NULL AND v_item_row.qty > 0 THEN
      IF v_item_row.disposition = 'restock' THEN
        INSERT INTO public.stock_moves (
          business_id, product_id, variant_id, qty, type, status, bucket,
          source_type, source_id, reference, unit_cost, created_at
        ) VALUES (
          v_business, v_item_row.product_id, v_item_row.variant_id, v_item_row.qty,
          'delivery', 'done', 'main',
          'rma_void', v_item_row.id, 'VOID-' || v_rma.rma_number, v_item_row.unit_cost, v_now
        )
        RETURNING id INTO v_void_move_id;

        IF v_has_costing_out THEN
          PERFORM public.fn_costing_record_out(
            p_business_id => v_business,
            p_product_id => v_item_row.product_id,
            p_variant_id => v_item_row.variant_id,
            p_qty => v_item_row.qty,
            p_source_type => 'rma_void',
            p_source_id => v_rma.id,
            p_stock_move_id => v_void_move_id,
            p_reference => 'VOID-' || v_rma.rma_number,
            p_consumed_at => v_now,
            p_preferred_source_id => v_rma.id
          );
        END IF;

      ELSIF v_item_row.disposition = 'quarantine' THEN
        IF v_item_row.quarantine_move_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.stock_moves sm
          WHERE sm.business_id = v_business
            AND sm.bucket = 'quarantine'
            AND sm.source_id = v_item_row.quarantine_move_id
            AND sm.status != 'cancelled'
        ) THEN
          RAISE EXCEPTION 'QUARANTINE_ALREADY_RESOLVED: Barang karantina pada retur ini sudah diproses QC di gudang sehingga tidak dapat di-void.' USING ERRCODE = 'P0001';
        END IF;

        INSERT INTO public.stock_moves (
          business_id, product_id, variant_id, qty, type, status, bucket,
          origin_location_id, source_type, source_id, reference, unit_cost, created_at
        ) VALUES (
          v_business, v_item_row.product_id, v_item_row.variant_id, v_item_row.qty,
          'adjustment', 'done', 'quarantine',
          v_zero_uuid, 'order_return_loss', COALESCE(v_item_row.quarantine_move_id, v_item_row.id),
          'VOID-' || v_rma.rma_number, v_item_row.unit_cost, v_now
        );
      END IF;
    END IF;
  END LOOP;

  -- 6. Mark Header Cancelled (Zero DELETE)
  UPDATE public.rma_requests
  SET fulfillment_stage = 'cancelled',
      settlement_stage = 'not_applicable',
      void_reason = v_reason,
      voided_at = v_now,
      voided_by = v_actor,
      void_transaction_id = v_rev_tx_id,
      updated_at = v_now
  WHERE id = v_rma.id;

  RETURN jsonb_build_object(
    'success', true,
    'idempotent', false,
    'rma_id', v_rma.id,
    'rma_number', v_rma.rma_number,
    'void_transaction_id', v_rev_tx_id
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_standalone_return_v1(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.void_standalone_return_v1(jsonb) TO authenticated, service_role;
