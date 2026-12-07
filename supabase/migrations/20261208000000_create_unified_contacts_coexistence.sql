-- ============================================================================
-- Migration: Phase 1 Unified Contacts Co-Existence (Expand + Bidirectional Sync)
-- Description:
--   Implements Multi-Schema-Version Coexistence (InVerDa / Expand-and-Contract)
--   so `public.contacts` runs 100% bidirectionally alongside `public.customers`
--   and `public.suppliers` with ZERO breaking changes to existing modules/RPCs.
--
--   Includes:
--   1. Deterministic pure SQL helpers (`normalize_phone_id`, `format_address_data_to_text`)
--   2. `public.contacts` table, partial indexes, GIN indexes, & multi-tenant RLS
--   3. Non-breaking relaxation of `suppliers_business_id_name_key` & safe 1:1 link index
--   4. Idempotent historical backfill (`customers` + `suppliers` -> `contacts`)
--   5. Bidirectional ACID sync triggers guarded by `shapeup.contact_sync_active`
--   6. `public.v_contact_parity_audit` (`WITH (security_invoker = true)`)
--   7. Schema cache reload (`NOTIFY pgrst, 'reload schema'`)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Pure SQL Helpers
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.normalize_phone_id(raw_phone text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_clean text;
BEGIN
  IF raw_phone IS NULL THEN
    RETURN NULL;
  END IF;

  v_clean := regexp_replace(raw_phone, '\D', '', 'g');
  IF v_clean = '' THEN
    RETURN NULL;
  END IF;

  IF v_clean LIKE '0062%' THEN
    v_clean := '62' || substr(v_clean, 5);
  ELSIF v_clean LIKE '0%' THEN
    v_clean := '62' || substr(v_clean, 2);
  ELSIF v_clean LIKE '8%' THEN
    v_clean := '62' || v_clean;
  END IF;

  RETURN NULLIF(v_clean, '');
END;
$$;

CREATE OR REPLACE FUNCTION public.format_address_data_to_text(addr jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
BEGIN
  IF addr IS NULL OR jsonb_typeof(addr) <> 'object' THEN
    RETURN NULL;
  END IF;

  RETURN NULLIF(
    concat_ws(
      ', ',
      NULLIF(BTRIM(addr->>'address_line1'), ''),
      NULLIF(BTRIM(addr->>'address_line2'), ''),
      NULLIF(BTRIM(addr->>'subdistrict'), ''),
      NULLIF(BTRIM(addr->>'city'), ''),
      NULLIF(BTRIM(addr->>'state'), ''),
      NULLIF(BTRIM(addr->>'postcode'), ''),
      NULLIF(BTRIM(addr->>'country'), '')
    ),
    ''
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Unified Contacts Table, Indexes, RLS, and Grants
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.contacts (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id            uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,

  -- Multi-Role Flags
  is_customer            boolean NOT NULL DEFAULT true,
  is_vendor              boolean NOT NULL DEFAULT false,
  is_other               boolean NOT NULL DEFAULT false,
  contact_type           text NOT NULL DEFAULT 'individual'
                         CHECK (contact_type IN ('individual', 'company')),
  parent_contact_id      uuid REFERENCES public.contacts(id) ON DELETE SET NULL,

  -- Core Identity (Bidirectionally synced with customers & suppliers)
  name                   text NOT NULL,
  phone                  text,
  email                  text,
  category               text DEFAULT 'General',
  address_text           text,
  address_data           jsonb DEFAULT NULL,
  metadata               jsonb DEFAULT '{}'::jsonb,

  -- B2B / Procurement / Accounting Attributes
  tax_id                 text,
  payment_terms_days     integer NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  credit_limit           numeric NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  bank_accounts          jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_ar_account_id  uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  default_ap_account_id  uuid REFERENCES public.accounts(id) ON DELETE SET NULL,

  -- Co-Existence Bridge Columns (Transition Phases 1-3)
  legacy_customer_id     uuid,
  legacy_supplier_id     uuid,

  -- Lifecycle
  archived_at            timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT contacts_must_have_role CHECK (is_customer OR is_vendor OR is_other)
);

-- Role-Scoped Partial Indexes with Deterministic (name, id) Tie-Breaker
CREATE INDEX IF NOT EXISTS idx_contacts_biz_customer
  ON public.contacts (business_id, name, id)
  WHERE is_customer = true AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_biz_vendor
  ON public.contacts (business_id, name, id)
  WHERE is_vendor = true AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_biz_all_active
  ON public.contacts (business_id, name, id)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_biz_phone
  ON public.contacts (business_id, phone)
  WHERE phone IS NOT NULL AND phone <> '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_contacts_legacy_customer
  ON public.contacts (business_id, legacy_customer_id)
  WHERE legacy_customer_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_contacts_legacy_supplier
  ON public.contacts (business_id, legacy_supplier_id)
  WHERE legacy_supplier_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_marketplace_profiles
  ON public.contacts USING GIN ((metadata->'marketplace_profiles'));

CREATE INDEX IF NOT EXISTS idx_contacts_address_data
  ON public.contacts USING GIN (address_data);

CREATE INDEX IF NOT EXISTS idx_contacts_parent_id
  ON public.contacts (parent_contact_id)
  WHERE parent_contact_id IS NOT NULL;

-- Multi-Tenant RLS Policy (AGENTS.md Rule #15)
ALTER TABLE public.contacts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can manage their business contacts" ON public.contacts;
CREATE POLICY "Users can manage their business contacts" ON public.contacts
  FOR ALL TO authenticated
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

GRANT SELECT, INSERT, UPDATE, DELETE ON public.contacts TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Non-Breaking Suppliers Constraint Relaxation & Safe 1:1 Link Index
-- ----------------------------------------------------------------------------

ALTER TABLE public.suppliers DROP CONSTRAINT IF EXISTS suppliers_business_id_name_key;
CREATE INDEX IF NOT EXISTS idx_suppliers_biz_name ON public.suppliers (business_id, name, id);

DO $$
DECLARE
  v_dup_count bigint;
BEGIN
  SELECT COUNT(*) INTO v_dup_count
  FROM (
    SELECT business_id, customer_id
    FROM public.suppliers
    WHERE customer_id IS NOT NULL
    GROUP BY business_id, customer_id
    HAVING COUNT(*) > 1
  ) dup;

  IF v_dup_count = 0 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS uq_suppliers_biz_customer
      ON public.suppliers (business_id, customer_id)
      WHERE customer_id IS NOT NULL;
  ELSE
    CREATE INDEX IF NOT EXISTS idx_suppliers_biz_customer
      ON public.suppliers (business_id, customer_id)
      WHERE customer_id IS NOT NULL;
    RAISE NOTICE 'Found % duplicate (business_id, customer_id) links in public.suppliers; created non-unique index instead. Inspect v_contact_parity_audit.', v_dup_count;
  END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Idempotent Backfill (customers + suppliers -> contacts)
-- ----------------------------------------------------------------------------

DO $$
BEGIN
  PERFORM set_config('shapeup.contact_sync_active', '1', true);

  -- Step A: Backfill all customers into contacts (preserving customer UUID)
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
    legacy_customer_id,
    created_at,
    updated_at
  )
  SELECT
    c.id,
    c.business_id,
    true,
    false,
    false,
    COALESCE(NULLIF(BTRIM(c.name), ''), 'Tanpa Nama'),
    public.normalize_phone_id(c.phone),
    NULLIF(BTRIM(c.email), ''),
    COALESCE(NULLIF(BTRIM(c.category), ''), 'General'),
    public.format_address_data_to_text(c.address_data),
    c.address_data,
    COALESCE(c.metadata, '{}'::jsonb),
    c.id,
    COALESCE((to_jsonb(c)->>'created_at')::timestamptz, now()),
    COALESCE((to_jsonb(c)->>'updated_at')::timestamptz, (to_jsonb(c)->>'created_at')::timestamptz, now())
  FROM public.customers c
  ON CONFLICT (id) DO NOTHING;

  -- Step B: Merge linked suppliers (customer_id IS NOT NULL) into matching customer contact
  WITH latest_linked_suppliers AS (
    SELECT DISTINCT ON (s.business_id, s.customer_id)
      s.id,
      s.business_id,
      s.customer_id,
      NULLIF(BTRIM(s.name), '') AS clean_name,
      NULLIF(BTRIM(s.email), '') AS clean_email,
      public.normalize_phone_id(s.phone) AS clean_phone,
      NULLIF(BTRIM(s.address), '') AS clean_address,
      COALESCE(s.updated_at, s.created_at, now()) AS s_updated_at
    FROM public.suppliers s
    WHERE s.customer_id IS NOT NULL
    ORDER BY s.business_id, s.customer_id, s.updated_at DESC NULLS LAST, s.created_at DESC NULLS LAST, s.id ASC
  )
  UPDATE public.contacts ct
  SET
    is_vendor = true,
    legacy_supplier_id = COALESCE(ct.legacy_supplier_id, lls.id),
    email = COALESCE(NULLIF(BTRIM(ct.email), ''), lls.clean_email),
    phone = COALESCE(NULLIF(BTRIM(ct.phone), ''), lls.clean_phone),
    address_text = COALESCE(NULLIF(BTRIM(ct.address_text), ''), lls.clean_address),
    updated_at = GREATEST(ct.updated_at, lls.s_updated_at)
  FROM latest_linked_suppliers lls
  WHERE ct.business_id = lls.business_id
    AND ct.legacy_customer_id = lls.customer_id
    AND (
      ct.is_vendor = false
      OR ct.legacy_supplier_id IS NULL
      OR ct.email IS NULL
      OR ct.phone IS NULL
      OR ct.address_text IS NULL
    );

  -- Reconcile linked legacy customers/suppliers so parity view starts at 0 mismatch
  -- Enrich customer email/phone (phone only if no collision on UNIQUE(business_id, phone))
  UPDATE public.customers c
  SET
    email = COALESCE(NULLIF(BTRIM(c.email), ''), ct.email),
    phone = CASE
      WHEN public.normalize_phone_id(c.phone) IS NOT NULL THEN c.phone
      WHEN ct.phone IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.customers c2
        WHERE c2.business_id = c.business_id
          AND c2.phone = ct.phone
          AND c2.id <> c.id
      ) THEN ct.phone
      ELSE c.phone
    END
  FROM public.contacts ct
  WHERE ct.business_id = c.business_id
    AND ct.legacy_customer_id = c.id
    AND ct.is_vendor = true
    AND (
      (NULLIF(BTRIM(c.email), '') IS NULL AND ct.email IS NOT NULL)
      OR (public.normalize_phone_id(c.phone) IS NULL AND ct.phone IS NOT NULL)
    );

  -- Align linked suppliers to merged contact fields
  UPDATE public.suppliers s
  SET
    name = ct.name,
    email = ct.email,
    phone = ct.phone,
    address = COALESCE(ct.address_text, s.address),
    updated_at = now()
  FROM public.contacts ct
  WHERE ct.business_id = s.business_id
    AND ct.legacy_supplier_id = s.id
    AND ct.is_customer = true
    AND (
      BTRIM(s.name) IS DISTINCT FROM BTRIM(ct.name)
      OR NULLIF(BTRIM(s.email), '') IS DISTINCT FROM ct.email
      OR public.normalize_phone_id(s.phone) IS DISTINCT FROM ct.phone
      OR NULLIF(BTRIM(s.address), '') IS DISTINCT FROM ct.address_text
    );

  -- Step C: Insert remaining unlinked suppliers as vendor-only contacts (preserving supplier UUID)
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
    legacy_supplier_id,
    created_at,
    updated_at
  )
  SELECT
    s.id,
    s.business_id,
    false,
    true,
    false,
    COALESCE(NULLIF(BTRIM(s.name), ''), 'Tanpa Nama'),
    public.normalize_phone_id(s.phone),
    NULLIF(BTRIM(s.email), ''),
    'General',
    NULLIF(BTRIM(s.address), ''),
    s.id,
    COALESCE(s.created_at, now()),
    COALESCE(s.updated_at, s.created_at, now())
  FROM public.suppliers s
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.contacts ct
    WHERE ct.business_id = s.business_id
      AND ct.legacy_supplier_id = s.id
  )
  ON CONFLICT (id) DO NOTHING;

  PERFORM set_config('shapeup.contact_sync_active', '0', true);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('shapeup.contact_sync_active', '0', true);
  RAISE;
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Bidirectional ACID Sync Triggers (Transaction-Local Recursion Guard)
-- ----------------------------------------------------------------------------

