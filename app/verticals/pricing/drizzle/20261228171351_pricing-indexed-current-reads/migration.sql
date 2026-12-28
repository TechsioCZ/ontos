SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
-- Exact reads execute as the caller. This is the existing pure expression of pricing_prices_identity_lookup_idx;
-- it reads no table. No change to the Price policies, table grants or the routines' execution identity.
GRANT EXECUTE ON FUNCTION pricing.price_identity_hash_v1(jsonb, text, text, text, jsonb, numeric, jsonb)
  TO ontos_runtime;
--> statement-breakpoint
-- Under forced RLS the jsonb and numeric equalities cannot narrow the index scan. A catalogue page repeats
-- the same scans for each Variant. Narrow candidates with the indexed identity first, retaining every original
-- predicate to disambiguate collisions and every check of the schedule, provenance and competing claims.
DO $migration$
DECLARE
  v_patch record;
  v_definition text;
  v_index_condition constant text := $condition$AND pricing.price_identity_hash_v1(
             price.catalog_selection, price.channel_id, price.market_id, price.currency_code,
             price.unit_ref, price.basis_quantity, price.price_group_selector
           ) = pricing.price_identity_hash_v1($condition$;
BEGIN
  FOR v_patch IN
    SELECT * FROM (VALUES
      ('pricing.lookup_exact_current_price_v1(uuid,uuid,jsonb)', 4,
       $key$AND price.catalog_selection = v_key -> 'catalogSelection'$key$,
       $args$
             v_key -> 'catalogSelection', v_key #>> '{commercialScope,channelId}',
             v_key #>> '{commercialScope,marketId}', v_currency_code,
             v_key #> '{unitBasis,unitRef}', v_basis_quantity, v_key -> 'priceGroupSelector'
           $args$),
      ('pricing.lookup_exact_current_price_v2(uuid,uuid,jsonb)', 1,
       $key$AND price.catalog_selection = v_request #> '{exactKey,catalogSelection}'$key$,
       $args$
             v_request #> '{exactKey,catalogSelection}', v_request #>> '{exactKey,commercialScope,channelId}',
             v_request #>> '{exactKey,commercialScope,marketId}', v_request #>> '{exactKey,currencyCode}',
             v_request #> '{exactKey,unitBasis,unitRef}', (v_request #>> '{exactKey,unitBasis,quantity}')::numeric(38,9),
             v_request #> '{exactKey,priceGroupSelector}'
           $args$)
    ) AS patch(routine, occurrences, deployed, arguments)
  LOOP
    v_definition := pg_catalog.pg_get_functiondef(v_patch.routine::pg_catalog.regprocedure);
    IF pg_catalog.array_length(pg_catalog.string_to_array(v_definition, v_patch.deployed), 1)
      IS DISTINCT FROM v_patch.occurrences + 1
      OR pg_catalog.strpos(v_definition, 'pricing.price_identity_hash_v1(') <> 0
    THEN
      RAISE EXCEPTION '% does not match the expected deployed contract', v_patch.routine USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(v_definition, v_patch.deployed,
      v_index_condition || v_patch.arguments || E')\n       ' || v_patch.deployed);
  END LOOP;
END;
$migration$;
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
