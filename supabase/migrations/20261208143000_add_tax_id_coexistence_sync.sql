-- ============================================================================
-- Migration: Add tax_id (NPWP) Co-Existence & Bidirectional Sync
-- Description:
--   Adds `tax_id text` to `public.customers` and `public.suppliers` so users
--   can enter and search NPWP immediately during Unified Contacts Phase 1-2,
--   with 100% bidirectional ACID synchronization to `public.contacts.tax_id`
--   and parity auditing in `public.v_contact_parity_audit`.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Add Native `tax_id` Column to Legacy Tables (Zero-Downtime)
-- ----------------------------------------------------------------------------

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS tax_id text;

ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS tax_id text;

-- ----------------------------------------------------------------------------
-- 2. Idempotent Backfill (contacts.tax_id -> customers & suppliers)
-- ----------------------------------------------------------------------------

DO $$
BEGIN
  PERFORM set_config('shapeup.contact_sync_active', '1', true);

  UPDATE public.customers c
  SET tax_id = NULLIF(BTRIM(ct.tax_id), '')
  FROM public.contacts ct
  WHERE ct.business_id = c.business_id
    AND ct.legacy_customer_id = c.id
    AND NULLIF(BTRIM(ct.tax_id), '') IS NOT NULL
    AND NULLIF(BTRIM(c.tax_id), '') IS DISTINCT FROM NULLIF(BTRIM(ct.tax_id), '');

  UPDATE public.suppliers s
  SET tax_id = NULLIF(BTRIM(ct.tax_id), '')
  FROM public.contacts ct
  WHERE ct.business_id = s.business_id
    AND ct.legacy_supplier_id = s.id
    AND NULLIF(BTRIM(ct.tax_id), '') IS NOT NULL
    AND NULLIF(BTRIM(s.tax_id), '') IS DISTINCT FROM NULLIF(BTRIM(ct.tax_id), '');

  PERFORM set_config('shapeup.contact_sync_active', '0', true);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('shapeup.contact_sync_active', '0', true);
  RAISE;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Update Bidirectional ACID Sync Triggers (with tax_id)
-- ----------------------------------------------------------------------------

-- 3.0 BEFORE INSERT OR UPDATE ON public.contacts (normalize tax_id)
CREATE OR REPLACE FUNCTION public.fn_contacts_before_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  NEW.name := COALESCE(NULLIF(BTRIM(NEW.name), ''), 'Tanpa Nama');
  NEW.phone := public.normalize_phone_id(NEW.phone);
  NEW.email := NULLIF(BTRIM(NEW.email), '');
  NEW.tax_id := NULLIF(BTRIM(NEW.tax_id), '');
  NEW.category := COALESCE(NULLIF(BTRIM(NEW.category), ''), 'General');
  NEW.metadata := COALESCE(NEW.metadata, '{}'::jsonb);
  NEW.bank_accounts := COALESCE(NEW.bank_accounts, '[]'::jsonb);
  NEW.updated_at := now();

  IF TG_OP = 'UPDATE'
     AND NEW.address_data IS DISTINCT FROM OLD.address_data
     AND NEW.address_text IS NOT DISTINCT FROM OLD.address_text THEN
    NEW.address_text := COALESCE(
      public.format_address_data_to_text(NEW.address_data),
      NULLIF(BTRIM(NEW.address_text), '')
    );
  ELSE
    NEW.address_text := COALESCE(
      NULLIF(BTRIM(NEW.address_text), ''),
      public.format_address_data_to_text(NEW.address_data)
    );
  END IF;

  -- Assign deterministic legacy bridge IDs without needing an extra AFTER UPDATE
  IF COALESCE(current_setting('shapeup.contact_sync_active', true), '0') <> '1' THEN
    IF NEW.is_customer = true THEN
      NEW.legacy_customer_id := COALESCE(NEW.legacy_customer_id, NEW.id);
    ELSIF TG_OP = 'UPDATE' AND OLD.is_customer = true AND NEW.is_customer = false THEN
      NEW.legacy_customer_id := NULL;
    END IF;

    IF NEW.is_vendor = true THEN
      IF NEW.legacy_supplier_id IS NULL THEN
        NEW.legacy_supplier_id := CASE
          WHEN NEW.is_customer = true AND COALESCE(NEW.legacy_customer_id, NEW.id) = NEW.id
            THEN gen_random_uuid()
          ELSE NEW.id
        END;
      END IF;
    ELSIF TG_OP = 'UPDATE' AND OLD.is_vendor = true AND NEW.is_vendor = false THEN
      NEW.legacy_supplier_id := NULL;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 3A. AFTER INSERT OR UPDATE OR DELETE ON public.contacts -> customers & suppliers
