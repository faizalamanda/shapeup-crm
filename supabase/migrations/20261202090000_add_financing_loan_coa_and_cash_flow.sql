-- Migration: 20261202090000_add_financing_loan_coa_and_cash_flow.sql
-- Description:
--   1. Update public.seed_default_coa_for_business to include 210000 (Hutang Bank / Pinjaman Usaha)
--      and 102100 (Persediaan Karantina & Retur) matching lib/coa.ts DEFAULT_COA_TEMPLATE.
--   2. Backfill 210000 for all existing businesses idempotently (ON CONFLICT DO NOTHING).
--   3. Update public.get_cash_flow_summary so fin_flows_q includes non_current_liabilities
--      (financing loans / 21xxx / 22xxx) alongside EQUITY accounts.

-- 1. Update seed_default_coa_for_business for new businesses
CREATE OR REPLACE FUNCTION public.seed_default_coa_for_business(p_business_id uuid)
RETURNS void AS $$
BEGIN
    INSERT INTO public.accounts (code, name, type, sub_type, business_id)
    VALUES
        -- ASSET (100000 - 199999)
        ('101000', 'Kas POS (Tunai)', 'ASSET', 'bank_cash', p_business_id),
        ('101100', 'Rekening Bank Utama', 'ASSET', 'bank_cash', p_business_id),
        ('101200', 'Bank / QRIS POS', 'ASSET', 'bank_cash', p_business_id),
        ('101300', 'Kas Kecil / Petty Cash', 'ASSET', 'bank_cash', p_business_id),
        ('102000', 'Persediaan Barang Dagangan', 'ASSET', 'current_assets', p_business_id),
        ('102100', 'Persediaan Karantina & Retur', 'ASSET', 'current_assets', p_business_id),
        ('103000', 'Piutang Usaha', 'ASSET', 'receivable', p_business_id),
        ('105000', 'Beban Dibayar di Muka', 'ASSET', 'current_assets', p_business_id),
        ('120000', 'Peralatan & Inventaris Kantor', 'ASSET', 'fixed_assets', p_business_id),
        ('129000', 'Akumulasi Penyusutan Aset Tetap', 'ASSET', 'fixed_assets', p_business_id),

        -- LIABILITY (200000 - 299999)
        ('201000', 'Hutang Usaha', 'LIABILITY', 'payable', p_business_id),
        ('201100', 'Hutang Gaji & Upah', 'LIABILITY', 'payable', p_business_id),
        ('201200', 'Hutang Pajak (PPN/PPh)', 'LIABILITY', 'current_liabilities', p_business_id),
        ('202000', 'Pendapatan Diterima di Muka', 'LIABILITY', 'current_liabilities', p_business_id),
        ('210000', 'Hutang Bank / Pinjaman Usaha', 'LIABILITY', 'non_current_liabilities', p_business_id),

        -- EQUITY (300000 - 399999)
        ('301000', 'Modal Pemilik', 'EQUITY', 'equity', p_business_id),
        ('302000', 'Prive / Penarikan Pemilik', 'EQUITY', 'equity', p_business_id),
        ('303000', 'Laba Ditahan', 'EQUITY', 'equity', p_business_id),

        -- REVENUE (400000 - 499999)
        ('401000', 'Pendapatan Penjualan POS', 'REVENUE', 'income', p_business_id),
        ('401100', 'Potongan & Retur Penjualan', 'REVENUE', 'income', p_business_id),
        ('402000', 'Pendapatan Ongkir', 'REVENUE', 'income', p_business_id),
        ('403000', 'Pendapatan Lain-lain & Biaya Admin', 'REVENUE', 'other_income', p_business_id),

        -- EXPENSE (500000 - 599999)
        ('501000', 'Harga Pokok Penjualan (HPP)', 'EXPENSE', 'cogs', p_business_id),
        ('502000', 'Penyesuaian Persediaan', 'EXPENSE', 'expense', p_business_id),
        ('503000', 'Beban Operasional', 'EXPENSE', 'expense', p_business_id),
        ('503100', 'Beban Pemasaran, Iklan & Promosi', 'EXPENSE', 'expense', p_business_id),
        ('503200', 'Beban Utilitas (Listrik/Air/Internet)', 'EXPENSE', 'expense', p_business_id),
        ('503300', 'Beban Gaji, Tunjangan & Upah', 'EXPENSE', 'expense', p_business_id),
        ('503400', 'Beban Perlengkapan & ATK', 'EXPENSE', 'expense', p_business_id),
        ('503500', 'Beban Transportasi & Perjalanan Dinas', 'EXPENSE', 'expense', p_business_id),
        ('503600', 'Beban Sewa Tempat & Bangunan', 'EXPENSE', 'expense', p_business_id),
        ('503700', 'Beban Pemeliharaan & Perbaikan', 'EXPENSE', 'expense', p_business_id),
        ('503800', 'Beban Pajak, Retribusi & Perizinan', 'EXPENSE', 'expense', p_business_id),
        ('503900', 'Beban Konsumsi & Entertainment', 'EXPENSE', 'expense', p_business_id),
        ('504000', 'Beban Bunga & Administrasi Bank', 'EXPENSE', 'expense', p_business_id),
        ('505000', 'Beban Penyusutan Aset Tetap', 'EXPENSE', 'depreciation', p_business_id)
    ON CONFLICT (business_id, code) DO NOTHING;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 2. Backfill 210000 for all existing businesses without touching custom accounts
