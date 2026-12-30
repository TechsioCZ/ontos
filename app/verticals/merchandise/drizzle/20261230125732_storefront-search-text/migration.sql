-- The storefront search compares one folded text per product and per variant: name, localized names, SKU, description,
-- short description or attributes, and parameters. It used to fold every document of the company on every search
-- (3.6-12.6 s in PostgreSQL per search on stage, 2026-12-30). Each row now stores its folded text; PostgreSQL derives it
-- on every write, so no writer, and no release still serving beside this one, can leave it stale.
-- Both statements rewrite their table once under an exclusive lock; never queue readers behind a blocked one for long.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- The fold of `technicalText` (storefront-catalog.ts): no diacritics, lower case, `5 × 10` as `5x10`, `DIN 7997` as
-- `din7997`. The unit separator keeps fields apart, so a trailing DIN or digit cannot consume the next field.
CREATE FUNCTION "demo_merchandise"."storefront_search_text"(p_document jsonb, p_sku text, p_extra text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT regexp_replace(regexp_replace(lower(regexp_replace(normalize(concat_ws(chr(31),
    p_document->>'name', p_document#>>'{localized,en,name}', p_document#>>'{localized,sk,name}', p_sku,
    p_document->>'description', p_extra,
    (SELECT string_agg(concat_ws(' ', p->>'label', p->>'value', p->>'unit'), chr(31) ORDER BY position)
       FROM jsonb_array_elements(CASE jsonb_typeof(p_document->'parameters') WHEN 'array' THEN p_document->'parameters' END)
         WITH ORDINALITY AS parameters(p, position))
  ), NFD), '[\u0300-\u036F]', '', 'g')),
    '([0-9])\s*[x×]\s*(?=[0-9])', '\1x', 'g'), '\m(din|iso|csn)\s+(?=[0-9])', '\1', 'g')
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "demo_merchandise"."storefront_search_text"(jsonb, text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "demo_merchandise"."storefront_search_text"(jsonb, text, text) TO ontos_runtime;--> statement-breakpoint
ALTER TABLE "demo_merchandise"."product_variants" ADD COLUMN "storefront_text" text GENERATED ALWAYS AS ("demo_merchandise"."storefront_search_text"("document", "document"->>'sku', "document"->>'attributes')) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "demo_merchandise"."products" ADD COLUMN "storefront_text" text GENERATED ALWAYS AS ("demo_merchandise"."storefront_search_text"("document", "sku", "document"->>'shortDescription')) STORED NOT NULL;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
