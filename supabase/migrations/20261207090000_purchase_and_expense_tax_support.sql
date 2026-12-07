-- Migration: 20261207090000_purchase_and_expense_tax_support.sql
-- Description:
--   1. Add optional backward-compatible tax columns to public.purchases and public.expenses.
--   2. Update create_purchase_transaction_v1 & update_purchase_transaction_v1 to store tax metadata atomically.
--   3. Update create_expense_transaction_v1 & update_expense_transaction_v1 to store tax metadata atomically
--      and ensure update_expense_transaction_v1 inserts initial expense_payments when transitioning to paid/partial.
--   4. Harden get_cash_flow_summary:
--      - Fix ops_suppliers_q multi-debit fan-out via LATERAL LIMIT 1 so purchases with PPN Masukan never double-count cash flow.
--      - Fix inv_outflows_q so CAPEX expenses paid via expense_payments (including with PPN/PPh) reconcile 100% with cash change.

-- 1. Backward-compatible tax columns on purchases
ALTER TABLE public.purchases
  ADD COLUMN IF NOT EXISTS tax_mode TEXT NOT NULL DEFAULT 'exclusive',
  ADD COLUMN IF NOT EXISTS tax_creditable BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS tax_total NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_lines JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. Backward-compatible tax columns on expenses
