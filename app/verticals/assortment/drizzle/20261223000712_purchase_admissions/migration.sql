CREATE TABLE "assortment"."assortment_purchase_admissions" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"storefront_id" text,
	"principal_id" uuid,
	"candidate_digest" text,
	"context_ref_hash" text,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "assortment_purchase_admissions_pk" PRIMARY KEY("tenant_id","legal_entity_id","storefront_id","principal_id","candidate_digest","context_ref_hash"),
	CONSTRAINT "assortment_purchase_admissions_candidate_ck" CHECK ("candidate_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "assortment_purchase_admissions_context_ck" CHECK ("context_ref_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "assortment_purchase_admissions_storefront_ck" CHECK (length("storefront_id") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "assortment"."assortment_purchase_admissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "assortment_purchase_admissions_expiry_idx" ON "assortment"."assortment_purchase_admissions" ("expires_at");--> statement-breakpoint
CREATE POLICY "assortment_purchase_admissions_request_select" ON "assortment"."assortment_purchase_admissions" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_purchase_admissions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_purchase_admissions"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_purchase_admissions_request_insert" ON "assortment"."assortment_purchase_admissions" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_purchase_admissions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_purchase_admissions"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_purchase_admissions_request_update" ON "assortment"."assortment_purchase_admissions" AS PERMISSIVE FOR UPDATE TO "assortment_runtime" USING ("assortment"."assortment_purchase_admissions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_purchase_admissions"."legal_entity_id" = (select trust.current_legal_entity_id())) WITH CHECK ("assortment"."assortment_purchase_admissions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_purchase_admissions"."legal_entity_id" = (select trust.current_legal_entity_id()));
--> statement-breakpoint
ALTER TABLE "assortment"."assortment_purchase_admissions" FORCE ROW LEVEL SECURITY;
