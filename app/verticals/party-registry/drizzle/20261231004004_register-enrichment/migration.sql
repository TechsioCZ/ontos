CREATE TABLE "party"."party_register_enrichment" (
	"tenant_id" uuid,
	"party_id" uuid,
	"register" text,
	"identifier" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt" timestamp with time zone DEFAULT now() NOT NULL,
	"evidence_ref" uuid,
	"observed_at" timestamp with time zone,
	CONSTRAINT "party_register_enrichment_pkey" PRIMARY KEY("tenant_id","party_id","register"),
	CONSTRAINT "party_register_enrichment_input" CHECK (("register" = 'ARES' and "identifier" ~ '^[0-9]{8}$') or ("register" = 'VIES' and "identifier" ~ '^CZ([0-9]{8}|699[0-9]{6})$'))
);
--> statement-breakpoint
ALTER TABLE "party"."party_register_enrichment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "party_register_enrichment_due" ON "party"."party_register_enrichment" ("tenant_id","register","next_attempt","party_id") WHERE "status" = 'pending';--> statement-breakpoint
ALTER TABLE "party"."party_register_enrichment" ADD CONSTRAINT "party_register_enrichment_party_fk" FOREIGN KEY ("tenant_id","party_id") REFERENCES "party"."parties"("tenant_id","party_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "party_register_enrichment_tenant_select" ON "party"."party_register_enrichment" AS PERMISSIVE FOR SELECT TO "party_registry_runtime" USING ("party"."party_register_enrichment"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "party_register_enrichment_tenant_insert" ON "party"."party_register_enrichment" AS PERMISSIVE FOR INSERT TO "party_registry_runtime" WITH CHECK ("party"."party_register_enrichment"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "party_register_enrichment_tenant_update" ON "party"."party_register_enrichment" AS PERMISSIVE FOR UPDATE TO "party_registry_runtime" USING ("party"."party_register_enrichment"."tenant_id" = (select trust.current_tenant_id())) WITH CHECK ("party"."party_register_enrichment"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "party_register_enrichment_tenant_delete" ON "party"."party_register_enrichment" AS PERMISSIVE FOR DELETE TO "party_registry_runtime" USING ("party"."party_register_enrichment"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "party_register_enrichment_tenant_worker_select" ON "party"."party_register_enrichment" AS PERMISSIVE FOR SELECT TO "party_registry_worker" USING ("party"."party_register_enrichment"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "party"."party_register_enrichment" FORCE ROW LEVEL SECURITY;