CREATE OR REPLACE FUNCTION public.fn_sync_contact_to_legacy()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust_id uuid;
  v_supp_id uuid;
  v_phone text;
  v_email text;
  v_addr_text text;
  v_tax_id text;
  v_has_refs boolean := false;
BEGIN
  IF COALESCE(current_setting('shapeup.contact_sync_active', true), '0') = '1' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  PERFORM set_config('shapeup.contact_sync_active', '1', true);

  BEGIN
    IF TG_OP = 'DELETE' THEN
      IF OLD.legacy_supplier_id IS NOT NULL THEN
        DELETE FROM public.suppliers
        WHERE id = OLD.legacy_supplier_id
          AND business_id = OLD.business_id;
      END IF;

      IF OLD.legacy_customer_id IS NOT NULL THEN
        DELETE FROM public.customers
        WHERE id = OLD.legacy_customer_id
          AND business_id = OLD.business_id;
      END IF;

      PERFORM set_config('shapeup.contact_sync_active', '0', true);
      RETURN OLD;
    END IF;

    v_cust_id := COALESCE(NEW.legacy_customer_id, NEW.id);
    v_supp_id := COALESCE(NEW.legacy_supplier_id, NEW.id);
    v_phone := public.normalize_phone_id(NEW.phone);
    v_email := NULLIF(BTRIM(NEW.email), '');
    v_tax_id := NULLIF(BTRIM(NEW.tax_id), '');
    v_addr_text := COALESCE(
      NULLIF(BTRIM(NEW.address_text), ''),
      public.format_address_data_to_text(NEW.address_data)
    );

    IF NEW.is_customer = true THEN
      INSERT INTO public.customers (
        id,
        business_id,
        name,
        phone,
        email,
        category,
        tax_id,
        address_data,
        metadata
      )
      VALUES (
        v_cust_id,
        NEW.business_id,
        NEW.name,
        v_phone,
        v_email,
        COALESCE(NEW.category, 'General'),
        v_tax_id,
        NEW.address_data,
        COALESCE(NEW.metadata, '{}'::jsonb)
      )
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        phone = EXCLUDED.phone,
        email = EXCLUDED.email,
        category = EXCLUDED.category,
        tax_id = EXCLUDED.tax_id,
        address_data = EXCLUDED.address_data,
        metadata = EXCLUDED.metadata;
    END IF;

    IF NEW.is_vendor = true THEN
      INSERT INTO public.suppliers (
        id,
        business_id,
        customer_id,
        name,
        email,
        phone,
        address,
        tax_id,
        updated_at
      )
      VALUES (
        v_supp_id,
        NEW.business_id,
        CASE WHEN NEW.is_customer THEN v_cust_id ELSE NULL END,
        NEW.name,
        v_email,
        v_phone,
        v_addr_text,
        v_tax_id,
        now()
      )
      ON CONFLICT (id) DO UPDATE SET
        customer_id = EXCLUDED.customer_id,
        name = EXCLUDED.name,
        email = EXCLUDED.email,
        phone = EXCLUDED.phone,
        address = EXCLUDED.address,
        tax_id = EXCLUDED.tax_id,
        updated_at = now();
    END IF;

    -- Safe role deactivation with reference checks (0% parity drift, 0% accidental CASCADE)
    IF TG_OP = 'UPDATE' AND OLD.is_vendor = true AND NEW.is_vendor = false AND OLD.legacy_supplier_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1 FROM public.purchases
        WHERE supplier_id = OLD.legacy_supplier_id
          AND business_id = NEW.business_id
      ) INTO v_has_refs;

      IF v_has_refs THEN
        RAISE EXCEPTION 'Peran pemasok tidak dapat dinonaktifkan karena sudah memiliki riwayat pembelian. Gunakan arsip (archived_at).'
          USING ERRCODE = '23503';
      END IF;

      DELETE FROM public.suppliers
      WHERE id = OLD.legacy_supplier_id
        AND business_id = NEW.business_id;
    END IF;

    IF TG_OP = 'UPDATE' AND OLD.is_customer = true AND NEW.is_customer = false AND OLD.legacy_customer_id IS NOT NULL THEN
      v_has_refs := false;

      SELECT EXISTS (
        SELECT 1 FROM public.orders
        WHERE customer_id = OLD.legacy_customer_id
          AND business_id = NEW.business_id
      ) INTO v_has_refs;

      IF NOT v_has_refs AND to_regclass('public.customer_points') IS NOT NULL THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.customer_points WHERE customer_id = $1 AND business_id = $2)'
          INTO v_has_refs
          USING OLD.legacy_customer_id, NEW.business_id;
      END IF;

      IF NOT v_has_refs AND to_regclass('public.loyalty_transactions') IS NOT NULL THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.loyalty_transactions WHERE customer_id = $1 AND business_id = $2)'
          INTO v_has_refs
          USING OLD.legacy_customer_id, NEW.business_id;
      END IF;

      IF NOT v_has_refs AND to_regclass('public.waba_conversations') IS NOT NULL THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.waba_conversations WHERE customer_id = $1 AND business_id = $2)'
          INTO v_has_refs
          USING OLD.legacy_customer_id, NEW.business_id;
      END IF;

      IF NOT v_has_refs AND to_regclass('public.kirimdev_conversations') IS NOT NULL THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.kirimdev_conversations WHERE customer_id = $1 AND business_id = $2)'
          INTO v_has_refs
          USING OLD.legacy_customer_id, NEW.business_id;
      END IF;

      IF v_has_refs THEN
        RAISE EXCEPTION 'Peran pelanggan tidak dapat dinonaktifkan karena sudah memiliki riwayat transaksi/loyalty/chat. Gunakan arsip (archived_at).'
          USING ERRCODE = '23503';
      END IF;

      UPDATE public.suppliers
      SET customer_id = NULL, updated_at = now()
      WHERE customer_id = OLD.legacy_customer_id
        AND business_id = NEW.business_id;

      DELETE FROM public.customers
      WHERE id = OLD.legacy_customer_id
        AND business_id = NEW.business_id;
    END IF;

    PERFORM set_config('shapeup.contact_sync_active', '0', true);
    RETURN NEW;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('shapeup.contact_sync_active', '0', true);
    RAISE;
  END;