-- 5A. BEFORE INSERT OR UPDATE ON public.contacts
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

-- 5B. AFTER INSERT OR UPDATE OR DELETE ON public.contacts -> customers & suppliers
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
        NEW.address_data,
        COALESCE(NEW.metadata, '{}'::jsonb)
      )
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        phone = EXCLUDED.phone,
        email = EXCLUDED.email,
        category = EXCLUDED.category,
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
        now()
      )
      ON CONFLICT (id) DO UPDATE SET
        customer_id = EXCLUDED.customer_id,
        name = EXCLUDED.name,
        email = EXCLUDED.email,
        phone = EXCLUDED.phone,
        address = EXCLUDED.address,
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

-- 5C. AFTER INSERT OR UPDATE OR DELETE ON public.customers -> contacts (+ linked supplier)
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

-- 5D. AFTER INSERT OR UPDATE OR DELETE ON public.suppliers -> contacts (+ linked customer)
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
  v_clean_name text;
  v_cust_exists boolean;
  v_phone_safe boolean;
  v_merged_name text := NULL;
  v_merged_phone text := NULL;
  v_merged_email text := NULL;
  v_merged_addr text := NULL;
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
          tax_id = COALESCE(tax_id, v_prev_tax_id),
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
        RETURNING name, phone, email, address_text
        INTO v_merged_name, v_merged_phone, v_merged_email, v_merged_addr;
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
            v_prev_tax_id,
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
            updated_at = now()
          RETURNING name, phone, email, address_text
          INTO v_merged_name, v_merged_phone, v_merged_email, v_merged_addr;
        END IF;
      END IF;

      -- Propagate back to public.customers & back-align public.suppliers for 100% parity
      IF v_merged_name IS NOT NULL THEN
        UPDATE public.customers
        SET
          name = v_merged_name,
          email = COALESCE(v_merged_email, email),
          phone = CASE WHEN v_phone_safe THEN v_phone ELSE phone END
        WHERE id = NEW.customer_id
          AND business_id = NEW.business_id;

        IF BTRIM(NEW.name) IS DISTINCT FROM BTRIM(v_merged_name)
           OR public.normalize_phone_id(NEW.phone) IS DISTINCT FROM v_merged_phone
           OR NULLIF(BTRIM(NEW.email), '') IS DISTINCT FROM v_merged_email
           OR NULLIF(BTRIM(NEW.address), '') IS DISTINCT FROM v_merged_addr THEN
          UPDATE public.suppliers
          SET
            name = v_merged_name,
            phone = v_merged_phone,
            email = v_merged_email,
            address = v_merged_addr,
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

