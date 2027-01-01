SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
-- A list page looked its schedule entries up by the Price of `grouped` and the schedule Revision of `head`. Where
-- PostgreSQL expects few Prices in a list, it joins one Price at a time and took only the Revision into the index: the
-- last key of the exclusion index, so each Price of a large list walked that whole index and the read never ended.
-- Both keys now come from the head, as in the other Price routines. The head has the Price of its group row, and
-- without a head there is no Revision to match, so the answer is the same.
DO $migration$
DECLARE
  v_routine constant pg_catalog.regprocedure := 'pricing.read_price_group_source_prices_v1(uuid,uuid,jsonb)';
  v_deployed constant text := 'AND entry.price_id = grouped.price_id';
  v_definition constant text := pg_catalog.pg_get_functiondef(v_routine);
BEGIN
  IF pg_catalog.array_length(pg_catalog.string_to_array(v_definition, v_deployed), 1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION '% does not match the expected deployed contract', v_routine USING ERRCODE = '55000';
  END IF;
  EXECUTE pg_catalog.replace(v_definition, v_deployed, 'AND entry.price_id = head.price_id');
END;
$migration$;
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
