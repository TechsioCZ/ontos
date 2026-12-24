-- Fail rather than queue in front of live work: a lock not granted in 5 seconds, or a statement that outlasts 30,
-- rolls the whole migration back.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
-- The Price tables force row-level security and jsonb/numeric equality is not leakproof, so PostgreSQL may not use
-- the exact-identity unique index for a routine that runs under those policies: every exact-key lookup filtered all
-- Prices of the Tenant. This hash of the exact key is one leakproof bigint comparison, which it may use. It narrows
-- only; each lookup still compares every key column, and the unique constraint stays the authority. The function
-- keeps its SET clause so that it is never inlined into its non-leakproof parts.
CREATE FUNCTION pricing.price_identity_hash_v1(
  p_catalog_selection jsonb, p_channel_id text, p_market_id text, p_currency_code text,
  p_unit_ref jsonb, p_basis_quantity numeric, p_price_group_selector jsonb
)
RETURNS bigint
LANGUAGE sql
IMMUTABLE LEAKPROOF PARALLEL SAFE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT pg_catalog.hashtextextended(
    p_catalog_selection::text || E'\x1f' || p_channel_id || E'\x1f' || p_market_id || E'\x1f' || p_currency_code
      || E'\x1f' || p_unit_ref::text || E'\x1f' || p_basis_quantity::numeric(38,9)::text
      || E'\x1f' || p_price_group_selector::text,
    0
  );
