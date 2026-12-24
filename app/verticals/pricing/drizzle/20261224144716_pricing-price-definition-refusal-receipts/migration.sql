CREATE TABLE "pricing"."price_definition_refusal_receipts" (
	"tenant_id" uuid,
	"legal_entity_id" uuid NOT NULL,
	"action_invocation_id" uuid,
	"acting_principal_id" uuid NOT NULL,
	"assessment" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pricing_price_definition_refusals_pk" PRIMARY KEY("tenant_id","action_invocation_id"),
	CONSTRAINT "pricing_price_definition_refusals_assessment_ck" CHECK (jsonb_typeof("assessment") = 'object' and "assessment"->>'outcome' in ('PRICE_SOURCE_ASSERTION_KNOWN_INVALID', 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD'))
);
--> statement-breakpoint
ALTER TABLE "pricing"."price_definition_refusal_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "pricing_price_definition_refusal_receipts_scope_select" ON "pricing"."price_definition_refusal_receipts" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("pricing"."price_definition_refusal_receipts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "pricing"."price_definition_refusal_receipts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "pricing_price_definition_refusal_receipts_scope_insert" ON "pricing"."price_definition_refusal_receipts" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("pricing"."price_definition_refusal_receipts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "pricing"."price_definition_refusal_receipts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "pricing_price_definition_refusal_receipts_scope_update" ON "pricing"."price_definition_refusal_receipts" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING (false) WITH CHECK (false);--> statement-breakpoint
CREATE POLICY "pricing_price_definition_refusal_receipts_scope_delete" ON "pricing"."price_definition_refusal_receipts" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING (false);--> statement-breakpoint
ALTER TABLE "pricing"."price_definition_refusal_receipts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "pricing"."price_definition_refusal_receipts" FROM PUBLIC, "ontos_runtime";--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "pricing"."price_definition_refusal_receipts" TO "ontos_runtime";
