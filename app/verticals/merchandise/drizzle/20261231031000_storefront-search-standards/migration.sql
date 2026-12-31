-- A search finds a standard however it is typed, but the stored search texts knew only „DIN 933“ and „DIN933“: with a
-- dash, or as an EN standard, a category's search found nothing although the header's search did. The texts now take the
-- one spelling the shops read a query in (`TECHNICAL_TEXT_STEPS` of `@app/merchandise-storefront-contracts/search-text`).
-- No table is rewritten and no reader waits. The functions change, and only the rows whose text reads differently (it
-- names a standard with a dash, an EN one or a Czech number) are written once, so PostgreSQL derives them again.
-- Writers wait for the few moments this takes: a row they wrote with the old function would keep the old spelling.
-- The first condition is one cheap test that leaves out nearly every row before the whole fold is compared.
-- Safe while either release serves: the release before finds „DIN 933“ and „EN 4017“ in the new spelling as in the old,
-- and its shop folds the texts once more, which changes nothing. No revision, document or timestamp changes. Idempotent.
-- The migration administrator is not bound by the tables' row-level security: every tenant's rows change.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE FUNCTION "demo_merchandise"."storefront_technical_text"(p_folded text)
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
LOCK TABLE "demo_merchandise"."products", "demo_merchandise"."product_variants" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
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
$function$;--> statement-breakpoint
UPDATE "demo_merchandise"."product_variants" SET document = document
 WHERE storefront_text ~ '(?<![a-z0-9])(din|iso|csn|en)(\d\d)?([\s\u00A0–-]|din|iso|csn|en)|\u00A0[x×]|[x×]\u00A0'
   AND storefront_text <> "demo_merchandise"."storefront_technical_text"(storefront_text);--> statement-breakpoint
UPDATE "demo_merchandise"."products" SET document = document
 WHERE storefront_text ~ '(?<![a-z0-9])(din|iso|csn|en)(\d\d)?([\s\u00A0–-]|din|iso|csn|en)|\u00A0[x×]|[x×]\u00A0'
   AND storefront_text <> "demo_merchandise"."storefront_technical_text"(storefront_text);--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
