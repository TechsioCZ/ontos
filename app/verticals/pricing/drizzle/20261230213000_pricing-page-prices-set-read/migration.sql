SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- A page asked the one-item lookup for every Variant, and each call proved the Tenant's Currency Support again and
-- found the same Price five times. Prove the support once per instant and each Price once. Only a complete answer is
-- given here: one proven Current Price, or proven absence. Whatever else a key holds (an invalid key or currency, an
-- incomplete schedule, competing or unusable Prices) is still answered by the one-item lookup, which owns it.
-- Same caller rights, same row-level security, one statement snapshot, answers in the order asked.
CREATE OR REPLACE FUNCTION pricing.lookup_exact_current_prices_v1(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_inputs jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_observed_at timestamptz := pg_catalog.statement_timestamp();
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Pricing exact Price lookup scope mismatch' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH asked AS MATERIALIZED (
    SELECT question.position,
           question.input,
           question.input -> 'exactKey' AS exact_key,
           question.input #>> '{exactKey,currencyCode}' AS currency_code,
           instant.effective_at,
           basis.quantity AS basis_quantity,
           pricing.price_identity_hash_v1(
             question.input #> '{exactKey,catalogSelection}',
             question.input #>> '{exactKey,commercialScope,channelId}',
             question.input #>> '{exactKey,commercialScope,marketId}',
             question.input #>> '{exactKey,currencyCode}',
             question.input #> '{exactKey,unitBasis,unitRef}',
             basis.quantity,
             question.input #> '{exactKey,priceGroupSelector}'
           ) AS identity_hash,
           pg_catalog.jsonb_build_object(
             'effectiveAt', pg_catalog.to_char(
               instant.effective_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
             ),
             'exactKey', question.input -> 'exactKey'
           ) AS request
      FROM pg_catalog.jsonb_array_elements(p_inputs) WITH ORDINALITY AS question(input, position)
     CROSS JOIN LATERAL (SELECT (question.input ->> 'effectiveAt')::timestamptz AS effective_at) AS instant
     CROSS JOIN LATERAL (
       SELECT (question.input #>> '{exactKey,unitBasis,quantity}')::numeric(38, 9) AS quantity
     ) AS basis
  ), support AS MATERIALIZED (
    SELECT instant.effective_at,
           root.support_id,
           head.schedule_revision,
           state.revision_id,
           state.supported_currencies,
           state.next_boundary
      FROM (SELECT DISTINCT question.effective_at FROM asked AS question) AS instant
     CROSS JOIN LATERAL (
       SELECT count(*) AS root_count, min(stored.currency_support_id::text)::uuid AS support_id
         FROM pricing.currency_support_roots AS stored
        WHERE stored.tenant_id = p_tenant_id
     ) AS root
      JOIN pricing.currency_support_schedule_heads AS head
        ON head.tenant_id = p_tenant_id
       AND head.currency_support_id = root.support_id
     CROSS JOIN LATERAL (
       SELECT count(revision.currency_support_revision_id) FILTER (WHERE period.is_current) AS current_count,
              (min(revision.currency_support_revision_id::text) FILTER (WHERE period.is_current))::uuid AS revision_id,
              (min(revision.supported_currencies::text) FILTER (WHERE period.is_current))::jsonb
                AS supported_currencies,
              least(
                min(entry.effective_from) FILTER (WHERE entry.effective_from > v_observed_at),
                min(entry.effective_to) FILTER (WHERE entry.effective_to > v_observed_at)
              ) AS next_boundary
         FROM pricing.currency_support_schedule_entries AS entry
        CROSS JOIN LATERAL (
          SELECT entry.effective_from <= instant.effective_at
             AND (entry.effective_to IS NULL OR instant.effective_at < entry.effective_to) AS is_current
        ) AS period
         LEFT JOIN pricing.currency_support_value_revisions AS revision
           ON revision.tenant_id = entry.tenant_id
          AND revision.currency_support_id = entry.currency_support_id
          AND revision.currency_support_revision_id = entry.currency_support_revision_id
        WHERE entry.tenant_id = p_tenant_id
          AND entry.currency_support_id = root.support_id
          AND entry.currency_support_schedule_revision_id = head.currency_support_schedule_revision_id
     ) AS state
     WHERE root.root_count = 1
       AND state.current_count = 1
  ), evaluated AS MATERIALIZED (
    SELECT question.position,
           question.input,
           question.request,
           question.exact_key,
           question.effective_at,
           coalesce(
             question.exact_key #>> '{catalogSelection,productRef,tenantId}' = p_tenant_id::text
             AND question.exact_key #>> '{catalogSelection,variantRef,tenantId}' = p_tenant_id::text
             AND question.exact_key #>> '{commercialScope,sellingLegalEntityId}' = p_legal_entity_id::text
             AND question.exact_key #>> '{unitBasis,unitRef,tenantId}' = p_tenant_id::text
             AND (
               question.exact_key #>> '{priceGroupSelector,kind}' IS DISTINCT FROM 'PRICE_GROUP'
               OR question.exact_key #>> '{priceGroupSelector,priceGroupRef,tenantId}' = p_tenant_id::text
             )
             AND question.exact_key #>> '{unitBasis,unitRef,resourceType}' = 'commerce.catalog.product-unit'
             AND question.basis_quantity > 0
             AND question.effective_at <= v_observed_at
             AND support.supported_currencies ? question.currency_code
             AND (
               matched.price_count = 0
               OR (
                 matched.price_count = 1
                 AND head.price_schedule_revision_id IS NOT NULL
                 AND schedule.entry_count > 0
                 AND (
                   schedule.current_count = 0
                   OR (
                     schedule.current_count = 1
                     AND provenance.source_count = 1
                     AND provenance.usable_source_count = 1
                     AND revision.currency_code = question.currency_code
                     AND revision.monetary_boundary = 'PRE_TAX'
                     AND revision.amount >= 0
                   )
                 )
               )
             ),
             false
           ) AS is_proven,
           matched.price_count,
           matched.price_id,
           head.price_schedule_revision_id,
           head.schedule_revision,
           schedule.entries,
           schedule.current_count,
           schedule.effective_from,
           schedule.effective_to,
           revision.price_revision_id,
           revision.revision_number,
           revision.amount,
           revision.currency_code,
           revision.monetary_boundary,
           provenance.source_count,
           provenance.usable_source_count,
           support.support_id,
           support.revision_id AS support_revision_id,
           support.schedule_revision AS support_schedule_revision,
           support.supported_currencies,
           least(schedule.next_boundary, support.next_boundary) AS next_boundary
      FROM asked AS question
      LEFT JOIN support ON support.effective_at = question.effective_at
     -- The indexed identity narrows; every column of the key still decides.
     CROSS JOIN LATERAL (
       SELECT count(*) AS price_count, min(price.price_id::text)::uuid AS price_id
         FROM pricing.prices AS price
        WHERE price.tenant_id = p_tenant_id
          AND price.legal_entity_id = p_legal_entity_id
          AND pricing.price_identity_hash_v1(
                price.catalog_selection, price.channel_id, price.market_id, price.currency_code,
                price.unit_ref, price.basis_quantity, price.price_group_selector
              ) = question.identity_hash
          AND price.catalog_selection = question.exact_key -> 'catalogSelection'
          AND price.channel_id = question.exact_key #>> '{commercialScope,channelId}'
          AND price.market_id = question.exact_key #>> '{commercialScope,marketId}'
          AND price.currency_code = question.currency_code
          AND price.unit_ref = question.exact_key #> '{unitBasis,unitRef}'
          AND price.basis_quantity = question.basis_quantity
          AND price.price_group_selector = question.exact_key -> 'priceGroupSelector'
     ) AS matched
      LEFT JOIN pricing.price_schedule_heads AS head
        ON head.tenant_id = p_tenant_id
       AND head.legal_entity_id = p_legal_entity_id
       AND head.price_id = matched.price_id
     CROSS JOIN LATERAL (
       SELECT count(*) AS entry_count,
              coalesce(pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                  'priceRevisionId', entry.price_revision_id,
                  'effectiveFrom', entry.effective_from,
                  'effectiveTo', entry.effective_to
                ) ORDER BY entry.effective_from, entry.price_revision_id
              ), '[]'::jsonb) AS entries,
              count(*) FILTER (WHERE period.is_current) AS current_count,
              (min(entry.price_revision_id::text) FILTER (WHERE period.is_current))::uuid AS current_revision_id,
              min(entry.effective_from) FILTER (WHERE period.is_current) AS effective_from,
              min(entry.effective_to) FILTER (WHERE period.is_current) AS effective_to,
              least(
                min(entry.effective_from) FILTER (WHERE entry.effective_from > v_observed_at),
                min(entry.effective_to) FILTER (WHERE entry.effective_to > v_observed_at)
              ) AS next_boundary
         FROM pricing.price_schedule_entries AS entry
        CROSS JOIN LATERAL (
          SELECT entry.effective_from <= question.effective_at
             AND (entry.effective_to IS NULL OR question.effective_at < entry.effective_to) AS is_current
        ) AS period
        WHERE entry.tenant_id = p_tenant_id
          AND entry.legal_entity_id = p_legal_entity_id
          AND entry.price_id = matched.price_id
          AND entry.price_schedule_revision_id = head.price_schedule_revision_id
     ) AS schedule
      LEFT JOIN pricing.price_revisions AS revision
        ON revision.tenant_id = p_tenant_id
       AND revision.legal_entity_id = p_legal_entity_id
       AND revision.price_id = matched.price_id
       AND revision.price_revision_id = schedule.current_revision_id
     CROSS JOIN LATERAL (
       SELECT count(*) AS source_count,
              count(*) FILTER (
                WHERE assertion.source_authority_ref <> 'legacy:unverified:not-asserted'
                  AND assertion.source_effective_at <= question.effective_at
                  AND assertion.owner_business_effective_at <= question.effective_at
              ) AS usable_source_count
         FROM pricing.price_source_assertions AS assertion
        WHERE assertion.tenant_id = p_tenant_id
          AND assertion.legal_entity_id = p_legal_entity_id
          AND assertion.price_id = matched.price_id
          AND assertion.price_revision_id = schedule.current_revision_id
     ) AS provenance
  ), answered AS (
    SELECT proven.position,
           CASE WHEN proven.current_count = 1 THEN pg_catalog.jsonb_build_object(
             '_tag', 'FOUND',
             'evidence', receipt.evidence,
             'priceRef', pg_catalog.jsonb_build_object(
               'moduleId', 'commerce.pricing',
               'resourceId', proven.price_id::text,
               'resourceType', 'commerce.pricing.price',
               'tenantId', p_tenant_id::text
             ),
             'priceRevision', pg_catalog.jsonb_build_object(
               'effectiveFrom', pg_catalog.to_char(
                 proven.effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
               ),
               'monetaryAmount', pg_catalog.jsonb_build_object(
                 'amount', proven.amount::text,
                 'currencyCode', proven.currency_code
               ),
               'monetaryBoundary', proven.monetary_boundary,
               'revision', proven.revision_number,
               'revisionId', proven.price_revision_id::text
             ),
             'request', proven.request
           ) ELSE pg_catalog.jsonb_build_object(
             '_tag', 'ABSENT', 'evidence', receipt.evidence, 'request', proven.request
           ) END AS answer
      FROM evaluated AS proven
     CROSS JOIN LATERAL (
       SELECT pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
         'effectiveAt', proven.request ->> 'effectiveAt',
         'nextApplicabilityBoundary', pg_catalog.to_char(
           proven.next_boundary AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
         ),
         'observedAt', pg_catalog.to_char(
           v_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
         ),
         'ownerRevision', 'pricing-exact-current-v1:' || pg_catalog.encode(
           public.digest(
             pg_catalog.convert_to(pg_catalog.jsonb_build_object(
               'effectiveAt', proven.effective_at,
               'exactKey', proven.exact_key,
               'matchingRootCount', proven.price_count,
               'exactSchedules', CASE WHEN proven.price_count = 0 THEN '[]'::jsonb
                 ELSE pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
                   'priceId', proven.price_id,
                   'priceScheduleRevisionId', proven.price_schedule_revision_id,
                   'scheduleRevision', proven.schedule_revision,
                   'entries', proven.entries
                 )) END,
               'currentTruths', CASE WHEN proven.current_count = 0 THEN '[]'::jsonb
                 ELSE pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
                   'priceId', proven.price_id,
                   'priceRevisionId', proven.price_revision_id,
                   'priceScheduleRevisionId', proven.price_schedule_revision_id,
                   'scheduleRevision', proven.schedule_revision,
                   'effectiveFrom', proven.effective_from,
                   'effectiveTo', proven.effective_to,
                   'sourceCount', proven.source_count,
                   'usableSourceCount', proven.usable_source_count
                 )) END,
               'supportId', proven.support_id,
               'supportRevisionId', proven.support_revision_id,
               'supportScheduleRevision', proven.support_schedule_revision,
               'supportedCurrencies', proven.supported_currencies
             )::text, 'UTF8'),
             'sha256'
           ),
           'hex'
         )
       )) AS evidence
     ) AS receipt
     WHERE proven.is_proven
    UNION ALL
    SELECT unproven.position, single.payload
      FROM evaluated AS unproven
     CROSS JOIN LATERAL pricing.lookup_exact_current_price_v2(
       p_tenant_id, p_legal_entity_id, unproven.input
     ) AS single
     WHERE NOT unproven.is_proven
  )
  SELECT coalesce(pg_catalog.jsonb_agg(answered.answer ORDER BY answered.position), '[]'::jsonb)
    FROM answered;
END;
$function$;
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
