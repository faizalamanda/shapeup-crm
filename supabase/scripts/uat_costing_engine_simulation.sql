-- ============================================================================
-- UAT SIMULATION SCRIPT: Global Inventory Costing Engine (AVERAGE / FIFO / LIFO)
-- ============================================================================
-- Cara Pakai:
--   1. Pastikan 3 migrasi sudah ter-apply berurutan:
--        - 20261231100000_global_inventory_costing_engine.sql
--        - 20261231110000_costing_engine_phase2_purchases.sql
--        - 20261231120000_costing_engine_phase3_returns_and_merge.sql
--   2. Copy-paste & jalankan seluruh skrip ini di Supabase SQL Editor.
--   3. Seluruh transaksi berjalan di dalam BEGIN ... ROLLBACK sehingga
--      TIDAK meninggalkan 1 baris pun data uji di database Anda!
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_biz UUID;
  v_prod_fifo UUID;
  v_prod_lifo UUID;
  v_prod_avg UUID;
  v_prod_short UUID;
  v_order_id UUID := gen_random_uuid();
  v_res JSONB;
  v_lock_blocked BOOLEAN := false;
  v_cost NUMERIC;
  v_layer_count INT;
BEGIN
  -- Ambil 1 business_id aktif untuk simulasi (semua perubahan akan di-ROLLBACK)
  SELECT id INTO v_biz FROM public.businesses LIMIT 1;
  IF v_biz IS NULL THEN
    RAISE EXCEPTION 'UAT GAGAL: Tidak ada bisnis ditemukan di tabel public.businesses.';
  END IF;

  -- ==========================================================================
  -- SCENARIO 1: FIFO Multi-Layer (Beli 10@10rb + 5@15rb -> Jual 12 -> HPP 130rb)
  -- ==========================================================================
  INSERT INTO public.products (business_id, name, sku, price, cost_price, stock_quantity, type, stock_type, hpp_type, valuation_method)
  VALUES (v_biz, 'UAT-FIFO-TEST', 'UAT-FIFO-01', 25000, 0, 0, 'physical', 'tracked', 'fixed', 'FIFO')
  RETURNING id INTO v_prod_fifo;

  PERFORM public.fn_costing_record_in(v_biz, v_prod_fifo, NULL, 10, 10000, 'purchase', gen_random_uuid(), NULL, 'UAT-PO-1', now() - interval '2 hours', false);
  PERFORM public.fn_costing_record_in(v_biz, v_prod_fifo, NULL, 5, 15000, 'purchase', gen_random_uuid(), NULL, 'UAT-PO-2', now() - interval '1 hour', false);

  v_res := public.fn_costing_record_out(v_biz, v_prod_fifo, NULL, 12, 'order', gen_random_uuid(), NULL, 'UAT-SO-1', now());
  IF ROUND((v_res->>'total_cogs')::NUMERIC) <> 130000 THEN
    RAISE EXCEPTION 'SCENARIO 1 (FIFO) GAGAL: Expected COGS 130000, got %', v_res->>'total_cogs';
  END IF;

  SELECT cost_price INTO v_cost FROM public.products WHERE id = v_prod_fifo;
  IF ROUND(v_cost) <> 15000 THEN
    RAISE EXCEPTION 'SCENARIO 1 (FIFO) GAGAL: Expected synced cost_price 15000, got %', v_cost;
  END IF;
  RAISE NOTICE 'PASS [1/7]: FIFO Multi-Layer (COGS = 130.000, sisa layer cost_price = 15.000)';

  -- ==========================================================================
  -- SCENARIO 2: LIFO Multi-Layer (Beli 10@10rb + 5@15rb -> Jual 12 -> HPP 145rb)
  -- ==========================================================================
  INSERT INTO public.products (business_id, name, sku, price, cost_price, stock_quantity, type, stock_type, hpp_type, valuation_method)
  VALUES (v_biz, 'UAT-LIFO-TEST', 'UAT-LIFO-01', 25000, 0, 0, 'physical', 'tracked', 'fixed', 'LIFO')
  RETURNING id INTO v_prod_lifo;

  PERFORM public.fn_costing_record_in(v_biz, v_prod_lifo, NULL, 10, 10000, 'purchase', gen_random_uuid(), NULL, 'UAT-PO-1', now() - interval '2 hours', false);
  PERFORM public.fn_costing_record_in(v_biz, v_prod_lifo, NULL, 5, 15000, 'purchase', gen_random_uuid(), NULL, 'UAT-PO-2', now() - interval '1 hour', false);

  v_res := public.fn_costing_record_out(v_biz, v_prod_lifo, NULL, 12, 'order', gen_random_uuid(), NULL, 'UAT-SO-2', now());
  IF ROUND((v_res->>'total_cogs')::NUMERIC) <> 145000 THEN
    RAISE EXCEPTION 'SCENARIO 2 (LIFO) GAGAL: Expected COGS 145000, got %', v_res->>'total_cogs';
  END IF;

  SELECT cost_price INTO v_cost FROM public.products WHERE id = v_prod_lifo;
  IF ROUND(v_cost) <> 10000 THEN
    RAISE EXCEPTION 'SCENARIO 2 (LIFO) GAGAL: Expected synced cost_price 10000, got %', v_cost;
  END IF;
  RAISE NOTICE 'PASS [2/7]: LIFO Multi-Layer (COGS = 145.000, sisa layer cost_price = 10.000)';

  -- ==========================================================================
  -- SCENARIO 3: Stok Minus (Shortage) & Pelunasan Variance Otomatis
  -- ==========================================================================
  INSERT INTO public.products (business_id, name, sku, price, cost_price, stock_quantity, type, stock_type, hpp_type, valuation_method)
  VALUES (v_biz, 'UAT-SHORTAGE-TEST', 'UAT-SH-01', 25000, 10000, 0, 'physical', 'tracked', 'fixed', 'FIFO')
  RETURNING id INTO v_prod_short;

  -- Jual 3 pcs saat stok 0 (estimasi modal 10.000 -> COGS 30.000, shortage 3 pcs)
  v_res := public.fn_costing_record_out(v_biz, v_prod_short, NULL, 3, 'order', gen_random_uuid(), NULL, 'UAT-SO-SHORT', now() - interval '1 hour');
  IF ROUND((v_res->>'shortage_qty')::NUMERIC) <> 3 THEN
    RAISE EXCEPTION 'SCENARIO 3 GAGAL: Expected shortage_qty 3, got %', v_res->>'shortage_qty';
  END IF;

  -- Beli 10 pcs @ 12.000 -> lunasi 3 shortage (selisih 3 * (12000 - 10000) = +6000), sisa layer 7 @ 12.000
  v_res := public.fn_costing_record_in(v_biz, v_prod_short, NULL, 10, 12000, 'purchase', gen_random_uuid(), NULL, 'UAT-PO-SETTLE', now(), false);
  IF ROUND((v_res->>'shortage_settled_qty')::NUMERIC) <> 3 OR ROUND((v_res->>'shortage_variance')::NUMERIC) <> 6000 THEN
    RAISE EXCEPTION 'SCENARIO 3 GAGAL: Expected settled=3 & variance=6000, got %', v_res;
  END IF;
  RAISE NOTICE 'PASS [3/7]: Shortage Settlement & Variance (settled = 3, variance = +6.000)';

  -- ==========================================================================
  -- SCENARIO 4: Order Retry Idempotency + Cancel -> Re-Activate
  -- ==========================================================================
  -- Jual 2 pcs dari sisa 3 pcs produk FIFO (sisa 1)
  v_res := public.fn_costing_record_out(v_biz, v_prod_fifo, NULL, 2, 'order', v_order_id, NULL, 'UAT-SO-IDEM', now());
  IF COALESCE((v_res->>'idempotent_hit')::BOOLEAN, false) THEN
    RAISE EXCEPTION 'SCENARIO 4 GAGAL: First order call should not be idempotent_hit';
  END IF;

  -- Retry order yang sama -> wajib idempotent_hit = true!
  v_res := public.fn_costing_record_out(v_biz, v_prod_fifo, NULL, 2, 'order', v_order_id, NULL, 'UAT-SO-IDEM', now());
  IF NOT COALESCE((v_res->>'idempotent_hit')::BOOLEAN, false) THEN
    RAISE EXCEPTION 'SCENARIO 4 GAGAL: Duplicate active order call must be idempotent_hit';
  END IF;

  -- Cancel order -> restore 2 pcs via sales_return
  PERFORM public.fn_costing_record_in(v_biz, v_prod_fifo, NULL, 2, 15000, 'sales_return', v_order_id, NULL, 'UAT-CANCEL', now(), false);

  -- Re-activate order yang sama -> wajib memotong layer lagi (bukan idempotent_hit!)
  v_res := public.fn_costing_record_out(v_biz, v_prod_fifo, NULL, 2, 'order', v_order_id, NULL, 'UAT-SO-IDEM', now());
  IF COALESCE((v_res->>'idempotent_hit')::BOOLEAN, false) THEN
    RAISE EXCEPTION 'SCENARIO 4 GAGAL: Re-activated order after cancel must re-consume layers!';
  END IF;
  RAISE NOTICE 'PASS [4/7]: Order Retry Idempotency + Cancel -> Re-Activate';

  -- ==========================================================================
  -- SCENARIO 5: Hard-Lock Trigger Setelah Mutasi stock_moves Pertama
  -- ==========================================================================
  INSERT INTO public.stock_moves (business_id, product_id, reference, qty, unit_cost, type, source_type, bucket, status)
  VALUES (v_biz, v_prod_fifo, 'UAT-LOCK-MOVE', 1, 15000, 'receipt', 'opening', 'main', 'done');

  BEGIN
    UPDATE public.products SET valuation_method = 'AVERAGE' WHERE id = v_prod_fifo;
  EXCEPTION WHEN OTHERS THEN
    v_lock_blocked := true;
  END;

  IF NOT v_lock_blocked THEN
    RAISE EXCEPTION 'SCENARIO 5 GAGAL: Trigger trg_products_lock_valuation_method tidak memblokir perubahan metode!';
  END IF;
  RAISE NOTICE 'PASS [5/7]: Hard-Lock Trigger DB aktif memblokir perubahan metode pasca-mutasi';

  -- ==========================================================================
  -- SCENARIO 6: Regresi AVERAGE (WAC) & 0 Layer Overhead
  -- ==========================================================================
  INSERT INTO public.products (business_id, name, sku, price, cost_price, stock_quantity, type, stock_type, hpp_type, valuation_method)
  VALUES (v_biz, 'UAT-AVG-TEST', 'UAT-AVG-01', 25000, 10000, 10, 'physical', 'tracked', 'fixed', 'AVERAGE')
  RETURNING id INTO v_prod_avg;

  PERFORM public.fn_costing_record_in(v_biz, v_prod_avg, NULL, 10, 20000, 'purchase', gen_random_uuid(), NULL, 'UAT-PO-AVG', now(), false);
  SELECT cost_price INTO v_cost FROM public.products WHERE id = v_prod_avg;
  SELECT COUNT(*) INTO v_layer_count FROM public.inventory_cost_layers WHERE product_id = v_prod_avg;

  IF ROUND(v_cost) <> 15000 OR v_layer_count <> 0 THEN
    RAISE EXCEPTION 'SCENARIO 6 (AVERAGE) GAGAL: Expected cost_price=15000 & 0 layers, got cost=% layers=%', v_cost, v_layer_count;
  END IF;
  RAISE NOTICE 'PASS [6/7]: AVERAGE WAC Regresi (cost_price = 15.000, 0 layer overhead)';

  -- ==========================================================================
  -- SCENARIO 7: Health Check fn_costing_audit_reconcile()
  -- ==========================================================================
  PERFORM * FROM public.fn_costing_audit_reconcile(v_biz);
  RAISE NOTICE 'PASS [7/7]: fn_costing_audit_reconcile() berjalan lancar tanpa error!';

  RAISE NOTICE '================================================================';
  RAISE NOTICE 'SEMUA 7/7 SKENARIO UAT GLOBAL COSTING ENGINE LULUS 100%%!';
  RAISE NOTICE 'Transaksi akan otomatis di-ROLLBACK (0 data sampah).';
  RAISE NOTICE '================================================================';
END $$;

ROLLBACK;
