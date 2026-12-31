-- One row a variant let any integration of the tenant replace the sales terms another company's import had stated, also
-- when Catalog then refused that import, and the copy of any company read them. Each company and integration has its own.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "symmy_integration"."variant_company_terms" (
	"job_id" uuid NOT NULL,
	"legal_entity_id" uuid,
	"principal_id" uuid,
	"tenant_id" uuid,
	"terms" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"variant_id" uuid,
	CONSTRAINT "symmy_variant_company_terms_pk" PRIMARY KEY("tenant_id","legal_entity_id","principal_id","variant_id"),
	CONSTRAINT "symmy_variant_company_terms_terms_ck" CHECK (jsonb_typeof("terms") = 'object')
);
--> statement-breakpoint
ALTER TABLE "symmy_integration"."variant_company_terms" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "symmy_variant_company_terms_tenant_select" ON "symmy_integration"."variant_company_terms" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("symmy_integration"."variant_company_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_variant_company_terms_tenant_insert" ON "symmy_integration"."variant_company_terms" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("symmy_integration"."variant_company_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_variant_company_terms_tenant_update" ON "symmy_integration"."variant_company_terms" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("symmy_integration"."variant_company_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("symmy_integration"."variant_company_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_variant_company_terms_tenant_delete" ON "symmy_integration"."variant_company_terms" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("symmy_integration"."variant_company_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE symmy_integration.variant_company_terms FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE symmy_integration.variant_company_terms FROM PUBLIC, ontos_runtime;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE symmy_integration.variant_company_terms TO ontos_runtime;--> statement-breakpoint
-- The release before this one goes on writing the old table until it stops: its rows are brought over as they come.
CREATE FUNCTION symmy_integration.carry_variant_sales_terms() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  INSERT INTO symmy_integration.variant_company_terms AS kept
    (tenant_id, legal_entity_id, principal_id, variant_id, job_id, terms, updated_at)
  SELECT j.tenant_id, j.legal_entity_id, j.principal_id, NEW.variant_id, NEW.job_id, NEW.terms, NEW.updated_at
  FROM symmy_integration.import_jobs j
  WHERE j.tenant_id = NEW.tenant_id AND j.job_id = NEW.job_id AND j.legal_entity_id IS NOT NULL
  ON CONFLICT (tenant_id, legal_entity_id, principal_id, variant_id) DO UPDATE
    SET job_id = excluded.job_id, terms = kept.terms || excluded.terms, updated_at = clock_timestamp();
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.carry_variant_sales_terms() FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER symmy_variant_terms_carry AFTER INSERT OR UPDATE ON symmy_integration.variant_sales_terms
FOR EACH ROW EXECUTE FUNCTION symmy_integration.carry_variant_sales_terms();--> statement-breakpoint
-- What is kept belongs to the company and integration whose job stated it last; no other one can be named any more.
INSERT INTO symmy_integration.variant_company_terms
  (tenant_id, legal_entity_id, principal_id, variant_id, job_id, terms, updated_at)
SELECT j.tenant_id, j.legal_entity_id, j.principal_id, t.variant_id, t.job_id, t.terms, t.updated_at
FROM symmy_integration.variant_sales_terms t
JOIN symmy_integration.import_jobs j ON j.tenant_id = t.tenant_id AND j.job_id = t.job_id
WHERE j.legal_entity_id IS NOT NULL
ON CONFLICT DO NOTHING;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
