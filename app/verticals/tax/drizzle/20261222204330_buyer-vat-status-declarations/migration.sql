CREATE TABLE "tax"."tax_buyer_vat_status_declarations" (
	"tax_buyer_vat_status_declaration_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"legal_entity_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"actor_principal_id" uuid NOT NULL,
	"counterparty_ref" text NOT NULL,
	"evidence_note_ref" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"intent_fingerprint" text NOT NULL,
	"kind" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"revision" integer NOT NULL,
	"status" text,
	"valid_from" timestamp with time zone,
	"valid_to" timestamp with time zone,
	CONSTRAINT "tax_buyer_vat_status_declarations_scope_id_uk" UNIQUE("tenant_id","legal_entity_id","tax_buyer_vat_status_declaration_id"),
	CONSTRAINT "tax_buyer_vat_status_declarations_revision_uk" UNIQUE("tenant_id","legal_entity_id","counterparty_ref","revision"),
	CONSTRAINT "tax_buyer_vat_status_declarations_idempotency_uk" UNIQUE("tenant_id","idempotency_key"),
	CONSTRAINT "tax_buyer_vat_status_declarations_revision_ck" CHECK ("revision" >= 1),
	CONSTRAINT "tax_buyer_vat_status_declarations_counterparty_ck" CHECK ("counterparty_ref" = btrim("counterparty_ref") and length("counterparty_ref") between 1 and 300),
	CONSTRAINT "tax_buyer_vat_status_declarations_evidence_ck" CHECK ("evidence_note_ref" = btrim("evidence_note_ref") and length("evidence_note_ref") between 1 and 300),
	CONSTRAINT "tax_buyer_vat_status_declarations_kind_ck" CHECK ("kind" in ('DECLARED', 'WITHDRAWN')),
	CONSTRAINT "tax_buyer_vat_status_declarations_shape_ck" CHECK (("kind" = 'DECLARED' and "status" in ('VAT_PAYER', 'NON_PAYER') and "valid_from" is not null and ("valid_to" is null or "valid_to" > "valid_from") and "valid_from" <= "recorded_at") or ("kind" = 'WITHDRAWN' and "status" is null and "valid_from" is null and "valid_to" is null)),
	CONSTRAINT "tax_buyer_vat_status_declarations_fingerprint_ck" CHECK ("intent_fingerprint" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "tax"."tax_buyer_vat_status_declarations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "tax_buyer_vat_status_declarations_counterparty_idx" ON "tax"."tax_buyer_vat_status_declarations" ("tenant_id","legal_entity_id","counterparty_ref");--> statement-breakpoint
CREATE POLICY "tax_buyer_vat_status_declarations_scope_select" ON "tax"."tax_buyer_vat_status_declarations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("tax"."tax_buyer_vat_status_declarations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."tax_buyer_vat_status_declarations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tax_buyer_vat_status_declarations_scope_insert" ON "tax"."tax_buyer_vat_status_declarations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("tax"."tax_buyer_vat_status_declarations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."tax_buyer_vat_status_declarations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tax_buyer_vat_status_declarations_scope_update" ON "tax"."tax_buyer_vat_status_declarations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("tax"."tax_buyer_vat_status_declarations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."tax_buyer_vat_status_declarations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("tax"."tax_buyer_vat_status_declarations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."tax_buyer_vat_status_declarations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tax_buyer_vat_status_declarations_scope_delete" ON "tax"."tax_buyer_vat_status_declarations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("tax"."tax_buyer_vat_status_declarations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."tax_buyer_vat_status_declarations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "tax"."tax_buyer_vat_status_declarations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER "tax_buyer_vat_status_declarations_append_only" BEFORE UPDATE OR DELETE ON "tax"."tax_buyer_vat_status_declarations" FOR EACH ROW EXECUTE FUNCTION "tax"."reject_immutable_mutation"();
