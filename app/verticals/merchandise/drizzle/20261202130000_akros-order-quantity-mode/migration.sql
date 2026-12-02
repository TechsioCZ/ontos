-- Adopt the minimum-as-order-step contract for the existing real-AKROS catalogue.
-- These are the stage storefront's tenant and selling legal entity, not the old
-- AKROS-named ŠroubShop fixture or N1. Fresh imports already carry this mode.
-- Lock the same head as native catalogue writers, update both normalized document
-- stores, refresh availability, then invalidate open editors with one revision.
-- No package quantity, minimum, stock, price, search text or index key changes.
-- Idempotent, including when applied administratively before the deploy migrator.
DO $$
DECLARE
  target_tenant constant uuid := 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
  target_company constant uuid := 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7';
  changed_products integer;
  changed_variants integer;
  changed_availability integer;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM 1 FROM demo_merchandise.catalog_heads
   WHERE tenant_id = target_tenant AND legal_entity_id = target_company
   FOR UPDATE;

  UPDATE demo_merchandise.products
     SET document = jsonb_set(document, '{orderQuantityMode}', '"MINIMUM_MULTIPLE"'::jsonb)
   WHERE tenant_id = target_tenant AND legal_entity_id = target_company
     AND document->>'orderQuantityMode' IS DISTINCT FROM 'MINIMUM_MULTIPLE';
  GET DIAGNOSTICS changed_products = ROW_COUNT;

  UPDATE demo_merchandise.product_variants
     SET document = jsonb_set(document, '{orderQuantityMode}', '"MINIMUM_MULTIPLE"'::jsonb)
   WHERE tenant_id = target_tenant AND legal_entity_id = target_company
     AND document->>'orderQuantityMode' IS DISTINCT FROM 'MINIMUM_MULTIPLE';
  GET DIAGNOSTICS changed_variants = ROW_COUNT;

  -- Match stock-levels.ts: inactive is OUT_OF_STOCK; untracked is UNKNOWN;
  -- otherwise the best active, sellable variant wins (or the product itself).
  WITH judged AS (
    SELECT p.id,
           CASE
             WHEN NOT p.active THEN 'OUT_OF_STOCK'
             WHEN units.count > 0 THEN
               CASE units.rank
                 WHEN 3 THEN 'IN_STOCK'
                 WHEN 2 THEN 'LOW_STOCK'
                 WHEN 1 THEN 'UNKNOWN'
                 ELSE 'OUT_OF_STOCK'
               END
             WHEN p.document->>'stockTracked' = 'false' THEN 'UNKNOWN'
             WHEN round(p.stock_on_hand::numeric, 6) <= 0
               OR round(p.stock_on_hand::numeric, 6) <
                  coalesce((p.document->>'minimumQuantity')::numeric, 1)
               THEN 'OUT_OF_STOCK'
             WHEN round(p.stock_on_hand::numeric, 6) <=
                  coalesce((p.document->>'lowStockThreshold')::numeric, 0)
               THEN 'LOW_STOCK'
             ELSE 'IN_STOCK'
           END AS availability
      FROM demo_merchandise.products p
      CROSS JOIN LATERAL (
        SELECT count(*) AS count,
               max(CASE
                 WHEN NOT v.active THEN 0
                 WHEN p.document->>'stockTracked' = 'false' THEN 1
                 WHEN round(v.stock_on_hand::numeric, 6) <= 0
                   OR round(v.stock_on_hand::numeric, 6) <
                      coalesce((v.document->>'minimumQuantity')::numeric, 1) THEN 0
                 WHEN round(v.stock_on_hand::numeric, 6) <=
                      coalesce((p.document->>'lowStockThreshold')::numeric, 0) THEN 2
                 ELSE 3
               END) AS rank
          FROM demo_merchandise.product_variants v
         WHERE v.tenant_id = p.tenant_id AND v.legal_entity_id = p.legal_entity_id
           AND v.product_id = p.id AND v.variant_id IS NOT NULL AND v.price_minor IS NOT NULL
      ) units
     WHERE p.tenant_id = target_tenant AND p.legal_entity_id = target_company
  )
  UPDATE demo_merchandise.products p
     SET availability = j.availability
    FROM judged j
   WHERE p.tenant_id = target_tenant AND p.legal_entity_id = target_company
     AND p.id = j.id AND p.availability IS DISTINCT FROM j.availability;
  GET DIAGNOSTICS changed_availability = ROW_COUNT;

  IF changed_products + changed_variants + changed_availability > 0 THEN
    UPDATE demo_merchandise.catalog_heads
       SET revision = revision + 1, updated_at = CURRENT_TIMESTAMP
     WHERE tenant_id = target_tenant AND legal_entity_id = target_company;
  END IF;
  RAISE NOTICE 'AKROS quantity mode: products %, variants %, availability %',
    changed_products, changed_variants, changed_availability;
END $$;