INSERT INTO public.accounts (code, name, type, sub_type, business_id)
SELECT '210000', 'Hutang Bank / Pinjaman Usaha', 'LIABILITY', 'non_current_liabilities', id
FROM public.businesses
ON CONFLICT (business_id, code) DO NOTHING;

-- 3. Update get_cash_flow_summary RPC to include financing liabilities in fin_flows_q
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
    v_ops_inflows json;
    v_ops_outflows_suppliers json;
    v_ops_outflows_expenses json;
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
            'inv_outflows', '[]'::json,
            'fin_flows', '[]'::json
        );
    END IF;

    -- Resolve fallback accounts once per invocation (0 per-row scalar subqueries)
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
            SELECT
                COALESCE(jl_orig.account_id, v_default_cogs_account_id) AS account_id,
                pp.amount AS amount
            FROM public.transactions t
            JOIN public.purchase_payments pp ON pp.transaction_id = t.id
            JOIN public.purchases p ON pp.purchase_id = p.id
            LEFT JOIN public.journal_lines jl_orig
                ON jl_orig.transaction_id = p.transaction_id AND jl_orig.debit > 0
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date

            UNION ALL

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
                a.code LIKE '201%' OR LOWER(a.name) LIKE '%pemasok%' OR a.code = '501000' OR LOWER(a.name) LIKE '%persediaan%'
            ))
        )
        AND a.type <> 'EXPENSE'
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
            SUM(cl.debit - cl.credit) AS amount
        FROM counter_lines cl
        JOIN public.accounts a ON cl.account_id = a.id
        WHERE a.type = 'ASSET'
          AND (
              a.sub_type IN ('fixed_assets', 'non_current_assets', 'other_assets')
              OR (a.sub_type IS NULL AND (a.code LIKE '12%' OR a.code LIKE '13%'))
          )
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(cl.debit - cl.credit) <> 0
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
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM inv_outflows_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM fin_flows_q r)
    INTO
        v_ops_inflows,
        v_ops_outflows_expenses,
        v_ops_outflows_suppliers,
        v_inv_outflows,
        v_fin_flows;

    RETURN json_build_object(
        'starting_cash', v_starting_cash,
        'ending_cash', v_ending_cash,
        'net_change', v_ending_cash - v_starting_cash,
        'ops_inflows', v_ops_inflows,
        'ops_outflows_suppliers', v_ops_outflows_suppliers,
        'ops_outflows_expenses', v_ops_outflows_expenses,
        'inv_outflows', v_inv_outflows,
        'fin_flows', v_fin_flows
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_cash_flow_summary(uuid, timestamptz, timestamptz) TO authenticated, service_role;

