-- What the shop does not hold yet: each integration's own rows, written in the transaction that settles an accepted
-- effect of its products import, or that starts a price step, before Pricing is asked.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "symmy_integration"."shop_copies" (
	"attempt_digest" text,
	"attempt_id" text,
	"catalog_product_id" uuid,
	"check_only" boolean DEFAULT false NOT NULL,
	"codes" text[],
	"copy_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"effect_id" uuid,
	"item_id" uuid,
	"job_id" uuid,
	"legal_entity_id" uuid NOT NULL,
	"prices" integer DEFAULT 0 NOT NULL,
	"principal_id" uuid NOT NULL,
	"reason" text,
	"retry_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"state" text DEFAULT 'due' NOT NULL,
	"tenant_id" uuid NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "symmy_shop_copies_state_ck" CHECK ("state" in ('due', 'failed', 'differs')),
	CONSTRAINT "symmy_shop_copies_source_ck" CHECK (("job_id" is null) = ("item_id" is null)),
	CONSTRAINT "symmy_shop_copies_product_ck" CHECK ("catalog_product_id" is null or "job_id" is null),
	CONSTRAINT "symmy_shop_copies_attempt_ck" CHECK (("attempt_id" is null) = ("attempt_digest" is null) and ("attempt_id" is null or "state" = 'failed')),
	CONSTRAINT "symmy_shop_copies_counts_ck" CHECK ("prices" >= 0 and "tries" >= 0)
);
--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "symmy_shop_copies_due_ix" ON "symmy_integration"."shop_copies" ("tenant_id","legal_entity_id","principal_id","state","retry_at");--> statement-breakpoint
CREATE INDEX "symmy_shop_copies_product_ix" ON "symmy_integration"."shop_copies" ("tenant_id","catalog_product_id") WHERE "catalog_product_id" is not null;--> statement-breakpoint
CREATE INDEX "symmy_shop_copies_attempt_ix" ON "symmy_integration"."shop_copies" ("tenant_id","legal_entity_id","principal_id") WHERE "attempt_id" is not null;--> statement-breakpoint
CREATE INDEX "symmy_shop_copies_job_ix" ON "symmy_integration"."shop_copies" ("tenant_id","job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "symmy_shop_copies_effect_uq" ON "symmy_integration"."shop_copies" ("tenant_id","effect_id") WHERE "effect_id" is not null;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD CONSTRAINT "symmy_shop_copies_job_fk" FOREIGN KEY ("tenant_id","job_id") REFERENCES "symmy_integration"."import_jobs"("tenant_id","job_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "symmy_shop_copies_tenant_select" ON "symmy_integration"."shop_copies" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("symmy_integration"."shop_copies"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_shop_copies_tenant_insert" ON "symmy_integration"."shop_copies" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("symmy_integration"."shop_copies"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_shop_copies_tenant_update" ON "symmy_integration"."shop_copies" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("symmy_integration"."shop_copies"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("symmy_integration"."shop_copies"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_shop_copies_tenant_delete" ON "symmy_integration"."shop_copies" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("symmy_integration"."shop_copies"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE symmy_integration.shop_copies FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE symmy_integration.shop_copies FROM PUBLIC, ontos_runtime;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE symmy_integration.shop_copies TO ontos_runtime;--> statement-breakpoint
CREATE FUNCTION symmy_integration.queue_shop_copy() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  INSERT INTO symmy_integration.shop_copies
    (tenant_id, legal_entity_id, principal_id, job_id, item_id, effect_id, prices, retry_at)
  SELECT j.tenant_id, j.legal_entity_id, j.principal_id, j.job_id, NEW.item_id, NEW.effect_id,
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
REVOKE ALL ON FUNCTION symmy_integration.queue_shop_copy() FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER symmy_effect_shop_copy AFTER UPDATE OF state ON symmy_integration.job_effects
FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state = 'settled'
  AND NEW.outcome ->> 'status' IN ('accepted_change', 'accepted_no_change', 'duplicate'))
EXECUTE FUNCTION symmy_integration.queue_shop_copy();
--> statement-breakpoint
-- A price that commits is copied even if its step never settles: the row is due when the step settles, or else when the
-- lease of its call is over. Every claim starts such a lease, also one that takes over an expired one.
CREATE TRIGGER symmy_effect_price_step AFTER UPDATE OF state, claim_token, lease_until ON symmy_integration.job_effects
FOR EACH ROW WHEN (NEW.state = 'attempting' AND NEW.effect #>> '{ref,operation,moduleId}' = 'commerce.pricing'
  AND (OLD.state, OLD.claim_token, OLD.lease_until) IS DISTINCT FROM (NEW.state, NEW.claim_token, NEW.lease_until))
EXECUTE FUNCTION symmy_integration.queue_shop_copy();
--> statement-breakpoint
-- An erased job no longer names its products. What the shop still misses of them is found by one copy of every product.
CREATE FUNCTION symmy_integration.requeue_erased_job_copies() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  WITH unnamed AS (
    DELETE FROM symmy_integration.shop_copies c WHERE c.tenant_id = NEW.tenant_id AND c.job_id = NEW.job_id
    RETURNING c.tenant_id, c.legal_entity_id, c.principal_id
  )
  INSERT INTO symmy_integration.shop_copies (tenant_id, legal_entity_id, principal_id)
  SELECT DISTINCT u.tenant_id, u.legal_entity_id, u.principal_id FROM unnamed u
  WHERE NOT EXISTS (
    SELECT 1 FROM symmy_integration.shop_copies c
    WHERE c.tenant_id = u.tenant_id AND c.legal_entity_id = u.legal_entity_id AND c.principal_id = u.principal_id
      AND c.job_id IS NULL AND c.catalog_product_id IS NULL AND c.codes IS NULL AND c.state = 'due'
      AND c.retry_at <= clock_timestamp()
  );
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.requeue_erased_job_copies() FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER symmy_erased_job_copies AFTER UPDATE OF fixture_id ON symmy_integration.import_jobs
FOR EACH ROW WHEN (OLD.fixture_id IS DISTINCT FROM NEW.fixture_id AND NEW.fixture_id = 'ERASED')
EXECUTE FUNCTION symmy_integration.requeue_erased_job_copies();
--> statement-breakpoint
-- What Pricing itself changed, without an import. A row is due once the price is Current: a scheduled price waits in its
-- row, any other for 10 seconds, so the variants one edit changes are copied together. A currency change has no product:
-- its row asks for a copy of every product. Which integration of the company holds the product only Catalog knows, so
-- each one that copies into the shop gets the change.
CREATE FUNCTION symmy_integration.record_symmy_price_change(p_tenant uuid, p_company uuid, p_change jsonb)
RETURNS TABLE(recorded integer) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE
  v_earliest timestamptz := clock_timestamp() + interval '10 seconds';
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_company IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid THEN
    RAISE EXCEPTION 'company scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_change ->> '_tag' IS NULL OR p_change ->> '_tag' NOT IN ('PRODUCT', 'EVERY_PRODUCT') THEN
    RAISE EXCEPTION 'unknown price change' USING ERRCODE = '22023';
  END IF;
  IF p_change ->> '_tag' = 'PRODUCT' AND (p_change ->> 'sellingLegalEntityId')::uuid IS DISTINCT FROM p_company THEN
    RETURN QUERY SELECT 0;
    RETURN;
  END IF;
  INSERT INTO symmy_integration.shop_copies
    (tenant_id, legal_entity_id, principal_id, catalog_product_id, prices, created_at, retry_at)
  SELECT p_tenant, p_company, integration.principal_id, (p_change #>> '{productRef,resourceId}')::uuid,
    coalesce((p_change ->> 'prices')::integer, 0), change.moment, change.moment
  FROM (
    SELECT DISTINCT r.principal_id FROM symmy_integration.job_routes r
    WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_company AND r.route_key = 'productsBatch' AND r.active
  ) integration
  CROSS JOIN (
    SELECT DISTINCT greatest(instant.value::timestamptz, v_earliest) AS moment
    FROM jsonb_array_elements_text(p_change -> 'currentAt') AS instant(value)
  ) change;
  GET DIAGNOSTICS recorded = ROW_COUNT;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.record_symmy_price_change(uuid,uuid,jsonb) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.record_symmy_price_change(uuid,uuid,jsonb) TO ontos_runtime;--> statement-breakpoint
-- Copies skipped before this ledger left no trace, so each integration once asks for a copy of every product.
INSERT INTO symmy_integration.shop_copies (tenant_id, legal_entity_id, principal_id)
SELECT DISTINCT tenant_id, legal_entity_id, principal_id FROM symmy_integration.job_routes
WHERE route_key = 'productsBatch' AND active AND legal_entity_id IS NOT NULL;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