$function$;
REVOKE ALL ON FUNCTION pricing.price_identity_hash_v1(jsonb, text, text, text, jsonb, numeric, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pricing.price_identity_hash_v1(jsonb, text, text, text, jsonb, numeric, jsonb)
  TO pricing_management_routine_writer;
--> statement-breakpoint
-- Each build holds a SHARE lock on its table until the migration commits: reads go on, Price writes wait. It reads the
-- table once and rewrites no row; 21 000 Prices took 17 ms and 48 ms. Both locks are taken here, in the order a live
-- write takes them: a trigger writes the candidate-set root of a Price after the Price itself.
LOCK TABLE "pricing"."prices", "pricing"."price_candidate_set_roots" IN SHARE MODE;--> statement-breakpoint
CREATE INDEX "pricing_price_candidate_set_roots_origin_idx" ON "pricing"."price_candidate_set_roots" ("tenant_id","legal_entity_id","created_by_action_invocation_id");--> statement-breakpoint
CREATE INDEX "pricing_prices_identity_lookup_idx" ON "pricing"."prices" ("tenant_id","legal_entity_id",pricing.price_identity_hash_v1("catalog_selection", "channel_id", "market_id", "currency_code", "unit_ref", "basis_quantity", "price_group_selector"));--> statement-breakpoint
-- Patch the deployed routines without rewriting the historical migrations that own them.
DO $migration$
DECLARE
  v_patch record;
  v_definition text;
BEGIN
  FOR v_patch IN
    SELECT * FROM (VALUES
      ('pricing.define_price_v1(uuid,uuid,jsonb)',
       1,
       '     AND price.legal_entity_id = p_legal_entity_id
     AND price.catalog_selection = v_catalog
     AND price.channel_id = v_channel',
       '     AND price.legal_entity_id = p_legal_entity_id
     AND pricing.price_identity_hash_v1(
           price.catalog_selection, price.channel_id, price.market_id, price.currency_code,
           price.unit_ref, price.basis_quantity, price.price_group_selector
         ) = pricing.price_identity_hash_v1(v_catalog, v_channel, v_market, v_currency, v_unit, v_basis, v_group)
     AND price.catalog_selection = v_catalog
     AND price.channel_id = v_channel'),
      ('pricing.define_price_unwrapped_v2(uuid,uuid,jsonb)',
       1,
       '     AND price.legal_entity_id = p_legal_entity_id
     AND price.catalog_selection = p_input #> ''{identityKey,catalogSelection}''',
       '     AND price.legal_entity_id = p_legal_entity_id
     AND pricing.price_identity_hash_v1(
           price.catalog_selection, price.channel_id, price.market_id, price.currency_code,
           price.unit_ref, price.basis_quantity, price.price_group_selector
         ) = pricing.price_identity_hash_v1(
           p_input #> ''{identityKey,catalogSelection}'',
           p_input #>> ''{identityKey,commercialScope,channelId}'',
           p_input #>> ''{identityKey,commercialScope,marketId}'',
           p_input #>> ''{identityKey,currencyCode}'',
           p_input #> ''{identityKey,unitBasis,unitRef}'',
           (p_input #>> ''{identityKey,unitBasis,quantity}'')::numeric(38,9),
           p_input #> ''{identityKey,priceGroupSelector}''
         )
     AND price.catalog_selection = p_input #> ''{identityKey,catalogSelection}'''),
      -- One Price creates its candidate-set root in its own insert, under its own creating invocation.
      ('pricing.advance_price_candidate_set_generation_v1(uuid,uuid,uuid,uuid,text)',
       1,
       '     AND price.legal_entity_id = root.legal_entity_id
     AND price.catalog_selection = root.catalog_selection',
       '     AND price.legal_entity_id = root.legal_entity_id
     AND price.created_by_action_invocation_id = root.created_by_action_invocation_id
     AND price.catalog_selection = root.catalog_selection'),
      -- A Revision belongs to one Price, so naming the Price changes no answer and lets the revision index serve it.
      ('pricing.bind_price_source_provenance_v1(uuid,uuid,uuid,uuid,jsonb)',
       2,
       '(provenance.price_revision_id = p_price_revision_id',
       '((provenance.price_id = p_price_id AND provenance.price_revision_id = p_price_revision_id)')
    ) AS patch(routine, occurrences, deployed, replacement)
  LOOP
    v_definition := pg_catalog.pg_get_functiondef(v_patch.routine::pg_catalog.regprocedure);
    IF pg_catalog.array_length(pg_catalog.string_to_array(v_definition, v_patch.deployed), 1)
      IS DISTINCT FROM v_patch.occurrences + 1
    THEN
      RAISE EXCEPTION '% does not match the expected deployed contract', v_patch.routine USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(v_definition, v_patch.deployed, v_patch.replacement);
  END LOOP;
END;
$migration$;
--> statement-breakpoint
-- A page used to build the definition and the provenance of every Price in the group. Select the Current Revision and
-- its source set-wise, and build the documents of the page's Prices only.
CREATE OR REPLACE FUNCTION pricing.read_price_group_source_prices_v1(
  p_tenant_id uuid, p_legal_entity_id uuid, p_input jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
STABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.tenant_id',true),'')::uuid
    OR p_legal_entity_id IS NULL
    OR p_legal_entity_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.legal_entity_id',true),'')::uuid
    OR (p_input#>>'{priceGroupRef,tenantId}')::uuid IS DISTINCT FROM p_tenant_id
  THEN RAISE EXCEPTION 'Pricing source group scope mismatch' USING ERRCODE = '42501'; END IF;
  IF (p_input->>'limit')::integer NOT BETWEEN 1 AND 100 OR (p_input->>'offset')::integer < 0
    OR nullif(p_input#>>'{sourceSystem,ownerModuleId}','') IS NULL OR nullif(p_input#>>'{sourceSystem,sourceSystemRef}','') IS NULL
  THEN RAISE EXCEPTION 'Pricing source group query invalid' USING ERRCODE = '22023'; END IF;
  RETURN QUERY WITH grouped AS MATERIALIZED (
    SELECT price.price_id
      FROM pricing.prices AS price
     WHERE price.tenant_id = p_tenant_id AND price.legal_entity_id = p_legal_entity_id
       AND price.price_group_selector = jsonb_build_object('kind','PRICE_GROUP','priceGroupRef',p_input->'priceGroupRef')
  ), evaluated AS MATERIALIZED (
    -- Exactly one entry in effect is a Current Price; none or several is the conflict the definition read answers.
    SELECT grouped.price_id,
           CASE WHEN count(entry.price_revision_id) = 1 THEN min(entry.price_revision_id::text)::uuid END AS current_revision_id
      FROM grouped
      LEFT JOIN pricing.price_schedule_heads AS head
        ON head.tenant_id = p_tenant_id AND head.legal_entity_id = p_legal_entity_id
       AND head.price_id = grouped.price_id
      LEFT JOIN pricing.price_schedule_entries AS entry
        ON entry.tenant_id = p_tenant_id AND entry.legal_entity_id = p_legal_entity_id
       AND entry.price_id = grouped.price_id
       AND entry.price_schedule_revision_id = head.price_schedule_revision_id
       AND entry.effective_from <= pg_catalog.statement_timestamp()
       AND (entry.effective_to IS NULL OR pg_catalog.statement_timestamp() < entry.effective_to)
     GROUP BY grouped.price_id
  ), filtered AS MATERIALIZED (
    SELECT evaluated.price_id, evaluated.current_revision_id
      FROM evaluated
     WHERE EXISTS (
       SELECT 1 FROM pricing.price_source_assertions AS source
        WHERE source.tenant_id = p_tenant_id AND source.legal_entity_id = p_legal_entity_id
          AND source.price_id = evaluated.price_id
          AND (evaluated.current_revision_id IS NULL OR source.price_revision_id = evaluated.current_revision_id)
          AND source.source_owner_module_id = p_input#>>'{sourceSystem,ownerModuleId}'
          AND source.source_system_ref = p_input#>>'{sourceSystem,sourceSystemRef}'
     )
     -- A Current value without any source assertion belongs to no source; show it rather than hide it.
     OR (evaluated.current_revision_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM pricing.price_source_assertions AS source
        WHERE source.tenant_id = p_tenant_id AND source.legal_entity_id = p_legal_entity_id
          AND source.price_id = evaluated.price_id AND source.price_revision_id = evaluated.current_revision_id
     ))
  ), page AS MATERIALIZED (
    SELECT * FROM filtered ORDER BY price_id LIMIT (p_input->>'limit')::integer OFFSET (p_input->>'offset')::integer
  ), documents AS MATERIALIZED (
    SELECT page.price_id, definition.payload AS definition,
           CASE WHEN page.current_revision_id IS NOT NULL THEN
             pricing.price_source_provenance_json_v1(p_tenant_id,p_legal_entity_id,page.price_id,page.current_revision_id)
           END AS provenance
      FROM page
      CROSS JOIN LATERAL pricing.read_current_price_definition_v1(p_tenant_id,p_legal_entity_id,page.price_id) AS definition
  ) SELECT jsonb_build_object('count',(SELECT count(*) FROM filtered),'limit',(p_input->>'limit')::integer,'offset',(p_input->>'offset')::integer,
      'prices',coalesce((SELECT jsonb_agg(jsonb_build_object('price',definition) ||
        CASE WHEN provenance IS NOT NULL THEN jsonb_build_object('provenance',provenance) ELSE '{}'::jsonb END ORDER BY price_id) FROM documents),'[]'::jsonb));
END $function$;
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