END;
$$;

-- 3B. AFTER INSERT OR UPDATE OR DELETE ON public.customers -> contacts (+ linked supplier)
CREATE OR REPLACE FUNCTION public.fn_sync_customer_to_contact()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact RECORD;
  v_phone text;
  v_email text;
  v_tax_id text;
  v_addr_text text;
  v_clean_name text;
  v_clean_cat text;
BEGIN
  IF COALESCE(current_setting('shapeup.contact_sync_active', true), '0') = '1' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  PERFORM set_config('shapeup.contact_sync_active', '1', true);

  BEGIN
    IF TG_OP = 'DELETE' THEN
      SELECT id, is_vendor, is_other
      INTO v_contact
      FROM public.contacts
      WHERE business_id = OLD.business_id
        AND (legacy_customer_id = OLD.id OR id = OLD.id)
      LIMIT 1;

      IF FOUND THEN
        IF v_contact.is_vendor = true OR v_contact.is_other = true THEN
          UPDATE public.contacts
          SET
            is_customer = false,
            legacy_customer_id = NULL,
            updated_at = now()
          WHERE id = v_contact.id;
        ELSE
          DELETE FROM public.contacts WHERE id = v_contact.id;
        END IF;
      END IF;

      PERFORM set_config('shapeup.contact_sync_active', '0', true);
      RETURN OLD;
    END IF;

    v_clean_name := COALESCE(NULLIF(BTRIM(NEW.name), ''), 'Tanpa Nama');
    v_phone := public.normalize_phone_id(NEW.phone);
    v_email := NULLIF(BTRIM(NEW.email), '');
    v_tax_id := NULLIF(BTRIM(NEW.tax_id), '');
    v_clean_cat := COALESCE(NULLIF(BTRIM(NEW.category), ''), 'General');
    v_addr_text := public.format_address_data_to_text(NEW.address_data);

    SELECT id, is_vendor, legacy_supplier_id, address_text
    INTO v_contact
    FROM public.contacts
    WHERE business_id = NEW.business_id
      AND (legacy_customer_id = NEW.id OR id = NEW.id)
    LIMIT 1;

    IF FOUND THEN
      UPDATE public.contacts
      SET
        is_customer = true,
        legacy_customer_id = NEW.id,
        name = v_clean_name,
        phone = v_phone,
        email = v_email,
        category = v_clean_cat,
        tax_id = v_tax_id,
        address_data = NEW.address_data,
        address_text = COALESCE(v_addr_text, address_text),
        metadata = COALESCE(NEW.metadata, '{}'::jsonb),
        updated_at = now()
      WHERE id = v_contact.id;

      IF v_contact.is_vendor = true AND v_contact.legacy_supplier_id IS NOT NULL THEN
        UPDATE public.suppliers
        SET
          name = v_clean_name,
          phone = v_phone,
          email = v_email,
          tax_id = v_tax_id,
          address = COALESCE(v_addr_text, address),
          updated_at = now()
        WHERE id = v_contact.legacy_supplier_id
          AND business_id = NEW.business_id;
      END IF;
    ELSE
      INSERT INTO public.contacts (
        id,
        business_id,
        is_customer,
        is_vendor,
        is_other,
        name,
        phone,
        email,
        category,
        tax_id,
        address_text,
        address_data,
        metadata,
        legacy_customer_id,
        created_at,
        updated_at
      )
      VALUES (
        NEW.id,
        NEW.business_id,
        true,
        false,
        false,
        v_clean_name,
        v_phone,
        v_email,
        v_clean_cat,
        v_tax_id,
        v_addr_text,
        NEW.address_data,
        COALESCE(NEW.metadata, '{}'::jsonb),
        NEW.id,
        COALESCE((to_jsonb(NEW)->>'created_at')::timestamptz, now()),
        now()
      )
      ON CONFLICT (id) DO UPDATE SET
        is_customer = true,
        legacy_customer_id = EXCLUDED.legacy_customer_id,
        name = EXCLUDED.name,
        phone = EXCLUDED.phone,
        email = EXCLUDED.email,
        category = EXCLUDED.category,
        tax_id = EXCLUDED.tax_id,
        address_text = COALESCE(EXCLUDED.address_text, public.contacts.address_text),
        address_data = EXCLUDED.address_data,
        metadata = EXCLUDED.metadata,
        updated_at = now();
    END IF;

    PERFORM set_config('shapeup.contact_sync_active', '0', true);
    RETURN NEW;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('shapeup.contact_sync_active', '0', true);
    RAISE;
  END;