-- Attach Triggers Cleanly (Idempotent)
DROP TRIGGER IF EXISTS trg_contacts_before_write ON public.contacts;
CREATE TRIGGER trg_contacts_before_write
  BEFORE INSERT OR UPDATE ON public.contacts
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_contacts_before_write();

DROP TRIGGER IF EXISTS trg_sync_contact_to_legacy ON public.contacts;
CREATE TRIGGER trg_sync_contact_to_legacy
  AFTER INSERT OR UPDATE OR DELETE ON public.contacts
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_contact_to_legacy();

DROP TRIGGER IF EXISTS trg_sync_customer_to_contact ON public.customers;
CREATE TRIGGER trg_sync_customer_to_contact
  AFTER INSERT OR UPDATE OR DELETE ON public.customers
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_customer_to_contact();

DROP TRIGGER IF EXISTS trg_sync_supplier_to_contact ON public.suppliers;
CREATE TRIGGER trg_sync_supplier_to_contact
  AFTER INSERT OR UPDATE OR DELETE ON public.suppliers
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_supplier_to_contact();

-- ----------------------------------------------------------------------------
-- 6. Parity Audit View (WITH (security_invoker = true))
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
-- 7. Reload PostgREST Schema Cache
-- ----------------------------------------------------------------------------

NOTIFY pgrst, 'reload schema';
