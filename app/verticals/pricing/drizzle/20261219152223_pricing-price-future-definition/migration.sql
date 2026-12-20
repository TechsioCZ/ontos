-- A source that is master of its Prices states a new Price before it starts to apply: the first Revision then
-- takes effect at its stated instant and nothing is in force before it. Every define carries an authorised source
-- assertion, and every other validation stays. Patch the deployed routine without rewriting the historical
-- migration that owns it.
DO $migration$
DECLARE
  v_definition text;
  v_refusal text;
  v_match_at integer;
BEGIN
  SELECT pg_catalog.pg_get_functiondef(
           'pricing.define_price_v1(uuid,uuid,jsonb)'::pg_catalog.regprocedure
         )
    INTO v_definition;

  v_refusal := 'IF v_effective_from > v_trusted_at THEN
    RETURN QUERY SELECT jsonb_build_object(''outcome'', ''EFFECTIVE_TIME_INVALID'');
    RETURN;
  END IF;';
  v_match_at := pg_catalog.strpos(v_definition, v_refusal);
  IF v_match_at = 0
    OR pg_catalog.strpos(
         pg_catalog.substr(v_definition, v_match_at + pg_catalog.length(v_refusal)), v_refusal
       ) > 0
  THEN
    RAISE EXCEPTION 'Pricing define_price_v1 does not match the expected deployed contract'
      USING ERRCODE = '55000';
  END IF;

  EXECUTE pg_catalog.replace(v_definition, v_refusal, '');
END;
$migration$;
