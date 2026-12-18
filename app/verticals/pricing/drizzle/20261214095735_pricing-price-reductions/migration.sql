CREATE TABLE "pricing"."price_reduction_declarations" (
	"price_reduction_declaration_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"price_id" uuid NOT NULL,
	"price_revision_id" uuid NOT NULL,
	"declaration_number" integer NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"withdrawn" boolean NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pricing_price_reduction_declarations_number_uk" UNIQUE("tenant_id","legal_entity_id","price_id","price_revision_id","declaration_number"),
	CONSTRAINT "pricing_price_reduction_declarations_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "pricing_price_reduction_declarations_number_ck" CHECK ("declaration_number" > 0),
	CONSTRAINT "pricing_price_reduction_declarations_period_ck" CHECK ("ends_at" is null or "ends_at" > "starts_at"),
	CONSTRAINT "pricing_price_reduction_declarations_reason_ck" CHECK ("reason" = btrim("reason") and length("reason") between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "pricing"."price_reduction_declarations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pricing"."price_reduction_declarations" ADD CONSTRAINT "pricing_price_reduction_declarations_revision_fk" FOREIGN KEY ("tenant_id","legal_entity_id","price_id","price_revision_id") REFERENCES "pricing"."price_revisions"("tenant_id","legal_entity_id","price_id","price_revision_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "pricing_price_reduction_declarations_scope_select" ON "pricing"."price_reduction_declarations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("pricing"."price_reduction_declarations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "pricing"."price_reduction_declarations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "pricing_price_reduction_declarations_scope_insert" ON "pricing"."price_reduction_declarations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("pricing"."price_reduction_declarations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "pricing"."price_reduction_declarations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "pricing_price_reduction_declarations_scope_update" ON "pricing"."price_reduction_declarations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING (false) WITH CHECK (false);--> statement-breakpoint
CREATE POLICY "pricing_price_reduction_declarations_scope_delete" ON "pricing"."price_reduction_declarations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING (false);--> statement-breakpoint
ALTER TABLE "pricing"."price_reduction_declarations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "pricing"."price_reduction_declarations" FROM PUBLIC, "ontos_runtime";--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "pricing"."price_reduction_declarations" TO "ontos_runtime";
