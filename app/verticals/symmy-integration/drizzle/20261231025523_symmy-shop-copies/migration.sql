-- What the shop does not hold yet, written in the transaction that settles an accepted effect of a products import.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "symmy_integration"."shop_copies" (
	"codes" text[],
	"copy_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"item_id" uuid,
	"job_id" uuid,
	"legal_entity_id" uuid NOT NULL,
	"prices" integer DEFAULT 0 NOT NULL,
	"reason" text,
	"retry_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"state" text DEFAULT 'due' NOT NULL,
	"tenant_id" uuid NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "symmy_shop_copies_state_ck" CHECK ("state" in ('due', 'failed', 'differs')),
	CONSTRAINT "symmy_shop_copies_source_ck" CHECK (("job_id" is null) = ("item_id" is null)),
	CONSTRAINT "symmy_shop_copies_counts_ck" CHECK ("prices" >= 0 and "tries" >= 0)
);
--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "symmy_shop_copies_due_ix" ON "symmy_integration"."shop_copies" ("tenant_id","legal_entity_id","state","retry_at");--> statement-breakpoint
CREATE INDEX "symmy_shop_copies_job_ix" ON "symmy_integration"."shop_copies" ("tenant_id","job_id");--> statement-breakpoint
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
  INSERT INTO symmy_integration.shop_copies (tenant_id, legal_entity_id, job_id, item_id, prices)
  SELECT j.tenant_id, j.legal_entity_id, j.job_id, NEW.item_id,
    CASE WHEN NEW.effect #>> '{ref,operation,moduleId}' = 'commerce.pricing' THEN 1 ELSE 0 END
  FROM symmy_integration.import_jobs j
  WHERE j.tenant_id = NEW.tenant_id AND j.job_id = NEW.job_id AND j.route_key = 'productsBatch'
    AND j.legal_entity_id IS NOT NULL;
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
-- Copies skipped before this ledger left no trace, so each company once asks for a copy of every product.
INSERT INTO symmy_integration.shop_copies (tenant_id, legal_entity_id)
SELECT DISTINCT tenant_id, legal_entity_id FROM symmy_integration.job_routes
WHERE route_key = 'productsBatch' AND active AND legal_entity_id IS NOT NULL;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
