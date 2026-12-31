-- A price step is recorded for its copy before Pricing is asked: a price that commits is copied even if the step never
-- settles. It is one row a step, due when the step settles, or else when the lease of its call is over.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "effect_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "symmy_shop_copies_effect_uq" ON "symmy_integration"."shop_copies" ("tenant_id","effect_id") WHERE "effect_id" is not null;--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.queue_shop_copy() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  INSERT INTO symmy_integration.shop_copies (tenant_id, legal_entity_id, job_id, item_id, effect_id, prices, retry_at)
  SELECT j.tenant_id, j.legal_entity_id, j.job_id, NEW.item_id, NEW.effect_id,
    CASE WHEN NEW.effect #>> '{ref,operation,moduleId}' = 'commerce.pricing' THEN 1 ELSE 0 END,
    CASE WHEN NEW.state = 'attempting' THEN NEW.lease_until ELSE clock_timestamp() END
  FROM symmy_integration.import_jobs j
  WHERE j.tenant_id = NEW.tenant_id AND j.job_id = NEW.job_id AND j.route_key = 'productsBatch'
    AND j.legal_entity_id IS NOT NULL
  -- A new id: a copy that read the row before this does not settle what changed after it.
  ON CONFLICT (tenant_id, effect_id) WHERE effect_id IS NOT NULL
    DO UPDATE SET copy_id = gen_random_uuid(), created_at = clock_timestamp(), retry_at = excluded.retry_at;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER symmy_effect_price_step AFTER UPDATE OF state ON symmy_integration.job_effects
FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state = 'attempting'
  AND NEW.effect #>> '{ref,operation,moduleId}' = 'commerce.pricing')
EXECUTE FUNCTION symmy_integration.queue_shop_copy();--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
