-- A search finds a standard however it is typed, but the stored search texts knew only „DIN 933“ and „DIN933“: with a
-- dash, or as an EN standard, a category's search found nothing although the header's search did. The texts now take the
-- one spelling the shops read a query in (`TECHNICAL_TEXT_STEPS` of `@app/merchandise-storefront-contracts/search-text`).
-- `storefront_text` of both tables is a stored column built with the function, and replacing a function derives no
-- stored value again: the rows whose text reads differently are written once. No index holds the text or the function.
--
-- Locks: SHARE ROW EXCLUSIVE on `products` and `product_variants`, from the `$lock$` block to the commit. Reads go on;
-- writers wait, and all the work they wait for is one statement of at most 5 s. A writer beside this transaction would
-- still fold with the old function, unseen. Both tables need it at once: both columns are built with the one function.
-- An import writes the variants first, a stock change the products first, so no fixed order is free of deadlocks: the
-- wait for one table never holds the other. The two take turns at being waited for, because only a wait makes a running
-- autovacuum give way. Writers queue behind a wait for 5 s at most, then get a pause. Five tries without a gap fail as
-- a lock timeout (55P03), which rolls back and which the migrator tries again.
-- The release before goes on serving. Its category search reads „DIN 933“, „din933“ and „EN 4017“ in the new texts as in
-- the old ones. A dash still finds nothing there, now not even the few texts that were written „EN-1092“ themselves,
-- until this release answers. The shop asks these texts for the new spelling, so it follows this migration, never leads.
-- No revision, document or timestamp changes.
-- Every tenant's rows change. `row_security = off` lifts no policy: an administrator bound by one gets an error instead
-- of silently leaving other tenants' rows as they were.
CREATE OR REPLACE FUNCTION "demo_merchandise"."storefront_technical_text"(p_folded text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(p_folded,
    '(\d)[\s\u00A0]*[x×][\s\u00A0]*(?=\d)', '\1x', 'g'),
    '(?<![a-z0-9])(din|iso|csn|en)(?=(?:din|iso|csn|en)+(?:[^a-z]|$))', '\1 ', 'g'),
    '(?<![a-z0-9])(din|iso|csn|en)(?=(?:din|iso|csn|en)+(?:[^a-z]|$))', '\1 ', 'g'),
    '(?<![a-z0-9])(din|iso|csn|en)(?=(?:din|iso|csn|en)+(?:[^a-z]|$))', '\1 ', 'g'),
    '(?<![a-z0-9])(din|iso|csn|en)[\s\u00A0–-]+(?=(?:din|iso|csn|en)(?:[^a-z]|$))', '\1 ', 'g'),
    '(?<![a-z0-9])(din|iso|csn|en)[\s\u00A0–-]+(?=\d)', '\1', 'g'),
    '(?<![a-z0-9])(csn\d{2})[\s\u00A0–-]+(?=\d{4}(?:\D|$))', '\1', 'g')
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "demo_merchandise"."storefront_technical_text"(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "demo_merchandise"."storefront_technical_text"(text) TO ontos_runtime;--> statement-breakpoint
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '60s';--> statement-breakpoint
DO $lock$
BEGIN
  FOR attempt IN 1..5 LOOP
    BEGIN
      IF attempt % 2 = 1 THEN
        LOCK TABLE "demo_merchandise"."products" IN SHARE ROW EXCLUSIVE MODE;
        LOCK TABLE "demo_merchandise"."product_variants" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      ELSE
        LOCK TABLE "demo_merchandise"."product_variants" IN SHARE ROW EXCLUSIVE MODE;
        LOCK TABLE "demo_merchandise"."products" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      END IF;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      -- The handler has released both.
      IF attempt = 5 THEN
        RAISE;
      END IF;
    END;
    PERFORM pg_sleep(attempt);
  END LOOP;
END
$lock$;--> statement-breakpoint
-- Writers are waiting from here on.
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
SET LOCAL row_security = off;--> statement-breakpoint
DO $work$
BEGIN
  CREATE OR REPLACE FUNCTION "demo_merchandise"."storefront_search_text"(p_document jsonb, p_sku text, p_extra text)
  RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
  AS $function$
    SELECT "demo_merchandise"."storefront_technical_text"(lower(regexp_replace(normalize(concat_ws(chr(31),
      p_document->>'name', p_document#>>'{localized,en,name}', p_document#>>'{localized,sk,name}', p_sku,
      p_document->>'description', p_extra,
      (SELECT string_agg(concat_ws(' ', p->>'label', p->>'value', p->>'unit'), chr(31) ORDER BY position)
         FROM jsonb_array_elements(CASE jsonb_typeof(p_document->'parameters') WHEN 'array' THEN p_document->'parameters' END)
           WITH ORDINALITY AS parameters(p, position))
    ), NFD), '[\u0300-\u036F]', '', 'g')))
  $function$;
  -- The first condition is one cheap test that leaves out nearly every row before the whole fold is compared.
  UPDATE "demo_merchandise"."product_variants" SET document = document
   WHERE storefront_text ~ '(^|[^a-z0-9])(din|iso|csn|en)(\d\d)?([\s\u00A0–-]|din|iso|csn|en)|\u00A0[\s\u00A0]*[x×]|[x×][\s\u00A0]*\u00A0'
     AND storefront_text <> "demo_merchandise"."storefront_technical_text"(storefront_text);
  UPDATE "demo_merchandise"."products" SET document = document
   WHERE storefront_text ~ '(^|[^a-z0-9])(din|iso|csn|en)(\d\d)?([\s\u00A0–-]|din|iso|csn|en)|\u00A0[\s\u00A0]*[x×]|[x×][\s\u00A0]*\u00A0'
     AND storefront_text <> "demo_merchandise"."storefront_technical_text"(storefront_text);
END
$work$;--> statement-breakpoint
SET LOCAL row_security TO DEFAULT;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;