END;
$$;

-- 3C. AFTER INSERT OR UPDATE OR DELETE ON public.suppliers -> contacts (+ linked customer)
CREATE OR REPLACE FUNCTION public.fn_sync_supplier_to_contact()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact RECORD;
  v_prev_contact RECORD;
  v_prev_tax_id text := NULL;
  v_prev_terms integer := NULL;
  v_prev_banks jsonb := NULL;
  v_prev_ap_acc uuid := NULL;
  v_target_cust RECORD;
  v_phone text;
  v_email text;
  v_addr text;
  v_tax_id text;
  v_clean_name text;
  v_cust_exists boolean;
  v_phone_safe boolean;
  v_merged_name text := NULL;
  v_merged_phone text := NULL;
  v_merged_email text := NULL;
  v_merged_addr text := NULL;
  v_merged_tax_id text := NULL;
  v_new_vendor_contact_id uuid;
BEGIN
  IF COALESCE(current_setting('shapeup.contact_sync_active', true), '0') = '1' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  PERFORM set_config('shapeup.contact_sync_active', '1', true);

  BEGIN
    IF TG_OP = 'DELETE' THEN
      SELECT id, is_customer, is_other
      INTO v_contact
      FROM public.contacts
      WHERE business_id = OLD.business_id
        AND (legacy_supplier_id = OLD.id OR id = OLD.id)
      LIMIT 1;

      IF FOUND THEN
        IF v_contact.is_customer = true OR v_contact.is_other = true THEN
          UPDATE public.contacts
          SET
            is_vendor = false,
            legacy_supplier_id = NULL,
            updated_at = now()
          WHERE id = v_contact.id;
        ELSE
          DELETE FROM public.contacts WHERE id = v_contact.id;
        END IF;
      END IF;

      PERFORM set_config('shapeup.contact_sync_active', '0', true);
      RETURN OLD;
    END IF;

    v_clean_name := COALESCE(NULLIF(BTRIM(NEW.name), ''), 'Tanpa Nama');
    v_phone := public.normalize_phone_id(NEW.phone);
    v_email := NULLIF(BTRIM(NEW.email), '');
    v_addr := NULLIF(BTRIM(NEW.address), '');
    v_tax_id := NULLIF(BTRIM(NEW.tax_id), '');

    IF NEW.customer_id IS NOT NULL THEN
      -- Check if another contact row previously held legacy_supplier_id = NEW.id (late-linking)
      SELECT id, is_customer, is_other, tax_id, payment_terms_days, bank_accounts, default_ap_account_id
      INTO v_prev_contact
      FROM public.contacts
      WHERE business_id = NEW.business_id
        AND legacy_supplier_id = NEW.id
        AND id <> NEW.customer_id
        AND COALESCE(legacy_customer_id, id) <> NEW.customer_id
      LIMIT 1;

      IF FOUND THEN
        v_prev_tax_id := v_prev_contact.tax_id;
        v_prev_terms := v_prev_contact.payment_terms_days;
        v_prev_banks := v_prev_contact.bank_accounts;
        v_prev_ap_acc := v_prev_contact.default_ap_account_id;

        IF v_prev_contact.is_customer = false AND v_prev_contact.is_other = false THEN
          DELETE FROM public.contacts WHERE id = v_prev_contact.id;
        ELSE
          UPDATE public.contacts
          SET
            is_vendor = false,
            legacy_supplier_id = NULL,
            updated_at = now()
          WHERE id = v_prev_contact.id;
        END IF;
      END IF;

      -- Compute phone collision safety BEFORE updating contacts/customers
      v_phone_safe := false;
      IF v_phone IS NOT NULL THEN
        SELECT NOT EXISTS (
          SELECT 1 FROM public.customers c2
          WHERE c2.business_id = NEW.business_id
            AND c2.phone = v_phone
            AND c2.id <> NEW.customer_id
        ) INTO v_phone_safe;
      END IF;

      -- Find target customer's contact row
      SELECT id, phone, email, address_text, tax_id, payment_terms_days, bank_accounts, default_ap_account_id
      INTO v_contact
      FROM public.contacts
      WHERE business_id = NEW.business_id
        AND (legacy_customer_id = NEW.customer_id OR id = NEW.customer_id)
      LIMIT 1;

      IF FOUND THEN
        UPDATE public.contacts
        SET
          is_vendor = true,
          legacy_supplier_id = NEW.id,
          name = v_clean_name,
          email = COALESCE(v_email, email),
          phone = CASE WHEN v_phone_safe THEN v_phone ELSE phone END,
          address_text = COALESCE(v_addr, address_text),
          tax_id = CASE
            WHEN TG_OP = 'UPDATE'
                 AND OLD.customer_id IS NOT NULL
                 AND OLD.customer_id = NEW.customer_id
              THEN v_tax_id
            ELSE COALESCE(v_tax_id, v_prev_tax_id, tax_id)
          END,
          payment_terms_days = CASE
            WHEN payment_terms_days = 0 AND v_prev_terms IS NOT NULL
              THEN v_prev_terms
            ELSE payment_terms_days
          END,
          bank_accounts = CASE
            WHEN jsonb_array_length(COALESCE(bank_accounts, '[]'::jsonb)) = 0
                 AND v_prev_banks IS NOT NULL
              THEN v_prev_banks
            ELSE bank_accounts
          END,
          default_ap_account_id = COALESCE(default_ap_account_id, v_prev_ap_acc),
          updated_at = now()
        WHERE id = v_contact.id
        RETURNING name, phone, email, address_text, tax_id
        INTO v_merged_name, v_merged_phone, v_merged_email, v_merged_addr, v_merged_tax_id;
      ELSE
        -- Edge case: customer exists but wasn't in contacts yet
        SELECT * INTO v_target_cust
        FROM public.customers
        WHERE id = NEW.customer_id
          AND business_id = NEW.business_id
        LIMIT 1;

        IF FOUND THEN
          INSERT INTO public.contacts (
            id,
            business_id,
            is_customer,
            is_vendor,
            is_other,
            name,
            phone,
            email,
            category,
            address_text,
            address_data,
            metadata,
            tax_id,
            payment_terms_days,
            bank_accounts,
            default_ap_account_id,
            legacy_customer_id,
            legacy_supplier_id,
            created_at,
            updated_at
          )
          VALUES (
            v_target_cust.id,
            NEW.business_id,
            true,
            true,
            false,
            v_clean_name,
            CASE
              WHEN v_phone_safe THEN v_phone
              ELSE public.normalize_phone_id(v_target_cust.phone)
            END,
            COALESCE(v_email, NULLIF(BTRIM(v_target_cust.email), '')),
            COALESCE(NULLIF(BTRIM(v_target_cust.category), ''), 'General'),
            COALESCE(v_addr, public.format_address_data_to_text(v_target_cust.address_data)),
            v_target_cust.address_data,
            COALESCE(v_target_cust.metadata, '{}'::jsonb),
            COALESCE(v_tax_id, v_prev_tax_id, NULLIF(BTRIM(v_target_cust.tax_id), '')),
            COALESCE(v_prev_terms, 0),
            COALESCE(v_prev_banks, '[]'::jsonb),
            v_prev_ap_acc,
            v_target_cust.id,
            NEW.id,
            COALESCE((to_jsonb(v_target_cust)->>'created_at')::timestamptz, now()),
            now()
          )
          ON CONFLICT (id) DO UPDATE SET
            is_vendor = true,
            legacy_supplier_id = NEW.id,
            name = EXCLUDED.name,
            phone = COALESCE(EXCLUDED.phone, public.contacts.phone),
            email = COALESCE(EXCLUDED.email, public.contacts.email),
            address_text = COALESCE(EXCLUDED.address_text, public.contacts.address_text),
            tax_id = COALESCE(EXCLUDED.tax_id, public.contacts.tax_id),
            updated_at = now()
          RETURNING name, phone, email, address_text, tax_id
          INTO v_merged_name, v_merged_phone, v_merged_email, v_merged_addr, v_merged_tax_id;
        END IF;
      END IF;

      -- Propagate back to public.customers & back-align public.suppliers for 100% parity
      IF v_merged_name IS NOT NULL THEN
        UPDATE public.customers
        SET
          name = v_merged_name,
          email = COALESCE(v_merged_email, email),
          phone = CASE WHEN v_phone_safe THEN v_phone ELSE phone END,
          tax_id = v_merged_tax_id
        WHERE id = NEW.customer_id
          AND business_id = NEW.business_id;

        IF BTRIM(NEW.name) IS DISTINCT FROM BTRIM(v_merged_name)
           OR public.normalize_phone_id(NEW.phone) IS DISTINCT FROM v_merged_phone
           OR NULLIF(BTRIM(NEW.email), '') IS DISTINCT FROM v_merged_email
           OR NULLIF(BTRIM(NEW.address), '') IS DISTINCT FROM v_merged_addr
           OR NULLIF(BTRIM(NEW.tax_id), '') IS DISTINCT FROM v_merged_tax_id THEN
          UPDATE public.suppliers
          SET
            name = v_merged_name,
            phone = v_merged_phone,
            email = v_merged_email,
            address = v_merged_addr,
            tax_id = v_merged_tax_id,
            updated_at = now()
          WHERE id = NEW.id
            AND business_id = NEW.business_id;
        END IF;
      END IF;

    ELSE
      -- NEW.customer_id IS NULL
      IF TG_OP = 'UPDATE' AND OLD.customer_id IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM public.customers
          WHERE id = OLD.customer_id
            AND business_id = NEW.business_id
        ) INTO v_cust_exists;

        IF NOT v_cust_exists THEN
          -- Cascade from ON DELETE SET NULL when customer was just deleted:
          -- Keep the existing contact (which fn_sync_customer_to_contact DELETE marks is_customer=false)
          UPDATE public.contacts
          SET
            is_vendor = true,
            legacy_supplier_id = NEW.id,
            name = v_clean_name,
            phone = v_phone,
            email = v_email,
            address_text = v_addr,
            tax_id = v_tax_id,
            updated_at = now()
          WHERE business_id = NEW.business_id
            AND legacy_supplier_id = NEW.id;

          PERFORM set_config('shapeup.contact_sync_active', '0', true);
          RETURN NEW;
        ELSE
          -- Manual unlink: customer still exists; split back into customer + standalone vendor
          UPDATE public.contacts
          SET
            is_vendor = false,
            legacy_supplier_id = NULL,
            updated_at = now()
          WHERE business_id = NEW.business_id
            AND (legacy_customer_id = OLD.customer_id OR id = OLD.customer_id)
            AND legacy_supplier_id = NEW.id;

          SELECT CASE
            WHEN EXISTS (SELECT 1 FROM public.contacts WHERE id = NEW.id)
              THEN gen_random_uuid()
            ELSE NEW.id
          END INTO v_new_vendor_contact_id;

          INSERT INTO public.contacts (
            id,
            business_id,
            is_customer,
            is_vendor,
            is_other,
            name,
            phone,
            email,
            category,
            address_text,
            tax_id,
            legacy_supplier_id,
            created_at,
            updated_at
          )
          VALUES (
            v_new_vendor_contact_id,
            NEW.business_id,
            false,
            true,
            false,
            v_clean_name,
            v_phone,
            v_email,
            'General',
            v_addr,
            v_tax_id,
            NEW.id,
            COALESCE(NEW.created_at, now()),
            now()
          )
          ON CONFLICT (business_id, legacy_supplier_id) WHERE legacy_supplier_id IS NOT NULL DO UPDATE SET
            is_vendor = true,
            name = EXCLUDED.name,
            phone = EXCLUDED.phone,
            email = EXCLUDED.email,
            address_text = EXCLUDED.address_text,
            tax_id = EXCLUDED.tax_id,
            updated_at = now();

          PERFORM set_config('shapeup.contact_sync_active', '0', true);
          RETURN NEW;
        END IF;
      END IF;

      -- Regular standalone supplier insert or update
      SELECT id
      INTO v_contact
      FROM public.contacts
      WHERE business_id = NEW.business_id
        AND (legacy_supplier_id = NEW.id OR id = NEW.id)
      LIMIT 1;

      IF FOUND THEN
        UPDATE public.contacts
        SET
          is_vendor = true,
          legacy_supplier_id = NEW.id,
          name = v_clean_name,
          phone = v_phone,
          email = v_email,
          address_text = v_addr,
          tax_id = v_tax_id,
          updated_at = now()
        WHERE id = v_contact.id;
      ELSE
        INSERT INTO public.contacts (
          id,
          business_id,
          is_customer,
          is_vendor,
          is_other,
          name,
          phone,
          email,
          category,
          address_text,
          tax_id,
          legacy_supplier_id,
          created_at,
          updated_at
        )
        VALUES (
          NEW.id,
          NEW.business_id,
          false,
          true,
          false,
          v_clean_name,
          v_phone,
          v_email,
          'General',
          v_addr,
          v_tax_id,
          NEW.id,
          COALESCE(NEW.created_at, now()),
          now()
        )
        ON CONFLICT (id) DO UPDATE SET
          is_vendor = true,
          legacy_supplier_id = NEW.id,
          name = EXCLUDED.name,
          phone = EXCLUDED.phone,
          email = EXCLUDED.email,
          address_text = EXCLUDED.address_text,
          tax_id = EXCLUDED.tax_id,
          updated_at = now();
      END IF;
    END IF;

    PERFORM set_config('shapeup.contact_sync_active', '0', true);
    RETURN NEW;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('shapeup.contact_sync_active', '0', true);
    RAISE;
  END;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Update Parity Audit View (WITH (security_invoker = true))