ALTER TABLE public.expenses
  ADD COLUMN IF NOT EXISTS subtotal NUMERIC NULL,
  ADD COLUMN IF NOT EXISTS tax_mode TEXT NOT NULL DEFAULT 'exclusive',
  ADD COLUMN IF NOT EXISTS tax_creditable BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS tax_total NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_lines JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 3. Update create_purchase_transaction_v1 (preserving Tenant Guard & WAC logic)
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
BEGIN
  v_business_id := (payload->>'business_id')::UUID;

  -- Tenant Ownership / Staff Guard (Rule 14)
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  -- 1. Create Purchase Transaction
  INSERT INTO public.transactions (business_id, date, description)
  VALUES (v_business_id, (payload->>'date')::DATE, 'Pembelian: ' || (payload->>'purchase_number'))
  RETURNING id INTO v_purchase_tx_id;

  -- 2. Insert Purchase Journal Lines
  FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    VALUES (v_purchase_tx_id, (v_jl->>'account_id')::UUID, (v_jl->>'debit')::NUMERIC, (v_jl->>'credit')::NUMERIC);
  END LOOP;

  -- 3. Create Purchase Record
  INSERT INTO public.purchases (
    business_id, transaction_id, supplier_id, purchase_number, date, due_date,
    subtotal, discount_amount, other_fees, grand_total, amount_paid, payment_status,
    items_json, attachment_url,
    tax_mode, tax_creditable, tax_total, tax_lines
  ) VALUES (
    v_business_id, v_purchase_tx_id,
    NULLIF(payload->>'supplier_id', '')::UUID,
    payload->>'purchase_number',
    (payload->>'date')::DATE,
    NULLIF(payload->>'due_date', '')::DATE,
    (payload->>'subtotal')::NUMERIC,
    (payload->>'discount_amount')::NUMERIC,
    (payload->>'other_fees')::NUMERIC,
    (payload->>'grand_total')::NUMERIC,
    (payload->>'amount_paid')::NUMERIC,
    payload->>'payment_status',
    payload->'items_json',
    NULLIF(payload->>'attachment_url', ''),
    COALESCE(NULLIF(payload->>'tax_mode', ''), 'exclusive'),
    COALESCE((payload->>'tax_creditable')::BOOLEAN, true),
    COALESCE((payload->>'tax_total')::NUMERIC, 0),
    COALESCE(payload->'tax_lines', '[]'::jsonb)
  ) RETURNING id INTO v_purchase_id;

  -- 4. Stock & WAC (Physical Items)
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
      business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, status, created_at
    ) VALUES (
      v_business_id,
      (v_item->>'product_id')::UUID,
      COALESCE(NULLIF(payload->>'purchase_number', ''), 'PO-' || substring(v_purchase_tx_id::text from 1 for 6)),
      (v_item->>'qty')::NUMERIC,
      CASE WHEN (v_item->>'qty')::NUMERIC > 0 THEN (v_item->>'net_cost')::NUMERIC / (v_item->>'qty')::NUMERIC ELSE 0 END,
      'receipt', 'purchase', v_purchase_id, 'done', v_move_timestamp
    );
  END LOOP;

  -- 5. Payment Handling (if any)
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
      business_id, purchase_id, transaction_id, date, amount, payment_method_account_id, notes, attachment_url
    ) VALUES (
      v_business_id, v_purchase_id, v_pay_tx_id, (payload->>'date')::DATE,
      (payload->>'amount_paid')::NUMERIC,
      NULLIF(payload->>'payment_method_account_id', '')::UUID,
      'Uang Muka / Pembayaran Awal',
      NULLIF(payload->>'attachment_url', '')
    );
  END IF;

  RETURN jsonb_build_object('success', true, 'purchase_id', v_purchase_id, 'transaction_id', v_purchase_tx_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 4. Update update_purchase_transaction_v1 (preserving WAC reversal & Tenant Guard)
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
BEGIN
  v_business_id := (payload->>'business_id')::UUID;
  v_purchase_id := (payload->>'id')::UUID;

  -- Tenant Ownership / Staff Guard (Rule 14)
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  -- 1. Check existing purchase
  SELECT transaction_id INTO v_main_tx_id FROM public.purchases WHERE id = v_purchase_id AND business_id = v_business_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Purchase not found';
  END IF;

  -- 2a. Revert WAC contribution from the old purchase's stock_moves BEFORE deleting them
  PERFORM public._revert_purchase_wac_v1(v_business_id, v_purchase_id);

  -- 2b. Delete old stock moves (trg_sync_product_stock_from_moves reverts products.stock_quantity)
  DELETE FROM public.stock_moves WHERE source_type = 'purchase' AND source_id = v_purchase_id AND business_id = v_business_id;

  -- 3. Update or Create Main Transaction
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

  -- Insert new journal lines
  FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    VALUES (v_main_tx_id, (v_jl->>'account_id')::UUID, (v_jl->>'debit')::NUMERIC, (v_jl->>'credit')::NUMERIC);
  END LOOP;

  -- 4. Update Purchase Record
  UPDATE public.purchases SET
    transaction_id = v_main_tx_id,
    supplier_id = NULLIF(payload->>'supplier_id', '')::UUID,
    purchase_number = payload->>'purchase_number',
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
    tax_lines = COALESCE(payload->'tax_lines', '[]'::jsonb)
  WHERE id = v_purchase_id AND business_id = v_business_id;

  -- 5. Stock & WAC (Physical Items — computed cleanly on top of reverted stock & cost_price)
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
      business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, status, created_at
    ) VALUES (
      v_business_id,
      (v_item->>'product_id')::UUID,
      COALESCE(NULLIF(payload->>'purchase_number', ''), 'PO-' || substring(v_main_tx_id::text from 1 for 6)),
      (v_item->>'qty')::NUMERIC,
      CASE WHEN (v_item->>'qty')::NUMERIC > 0 THEN (v_item->>'net_cost')::NUMERIC / (v_item->>'qty')::NUMERIC ELSE 0 END,
      'receipt', 'purchase', v_purchase_id, 'done', v_move_timestamp
    );
  END LOOP;

  -- 6. Initial Payment (If applicable during edit)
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
      business_id, purchase_id, transaction_id, date, amount, payment_method_account_id, notes, attachment_url
    ) VALUES (
      v_business_id, v_purchase_id, v_pay_tx_id, (payload->>'date')::DATE,
      (payload->>'amount_paid')::NUMERIC,
      NULLIF(payload->>'payment_method_account_id', '')::UUID,
      'Uang Muka / Pembayaran Awal',
      NULLIF(payload->>'attachment_url', '')
    );
  END IF;

  RETURN jsonb_build_object('success', true, 'purchase_id', v_purchase_id, 'transaction_id', v_main_tx_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 5. Update create_expense_transaction_v1 (with backward-compatible tax columns)
CREATE OR REPLACE FUNCTION public.create_expense_transaction_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_tx_id UUID;
  v_expense_id UUID;
  v_amount_paid NUMERIC;
  v_jl jsonb;
  v_expense_row jsonb;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;

  -- Tenant Ownership / Staff Guard (Rule 14)
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  -- 1. Create Ledger Transaction
  INSERT INTO public.transactions (business_id, date, description)
  VALUES (
    v_business_id,
    (payload->>'tx_date')::TIMESTAMPTZ,
    payload->>'tx_description'
  )
  RETURNING id INTO v_tx_id;

  -- 2. Insert Balancing Journal Lines
  FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    VALUES (
      v_tx_id,
      (v_jl->>'account_id')::UUID,
      (v_jl->>'debit')::NUMERIC,
      (v_jl->>'credit')::NUMERIC
    );
  END LOOP;

  -- 3. Insert Expense Record
  v_amount_paid := COALESCE((payload->>'amount_paid')::NUMERIC, 0);

  INSERT INTO public.expenses (
    business_id,
    transaction_id,
    category_account_id,
    payment_account_id,
    amount,
    date,
    description,
    vendor_name,
    attachment_url,
    payment_status,
    due_date,
    amount_paid,
    outstanding_amount,
    subtotal,
    tax_mode,
    tax_creditable,
    tax_total,
    tax_lines
  ) VALUES (
    v_business_id,
    v_tx_id,
    (payload->>'category_account_id')::UUID,
    (payload->>'payment_account_id')::UUID,
    (payload->>'amount')::NUMERIC,
    (payload->>'date')::DATE,
    NULLIF(payload->>'description', ''),
    NULLIF(payload->>'vendor_name', ''),
    NULLIF(payload->>'attachment_url', ''),
    payload->>'payment_status',
    NULLIF(payload->>'due_date', '')::DATE,
    v_amount_paid,
    COALESCE((payload->>'outstanding_amount')::NUMERIC, 0),
    COALESCE((payload->>'subtotal')::NUMERIC, (payload->>'amount')::NUMERIC),
    COALESCE(NULLIF(payload->>'tax_mode', ''), 'exclusive'),
    COALESCE((payload->>'tax_creditable')::BOOLEAN, true),
    COALESCE((payload->>'tax_total')::NUMERIC, 0),
    COALESCE(payload->'tax_lines', '[]'::jsonb)
  )
  RETURNING id, to_jsonb(expenses.*) INTO v_expense_id, v_expense_row;

  -- 4. Record Initial Payment Log if amount_paid > 0
  IF v_amount_paid > 0 THEN
    INSERT INTO public.expense_payments (
      business_id,
      expense_id,
      transaction_id,
      date,
      amount,
      payment_method_account_id,
      notes
    ) VALUES (
      v_business_id,
      v_expense_id,
      v_tx_id,
      (payload->>'date')::DATE,
      v_amount_paid,
      NULLIF(payload->>'payment_method_account_id', '')::UUID,
      CASE
        WHEN payload->>'payment_status' = 'paid' THEN 'Pembayaran Lunas Saat Pengeluaran Dibuat'
        ELSE 'Uang Muka / DP'
      END
    );
  END IF;

  RETURN v_expense_row;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 6. Update update_expense_transaction_v1 (with tax columns + initial payment log parity)
CREATE OR REPLACE FUNCTION public.update_expense_transaction_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_expense_id UUID;
  v_tx_id UUID;
  v_old_status TEXT;
  v_amount_paid NUMERIC;
  v_jl jsonb;
  v_expense_row jsonb;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;
  v_expense_id := (payload->>'expense_id')::UUID;

  -- Tenant Ownership / Staff Guard (Rule 14)
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  -- 1. Lock & Fetch Existing Expense
  SELECT transaction_id, payment_status
  INTO v_tx_id, v_old_status
  FROM public.expenses
  WHERE id = v_expense_id AND business_id = v_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'EXPENSE_NOT_FOUND';
  END IF;

  IF v_old_status = 'paid' THEN
    RAISE EXCEPTION 'EXPENSE_ALREADY_PAID';
  END IF;

  IF EXISTS (SELECT 1 FROM public.expense_payments WHERE expense_id = v_expense_id) THEN
    RAISE EXCEPTION 'EXPENSE_HAS_PAYMENTS';
  END IF;

  -- 2. Create or Update Ledger Transaction
  IF v_tx_id IS NULL THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (
      v_business_id,
      (payload->>'tx_date')::TIMESTAMPTZ,
      payload->>'tx_description'
    )
    RETURNING id INTO v_tx_id;
  ELSE
    UPDATE public.transactions
    SET
      date = (payload->>'tx_date')::TIMESTAMPTZ,
      description = payload->>'tx_description'
    WHERE id = v_tx_id AND business_id = v_business_id;

    DELETE FROM public.journal_lines WHERE transaction_id = v_tx_id;
  END IF;

  -- 3. Insert Rebuilt Balancing Journal Lines
  FOR v_jl IN SELECT * FROM jsonb_array_elements(payload->'journal_lines') LOOP
    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    VALUES (
      v_tx_id,
      (v_jl->>'account_id')::UUID,
      (v_jl->>'debit')::NUMERIC,
      (v_jl->>'credit')::NUMERIC
    );
  END LOOP;

  -- 4. Update Expense Record
  v_amount_paid := COALESCE((payload->>'amount_paid')::NUMERIC, 0);

  UPDATE public.expenses
  SET
    transaction_id = v_tx_id,
    category_account_id = (payload->>'category_account_id')::UUID,
    payment_account_id = (payload->>'payment_account_id')::UUID,
    amount = (payload->>'amount')::NUMERIC,
    date = (payload->>'date')::DATE,
    description = NULLIF(payload->>'description', ''),
    vendor_name = NULLIF(payload->>'vendor_name', ''),
    attachment_url = NULLIF(payload->>'attachment_url', ''),
    payment_status = payload->>'payment_status',
    due_date = NULLIF(payload->>'due_date', '')::DATE,
    amount_paid = v_amount_paid,
    outstanding_amount = COALESCE((payload->>'outstanding_amount')::NUMERIC, 0),
    subtotal = COALESCE((payload->>'subtotal')::NUMERIC, (payload->>'amount')::NUMERIC),
    tax_mode = COALESCE(NULLIF(payload->>'tax_mode', ''), 'exclusive'),
    tax_creditable = COALESCE((payload->>'tax_creditable')::BOOLEAN, true),
    tax_total = COALESCE((payload->>'tax_total')::NUMERIC, 0),
    tax_lines = COALESCE(payload->'tax_lines', '[]'::jsonb),
    updated_at = now()
  WHERE id = v_expense_id AND business_id = v_business_id
  RETURNING to_jsonb(expenses.*) INTO v_expense_row;

  -- 5. Sync Initial Payment Log if transitioning from unpaid to paid/partial
  IF v_amount_paid > 0 THEN
    INSERT INTO public.expense_payments (
      business_id,
      expense_id,
      transaction_id,
      date,
      amount,
      payment_method_account_id,
      notes
    ) VALUES (
      v_business_id,
      v_expense_id,
      v_tx_id,
      (payload->>'date')::DATE,
      v_amount_paid,
      NULLIF(payload->>'payment_method_account_id', '')::UUID,
      CASE
        WHEN payload->>'payment_status' = 'paid' THEN 'Pembayaran Lunas Saat Pengeluaran Diperbarui'
        ELSE 'Uang Muka / DP'
      END
    );
  END IF;

  RETURN v_expense_row;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 7. Update get_cash_flow_summary RPC:
--    - Fix ops_suppliers_q multi-debit fan-out with LEFT JOIN LATERAL LIMIT 1
--    - Fix inv_outflows_q to reconcile CAPEX expense_payments cleanly
CREATE OR REPLACE FUNCTION public.get_cash_flow_summary(
    p_business_id uuid,
    p_start_date timestamptz,
    p_end_date timestamptz
)
RETURNS json
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_starting_cash numeric := 0;
    v_ending_cash numeric := 0;
    v_cash_account_ids uuid[];
    v_default_salary_account_id uuid;
    v_default_cogs_account_id uuid;
    v_default_payable_account_id uuid;
    v_ops_inflows json;
    v_ops_outflows_suppliers json;
    v_ops_outflows_expenses json;
    v_ops_outflows_taxes json;
    v_inv_outflows json;
    v_fin_flows json;
BEGIN
    -- Multi-Tenant Security Guard Clause (AGENTS.md Rule #14)
    IF COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND current_user NOT IN ('postgres', 'service_role') THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.businesses
            WHERE id = p_business_id AND owner_id = auth.uid()
            UNION
            SELECT 1 FROM public.business_staff
            WHERE business_id = p_business_id AND profile_id = auth.uid()
        ) THEN
            RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki akses ke unit bisnis ini.';
        END IF;
    END IF;

    -- Identify Cash & Bank accounts based on COA sub_type = 'bank_cash' or fallback code/name
    SELECT array_agg(id) INTO v_cash_account_ids
    FROM public.accounts
    WHERE business_id = p_business_id
      AND type = 'ASSET'
      AND (
        sub_type = 'bank_cash' OR
        (sub_type IS NULL AND (
          code LIKE '101%' OR 
          code LIKE '1100%' OR
          LOWER(name) LIKE '%kas%' OR
          LOWER(name) LIKE '%bank%' OR
          LOWER(name) LIKE '%qris%'
        ))
      );

    IF v_cash_account_ids IS NULL OR array_length(v_cash_account_ids, 1) IS NULL THEN
        RETURN json_build_object(
            'starting_cash', 0,
            'ending_cash', 0,
            'net_change', 0,
            'ops_inflows', '[]'::json,
            'ops_outflows_suppliers', '[]'::json,
            'ops_outflows_expenses', '[]'::json,
            'ops_outflows_taxes', '[]'::json,
            'inv_outflows', '[]'::json,
            'fin_flows', '[]'::json
        );
    END IF;

    -- Resolve fallback accounts once per invocation
    SELECT id INTO v_default_salary_account_id
    FROM public.accounts
    WHERE business_id = p_business_id
      AND (code = '503300' OR code = '503100' OR LOWER(name) LIKE '%gaji%')
    ORDER BY code ASC
    LIMIT 1;

    SELECT id INTO v_default_cogs_account_id
    FROM public.accounts
    WHERE business_id = p_business_id
      AND code = '501000'
    LIMIT 1;

    SELECT id INTO v_default_payable_account_id
    FROM public.accounts
    WHERE business_id = p_business_id
      AND code = '201000'
    LIMIT 1;

    -- Single-Pass Starting & Ending Cash Balance Aggregation
    SELECT
        COALESCE(SUM(jl.debit - jl.credit) FILTER (WHERE t.date < p_start_date), 0),
        COALESCE(SUM(jl.debit - jl.credit), 0)
    INTO v_starting_cash, v_ending_cash
    FROM public.transactions t
    JOIN public.journal_lines jl ON jl.transaction_id = t.id
    WHERE t.business_id = p_business_id
      AND t.date <= p_end_date
      AND jl.account_id = ANY(v_cash_account_ids);

    -- Single-Pass CTE Materialization for Period Cash Flows
    WITH period_cash_txs AS MATERIALIZED (
        SELECT DISTINCT
            t.id AS transaction_id,
            (
                EXISTS (SELECT 1 FROM public.expense_payments ep WHERE ep.transaction_id = t.id)
                OR EXISTS (SELECT 1 FROM public.purchase_payments pp WHERE pp.transaction_id = t.id)
                OR EXISTS (
                    SELECT 1 FROM public.salary_payments sp
                    WHERE sp.transaction_id = t.id OR sp.reversal_transaction_id = t.id
                )
            ) AS is_subledger_payment
        FROM public.transactions t
        JOIN public.journal_lines jl_cash ON jl_cash.transaction_id = t.id
        WHERE t.business_id = p_business_id
          AND t.date >= p_start_date
          AND t.date <= p_end_date
          AND jl_cash.account_id = ANY(v_cash_account_ids)
    ),
    counter_lines AS MATERIALIZED (
        SELECT
            jl.account_id,
            jl.debit,
            jl.credit,
            pct.is_subledger_payment
        FROM period_cash_txs pct
        JOIN public.journal_lines jl ON jl.transaction_id = pct.transaction_id
        WHERE NOT (jl.account_id = ANY(v_cash_account_ids))
    ),
    ops_inflows_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(cl.credit - cl.debit) AS amount
        FROM counter_lines cl
        JOIN public.accounts a ON cl.account_id = a.id
        WHERE NOT cl.is_subledger_payment
          AND (
              a.type = 'REVENUE'
              OR a.sub_type = 'receivable'
              OR (a.sub_type IS NULL AND (a.code LIKE '103%' OR LOWER(a.name) LIKE '%piutang%'))
          )
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(cl.credit - cl.debit) <> 0
        ORDER BY a.code ASC
    ),
    ops_expenses_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(eff.amount) AS amount
        FROM (
            -- 1. Direct cash expense lines
            SELECT
                cl.account_id,
                (cl.debit - cl.credit) AS amount
            FROM counter_lines cl
            WHERE NOT cl.is_subledger_payment

            UNION ALL

            -- 2. Expense Payments mapped to expense category_account_id
            SELECT
                e.category_account_id AS account_id,
                ep.amount AS amount
            FROM public.transactions t
            JOIN public.expense_payments ep ON ep.transaction_id = t.id
            JOIN public.expenses e ON ep.expense_id = e.id
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date
              AND e.category_account_id IS NOT NULL

            UNION ALL

            -- 3. Active Salary Payments mapped to salary expense account
            SELECT
                COALESCE(jl_orig.account_id, v_default_salary_account_id) AS account_id,
                sp.amount AS amount
            FROM public.transactions t
            JOIN public.salary_payments sp ON sp.transaction_id = t.id
            JOIN public.employee_salaries s ON sp.salary_id = s.id
            LEFT JOIN public.journal_lines jl_orig
                ON jl_orig.transaction_id = s.transaction_id AND jl_orig.debit > 0
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date
              AND COALESCE(sp.status, 'active') = 'active'
              AND s.payment_status <> 'cancelled'
        ) eff
        JOIN public.accounts a ON eff.account_id = a.id
        WHERE a.type = 'EXPENSE'
          AND COALESCE(a.sub_type, '') <> 'income_tax'
          AND a.code <> '506000'
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(eff.amount) <> 0
        ORDER BY a.code ASC
    ),
    ops_suppliers_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(eff.amount) AS amount
        FROM (
            -- 1. Purchase Payments resolved 1-to-1 via LATERAL (prevents multi-debit PPN Masukan fan-out)
            SELECT
                COALESCE(jl_orig.account_id, v_default_payable_account_id, v_default_cogs_account_id) AS account_id,
                pp.amount AS amount
            FROM public.transactions t
            JOIN public.purchase_payments pp ON pp.transaction_id = t.id
            JOIN public.purchases p ON pp.purchase_id = p.id
            LEFT JOIN LATERAL (
                SELECT jl_sub.account_id
                FROM public.journal_lines jl_sub
                JOIN public.accounts acc_sub ON acc_sub.id = jl_sub.account_id
                WHERE jl_sub.transaction_id = p.transaction_id
                  AND jl_sub.debit > 0
                  AND acc_sub.type <> 'EXPENSE'
                ORDER BY
                  CASE WHEN acc_sub.code = '102000' THEN 0 ELSE 1 END,
                  jl_sub.debit DESC
                LIMIT 1
            ) jl_orig ON TRUE
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date

            UNION ALL

            -- 2. Direct cash lines to suppliers / inventory / prepaid assets
            SELECT
                cl.account_id,
                (cl.debit - cl.credit) AS amount
            FROM counter_lines cl
            WHERE NOT cl.is_subledger_payment
        ) eff
        JOIN public.accounts a ON eff.account_id = a.id
        WHERE (
            a.sub_type IN ('payable', 'cogs')
            OR (a.type = 'ASSET' AND a.sub_type = 'current_assets')
            OR (a.sub_type IS NULL AND (
                (a.code LIKE '201%' AND a.code NOT LIKE '2012%')
                OR LOWER(a.name) LIKE '%pemasok%'
                OR a.code = '501000'
                OR a.code LIKE '102%'
                OR a.code LIKE '104%'
                OR a.code LIKE '105%'
                OR LOWER(a.name) LIKE '%persediaan%'
            ))
        )
        AND a.type <> 'EXPENSE'
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(eff.amount) <> 0
        ORDER BY a.code ASC
    ),
    ops_taxes_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(eff.amount) AS amount
        FROM (
            -- 1. Direct cash payments/receipts on current_liabilities (e.g. 201200 Hutang Pajak) or direct 506000
            SELECT
                cl.account_id,
                (cl.debit - cl.credit) AS amount
            FROM counter_lines cl
            WHERE NOT cl.is_subledger_payment

            UNION ALL

            -- 2. Expense Payments explicitly categorized to Income Tax (506000 / income_tax)
            SELECT
                e.category_account_id AS account_id,
                ep.amount AS amount
            FROM public.transactions t
            JOIN public.expense_payments ep ON ep.transaction_id = t.id
            JOIN public.expenses e ON ep.expense_id = e.id
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date
              AND e.category_account_id IS NOT NULL
        ) eff
        JOIN public.accounts a ON eff.account_id = a.id
        WHERE (
            (a.type = 'LIABILITY' AND (a.sub_type = 'current_liabilities' OR (a.sub_type IS NULL AND a.code LIKE '2012%')))
            OR (a.type = 'EXPENSE' AND (a.sub_type = 'income_tax' OR a.code = '506000'))
        )
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(eff.amount) <> 0
        ORDER BY a.code ASC
    ),
    inv_outflows_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(eff.amount) AS amount
        FROM (
            -- 1. Direct cash investing outflows (fixed assets)
            SELECT
                cl.account_id,
                (cl.debit - cl.credit) AS amount
            FROM counter_lines cl
            WHERE NOT cl.is_subledger_payment

            UNION ALL

            -- 2. Expense payments categorized to Fixed/Non-Current Assets (CAPEX 120000)
            SELECT
                e.category_account_id AS account_id,
                ep.amount AS amount
            FROM public.transactions t
            JOIN public.expense_payments ep ON ep.transaction_id = t.id
            JOIN public.expenses e ON ep.expense_id = e.id
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date
              AND e.category_account_id IS NOT NULL
        ) eff
        JOIN public.accounts a ON eff.account_id = a.id
        WHERE a.type = 'ASSET'
          AND (
              a.sub_type IN ('fixed_assets', 'non_current_assets', 'other_assets')
              OR (a.sub_type IS NULL AND (a.code LIKE '12%' OR a.code LIKE '13%'))
          )
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(eff.amount) <> 0
        ORDER BY a.code ASC
    ),
    fin_flows_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(cl.credit - cl.debit) AS amount
        FROM counter_lines cl
        JOIN public.accounts a ON cl.account_id = a.id
        WHERE a.type = 'EQUITY'
           OR (
               a.type = 'LIABILITY'
               AND (
                   a.sub_type = 'non_current_liabilities'
                   OR (a.sub_type IS NULL AND (a.code LIKE '21%' OR a.code LIKE '22%'))
               )
           )
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(cl.credit - cl.debit) <> 0
        ORDER BY a.code ASC
    )
    SELECT
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM ops_inflows_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM ops_expenses_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM ops_suppliers_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM ops_taxes_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM inv_outflows_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM fin_flows_q r)
    INTO
        v_ops_inflows,
        v_ops_outflows_expenses,
        v_ops_outflows_suppliers,
        v_ops_outflows_taxes,
        v_inv_outflows,
        v_fin_flows;

    RETURN json_build_object(
        'starting_cash', v_starting_cash,
        'ending_cash', v_ending_cash,
        'net_change', v_ending_cash - v_starting_cash,
        'ops_inflows', v_ops_inflows,
        'ops_outflows_suppliers', v_ops_outflows_suppliers,
        'ops_outflows_expenses', v_ops_outflows_expenses,
        'ops_outflows_taxes', v_ops_outflows_taxes,
        'inv_outflows', v_inv_outflows,
        'fin_flows', v_fin_flows
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_cash_flow_summary(uuid, timestamptz, timestamptz) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

