-- AKROS lists every product: the saved choice "only main products" hid 232 products, and 23 categories that hold
-- nothing else, from its listings, search, feeds and sitemap. The choice is stored whenever anything of the e-shop's card
-- is saved, so the new default alone would not reach it. Staff can choose it again on the e-shop's card.
-- No other e-shop, key or column changes. Safe while either release serves. A second run finds nothing.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
UPDATE "demo_merchandise"."catalog_heads"
   SET storefront_catalog_settings =
     jsonb_set(storefront_catalog_settings, '{akros-storefront,mainSourceProductsOnly}', 'false'::jsonb)
 WHERE storefront_catalog_settings->'akros-storefront'->'mainSourceProductsOnly' = 'true'::jsonb;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