-- ----------------------------------------------------------------------------

CREATE OR REPLACE VIEW public.v_contact_parity_audit
WITH (security_invoker = true) AS
SELECT
  b.id AS business_id,
  b.name AS business_name,
  COALESCE(cust.cnt, 0) AS customers_count,
  COALESCE(ct_cust.cnt, 0) AS contacts_customer_count,
  COALESCE(supp.cnt, 0) AS suppliers_count,
  COALESCE(ct_vend.cnt, 0) AS contacts_vendor_count,
  COALESCE(miss_c.cnt, 0) AS missing_customers,
  COALESCE(miss_s.cnt, 0) AS missing_suppliers,
  COALESCE(orph_c.cnt, 0) AS orphan_contact_customers,
  COALESCE(orph_s.cnt, 0) AS orphan_contact_suppliers,
  COALESCE(mis_c.cnt, 0) AS customer_field_mismatches,
  COALESCE(mis_s.cnt, 0) AS supplier_field_mismatches,
  COALESCE(dup_sc.cnt, 0) AS duplicate_supplier_customer_links,
  (
    COALESCE(cust.cnt, 0) = COALESCE(ct_cust.cnt, 0)
    AND COALESCE(supp.cnt, 0) = COALESCE(ct_vend.cnt, 0)
    AND COALESCE(miss_c.cnt, 0) = 0
    AND COALESCE(miss_s.cnt, 0) = 0
    AND COALESCE(orph_c.cnt, 0) = 0
    AND COALESCE(orph_s.cnt, 0) = 0
    AND COALESCE(mis_c.cnt, 0) = 0
    AND COALESCE(mis_s.cnt, 0) = 0
    AND COALESCE(dup_sc.cnt, 0) = 0
  ) AS is_100_percent_synced
