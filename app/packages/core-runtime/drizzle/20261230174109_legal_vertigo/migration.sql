ALTER TABLE "demo_email"."deliveries" DROP CONSTRAINT "deliveries_source_check", ADD CONSTRAINT "deliveries_source_check" CHECK ("source" in ('akros-order', 'b2b-request', 'facility-agenda', 'rent-reminder', 'storefront-inquiry', 'storefront-withdrawal', 'person-invitation'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "demo_email"."pending_deliveries"(
  p_limit integer,
  p_storefront_tenant_id uuid,
  p_storefront_legal_entity_id uuid,
  p_akros boolean DEFAULT false
) RETURNS TABLE (tenant_id uuid, legal_entity_id uuid, delivery_id text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_akros constant boolean := p_akros IS TRUE
    AND p_storefront_legal_entity_id <> '71000000-0000-4000-8000-000000000024'::uuid;
  v_payments_since timestamptz;
  v_since timestamptz;
  v_storefront_since timestamptz;
  v_limit integer := least(greatest(coalesce(p_limit, 0), 0), 100);
BEGIN
  IF NOT (SELECT r.rolsuper OR r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION 'demo_email.pending_deliveries must be owned by a role that bypasses row level security';
  END IF;
  SELECT s.value::timestamptz INTO v_since FROM demo_email.settings s WHERE s.key = 'enabled_since';
  IF v_since IS NULL THEN
    RAISE EXCEPTION 'demo_email.settings enabled_since is missing';
  END IF;
  -- Storefront orders and inquiries only from the instant the dispatcher began serving that company; none before.
  SELECT s.value::timestamptz INTO v_storefront_since FROM demo_email.settings s
  WHERE s.key = 'storefront_orders_since:' || p_storefront_legal_entity_id::text;

  -- Only an operator-created UTC instant enables payments. Serving a company never creates this setting.
  IF v_akros THEN
    SELECT s.value::timestamptz INTO v_payments_since FROM demo_email.settings s
    WHERE s.key = 'akros_payments_since:' || p_storefront_legal_entity_id::text
      AND s.value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
      AND pg_input_is_valid(s.value, 'timestamptz');
  END IF;

  -- A submission left in SENDING by a dead request: its scope is visited so it settles as UNKNOWN (never resent).
  RETURN QUERY
    SELECT d.tenant_id, d.legal_entity_id, d.dedupe_key FROM demo_email.deliveries d
    WHERE d.status = 'SENDING' AND d.updated_at < now() - interval '5 minutes'
    ORDER BY d.updated_at, d.dedupe_key LIMIT v_limit;

  IF to_regclass('finance_billing.reminders') IS NOT NULL THEN
    RETURN QUERY
      SELECT c.tenant_id, c.legal_entity_id, c.key FROM (
        SELECT s.tenant_id, s.legal_entity_id, 'rent-reminder:' || s.id AS key, s.created_at::timestamptz AS at
        FROM finance_billing.reminders s
        WHERE s.delivery_mode = 'EMAIL' AND s.created_at::timestamptz >= v_since
          AND coalesce(trim(s.recipient), '') <> ''
      ) c
      WHERE NOT EXISTS (SELECT 1 FROM demo_email.deliveries d
        WHERE d.tenant_id = c.tenant_id AND d.legal_entity_id = c.legal_entity_id AND d.dedupe_key = c.key
        AND (d.status <> 'RETRY' OR d.updated_at >= now() - make_interval(secs => least(60, 10 * power(2, least(d.attempts - 1, 3))))))
      ORDER BY c.at, c.key LIMIT v_limit;
  END IF;

  IF v_storefront_since IS NOT NULL AND to_regclass('demo_merchandise.orders') IS NOT NULL THEN
    RETURN QUERY
      SELECT c.tenant_id, c.legal_entity_id, c.key FROM (
        SELECT o.tenant_id, o.legal_entity_id, o.created_at, 'akros-order:' || o.id || ':' || e.event AS key
        FROM demo_merchandise.orders o
        CROSS JOIN LATERAL (
          SELECT v.event, v.at FROM (VALUES ('ORDER_CREATED', o.document->>'createdAt'),
            (CASE WHEN o.document->>'status' IN ('CONFIRMED', 'SHIPPED', 'DELIVERED', 'CANCELLED')
              THEN o.document->>'status' END, o.document->>'updatedAt')) v(event, at)
          UNION ALL
          SELECT CASE
            WHEN h->>'after' LIKE 'Zpracovává se%' OR h->>'after' LIKE 'Potvrzen%' THEN 'CONFIRMED'
            WHEN h->>'after' LIKE 'Předáno dopravci%' THEN 'SHIPPED'
            WHEN h->>'after' LIKE 'Dokončen%' THEN 'DELIVERED'
            WHEN h->>'after' LIKE 'Stornovan%' OR h->>'after' LIKE 'Zrušen%' THEN 'CANCELLED'
          END, h->>'at' FROM jsonb_array_elements(coalesce(o.document->'history', '[]'::jsonb)) h WHERE h->>'kind' = 'STATUS'
          UNION ALL
          SELECT CASE
            WHEN payment->>'status' = 'PAID'
              THEN 'PAYMENT_CONFIRMED'
            WHEN o.document->>'status' IN ('NEW', 'CONFIRMED')
              AND payment->>'method' IN ('BANK_TRANSFER_ADVANCE', 'ONLINE_GATEWAY')
              AND payment->>'status' IN ('PENDING', 'UNPAID')
              AND NOT (o.document @? '$.shipping ? (@.method == "TOPTRANS" && @.priceMinor == 0 && @.fromMinor > 0)')
              THEN 'PAYMENT_PENDING'
          END, o.document->>'updatedAt'
          FROM (VALUES (o.document->'payment')) AS selection(payment)
          WHERE v_akros AND NOT (o.document ? 'demoCleanup') AND o.document->>'status' <> 'CANCELLED'
            AND o.created_at >= v_payments_since AND (o.document->>'createdAt')::timestamptz >= v_payments_since
            AND payment->>'provider' IS DISTINCT FROM 'MOCK_HOSTED'
            AND (payment->>'method' <> 'ONLINE_GATEWAY' OR (payment->>'provider' = 'COMGATE'
              AND (payment->>'providerRef') COLLATE "C" ~ '^[A-Za-z0-9._~-]{1,64}$'))
          UNION ALL
          -- One e-mail per ERP document whose PDF arrived; its link needs the order's secret submission id.
          SELECT 'ERP_DOCUMENT:' || (doc->>'kind') || ':' || (doc->>'number'),
            coalesce(doc->>'issuedAt', o.document->'erpState'->>'observedAt')
          FROM jsonb_array_elements(coalesce(o.document->'erpState'->'documents', '[]'::jsonb)) doc
          WHERE NOT v_akros AND doc->'file' IS NOT NULL AND coalesce(o.document->>'clientRequestId', '') <> ''
        ) e
        WHERE o.tenant_id = p_storefront_tenant_id AND o.legal_entity_id = p_storefront_legal_entity_id
          AND o.channel = 'STOREFRONT' AND o.created_at >= v_storefront_since
          AND coalesce(trim(o.document->'contact'->>'email'), '') <> '' AND e.event IS NOT NULL
          -- Filter before paging: ERP-only notices and stale confirmations never get ledger rows.
          AND (NOT v_akros OR e.event NOT IN ('SHIPPED', 'DELIVERED', 'CANCELLED'))
          AND (NOT v_akros OR e.event = 'ORDER_CREATED' OR o.document->>'status' <> 'CANCELLED')
          AND (o.document->'demoCleanup'->>'at' IS NULL OR e.at::timestamptz < (o.document->'demoCleanup'->>'at')::timestamptz)
        GROUP BY o.tenant_id, o.legal_entity_id, o.created_at, o.id, e.event
      ) c
      WHERE NOT EXISTS (SELECT 1 FROM demo_email.deliveries d
        WHERE d.tenant_id = c.tenant_id AND d.legal_entity_id = c.legal_entity_id AND d.dedupe_key = c.key
        AND (d.status <> 'RETRY' OR d.updated_at >= now() - make_interval(secs => least(60, 10 * power(2, least(d.attempts - 1, 3))))))
      ORDER BY c.created_at, c.key LIMIT v_limit;
  END IF;

  IF v_storefront_since IS NOT NULL AND to_regclass('demo_merchandise.withdrawals') IS NOT NULL THEN
    RETURN QUERY
      SELECT c.tenant_id, c.legal_entity_id, c.key FROM (
        SELECT w.tenant_id, w.legal_entity_id,
          'storefront-withdrawal:' || w.id AS key,
          w.submitted_at AS at
        FROM demo_merchandise.withdrawals w
        WHERE w.tenant_id = p_storefront_tenant_id AND w.legal_entity_id = p_storefront_legal_entity_id
          AND w.submitted_at >= v_storefront_since
      ) c
      WHERE NOT EXISTS (SELECT 1 FROM demo_email.deliveries d
        WHERE d.tenant_id = c.tenant_id AND d.legal_entity_id = c.legal_entity_id AND d.dedupe_key = c.key
        AND (d.status <> 'RETRY' OR d.updated_at >= now() - make_interval(secs => least(60, 10 * power(2, least(d.attempts - 1, 3))))))
      ORDER BY c.at, c.key LIMIT v_limit;
  END IF;

  IF v_storefront_since IS NOT NULL AND to_regclass('work_tasks.work_states') IS NOT NULL THEN
    RETURN QUERY
      SELECT c.tenant_id, c.legal_entity_id, c.key FROM (
        SELECT s.tenant_id, s.legal_entity_id,
          'storefront-inquiry:' || (t->'ref'->>'resourceId') AS key,
          (t->>'createdAt')::timestamptz AS at
        FROM work_tasks.work_states s, jsonb_array_elements(coalesce(s.state->'tasks', '[]'::jsonb)) t
        WHERE s.tenant_id = p_storefront_tenant_id AND s.legal_entity_id = p_storefront_legal_entity_id
          AND t->'storefrontInquiry' IS NOT NULL AND (t->>'createdAt')::timestamptz >= v_storefront_since
      ) c
      WHERE NOT EXISTS (SELECT 1 FROM demo_email.deliveries d
        WHERE d.tenant_id = c.tenant_id AND d.legal_entity_id = c.legal_entity_id AND d.dedupe_key = c.key
        AND (d.status <> 'RETRY' OR d.updated_at >= now() - make_interval(secs => least(60, 10 * power(2, least(d.attempts - 1, 3))))))
      ORDER BY c.at, c.key LIMIT v_limit;
  END IF;

  IF to_regclass('work_tasks.work_states') IS NOT NULL THEN
    RETURN QUERY
      SELECT c.tenant_id, c.legal_entity_id, c.key FROM (
        SELECT s.tenant_id, s.legal_entity_id,
          'b2b-request:' || (t->'ref'->>'resourceId') AS key,
          (t->>'updatedAt')::timestamptz AS at
        FROM work_tasks.work_states s, jsonb_array_elements(coalesce(s.state->'tasks', '[]'::jsonb)) t
        WHERE s.tenant_id = p_storefront_tenant_id AND s.legal_entity_id = p_storefront_legal_entity_id
          AND t->>'state' = 'CANCELLED'
          AND t->>'title' LIKE 'Žádost o B2B účet:%'
          AND (t->>'updatedAt')::timestamptz >= v_since
      ) c
      WHERE NOT EXISTS (SELECT 1 FROM demo_email.deliveries d
        WHERE d.tenant_id = c.tenant_id AND d.legal_entity_id = c.legal_entity_id AND d.dedupe_key = c.key
        AND (d.status <> 'RETRY' OR d.updated_at >= now() - make_interval(secs => least(60, 10 * power(2, least(d.attempts - 1, 3))))))
      ORDER BY c.at, c.key LIMIT v_limit;
  END IF;

  -- Discovery returns IDs only; the scoped reader joins the exact provider verification after commit.
  IF to_regclass('core.person_invitations') IS NOT NULL THEN
    RETURN QUERY
      SELECT i.tenant_id, i.legal_entity_id, 'person-invitation:' || i.invitation_id::text
      FROM core.person_invitations i
      JOIN auth.verification v ON v.id = i.verification_id AND v.value = i.provider_subject_id
      WHERE i.created_at >= v_since AND i.expires_at > now() AND v.expires_at > now()
        AND v.identifier ~ '^reset-password:[A-Za-z0-9_-]{43}$'
        AND NOT EXISTS (SELECT 1 FROM demo_email.deliveries d
          WHERE d.tenant_id = i.tenant_id AND d.legal_entity_id = i.legal_entity_id
            AND d.dedupe_key = 'person-invitation:' || i.invitation_id::text
            AND (d.status <> 'RETRY' OR d.updated_at >= now() - make_interval(secs => least(60, 10 * power(2, least(d.attempts - 1, 3))))))
      ORDER BY i.created_at, i.invitation_id LIMIT v_limit;
  END IF;

  IF to_regclass('facility_operations.agenda_states') IS NOT NULL THEN
    -- At most one pending batch per person: only after e-mail opt-in, mandatory categories always, optional ones when chosen
    -- (AGENDA_MANDATORY_EMAIL_CATEGORIES / AGENDA_OPTIONAL_EMAIL_CATEGORIES in @app/email-delivery/contract).
    RETURN QUERY
      SELECT s.tenant_id, s.legal_entity_id, 'facility-agenda:' || (p->'principal'->>'principalId') || ':' || batch.at
      FROM facility_operations.agenda_states s
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(s.state->'preferences', '[]'::jsonb)) p
      CROSS JOIN LATERAL (
        SELECT n->>'createdAt' AS at FROM jsonb_array_elements(coalesce(s.state->'notifications', '[]'::jsonb)) n
        WHERE n->'recipient'->>'principalId' = p->'principal'->>'principalId'
          AND (n->>'createdAt')::timestamptz >= greatest(v_since, coalesce(p->>'emailSince', p->>'updatedAt')::timestamptz)
          AND ('["ASSIGNED","OVERDUE"]'::jsonb ? (n->>'category')
            OR coalesce(p->'emailCategories', '["DEADLINE","CHANGE"]'::jsonb) ? (n->>'category'))
          AND NOT EXISTS (SELECT 1 FROM demo_email.deliveries d
            WHERE d.tenant_id = s.tenant_id AND d.legal_entity_id = s.legal_entity_id
              AND d.dedupe_key = 'facility-agenda:' || (p->'principal'->>'principalId') || ':' || (n->>'createdAt')
              AND (d.status <> 'RETRY' OR d.updated_at >= now() - make_interval(secs => least(60, 10 * power(2, least(d.attempts - 1, 3))))))
        GROUP BY n->>'createdAt' ORDER BY n->>'createdAt' LIMIT 1
      ) batch
      WHERE s.agenda = 'agenda' AND (p->>'emailOptIn')::boolean IS TRUE
        AND coalesce(trim((SELECT u.email FROM core.principal_auth_bindings b JOIN auth."user" u ON u.id = b.provider_subject_id
          WHERE b.principal_id::text = p->'principal'->>'principalId' AND b.tenant_id = s.tenant_id
            AND b.status = 'active' ORDER BY b.created_at LIMIT 1)), '') <> ''
      ORDER BY batch.at, p->'principal'->>'principalId' LIMIT v_limit;
  END IF;
END;
$$;