FROM public.businesses b
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.customers c
  WHERE c.business_id = b.id
) cust ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.contacts ct
  WHERE ct.business_id = b.id
    AND ct.is_customer = true
) ct_cust ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.suppliers s
  WHERE s.business_id = b.id
) supp ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.contacts ct
  WHERE ct.business_id = b.id
    AND ct.is_vendor = true
) ct_vend ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.customers c
  WHERE c.business_id = b.id
    AND NOT EXISTS (
      SELECT 1 FROM public.contacts ct
      WHERE ct.business_id = c.business_id
        AND ct.legacy_customer_id = c.id
        AND ct.is_customer = true
    )
) miss_c ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.suppliers s
  WHERE s.business_id = b.id
    AND NOT EXISTS (
      SELECT 1 FROM public.contacts ct
      WHERE ct.business_id = s.business_id
        AND ct.legacy_supplier_id = s.id
        AND ct.is_vendor = true
    )
) miss_s ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.contacts ct
  WHERE ct.business_id = b.id
    AND ct.is_customer = true
    AND NOT EXISTS (
      SELECT 1 FROM public.customers c
      WHERE c.business_id = ct.business_id
        AND c.id = ct.legacy_customer_id
    )
) orph_c ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.contacts ct
  WHERE ct.business_id = b.id
    AND ct.is_vendor = true
    AND NOT EXISTS (
      SELECT 1 FROM public.suppliers s
      WHERE s.business_id = ct.business_id
        AND s.id = ct.legacy_supplier_id
    )
) orph_s ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.customers c
  JOIN public.contacts ct
    ON ct.business_id = c.business_id
   AND ct.legacy_customer_id = c.id
  WHERE c.business_id = b.id
    AND (
      COALESCE(NULLIF(BTRIM(c.name), ''), 'Tanpa Nama') IS DISTINCT FROM ct.name
      OR public.normalize_phone_id(c.phone) IS DISTINCT FROM public.normalize_phone_id(ct.phone)
      OR NULLIF(BTRIM(c.email), '') IS DISTINCT FROM NULLIF(BTRIM(ct.email), '')
      OR COALESCE(NULLIF(BTRIM(c.category), ''), 'General') IS DISTINCT FROM COALESCE(NULLIF(BTRIM(ct.category), ''), 'General')
      OR NULLIF(BTRIM(c.tax_id), '') IS DISTINCT FROM NULLIF(BTRIM(ct.tax_id), '')
      OR COALESCE(c.address_data, '{}'::jsonb) IS DISTINCT FROM COALESCE(ct.address_data, '{}'::jsonb)
      OR COALESCE(c.metadata, '{}'::jsonb) IS DISTINCT FROM COALESCE(ct.metadata, '{}'::jsonb)
    )
) mis_c ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM public.suppliers s
  JOIN public.contacts ct
    ON ct.business_id = s.business_id
   AND ct.legacy_supplier_id = s.id
  WHERE s.business_id = b.id
    AND (
      COALESCE(NULLIF(BTRIM(s.name), ''), 'Tanpa Nama') IS DISTINCT FROM ct.name
      OR public.normalize_phone_id(s.phone) IS DISTINCT FROM public.normalize_phone_id(ct.phone)
      OR NULLIF(BTRIM(s.email), '') IS DISTINCT FROM NULLIF(BTRIM(ct.email), '')
      OR NULLIF(BTRIM(s.address), '') IS DISTINCT FROM NULLIF(BTRIM(ct.address_text), '')
      OR NULLIF(BTRIM(s.tax_id), '') IS DISTINCT FROM NULLIF(BTRIM(ct.tax_id), '')
    )
) mis_s ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*)::bigint AS cnt
  FROM (
    SELECT s.customer_id
    FROM public.suppliers s
    WHERE s.business_id = b.id
      AND s.customer_id IS NOT NULL
    GROUP BY s.customer_id
    HAVING COUNT(*) > 1
  ) d
) dup_sc ON true;

GRANT SELECT ON public.v_contact_parity_audit TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. Reload PostgREST Schema Cache
-- ----------------------------------------------------------------------------

NOTIFY pgrst, 'reload schema';

