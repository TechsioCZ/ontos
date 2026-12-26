ALTER TABLE "assortment"."assortment_purchase_evidence_bindings" ADD COLUMN "issued_to_kind" text NOT NULL;--> statement-breakpoint
ALTER TABLE "assortment"."assortment_purchase_evidence_bindings" ADD COLUMN "issued_to_ref" text NOT NULL;--> statement-breakpoint
ALTER TABLE "assortment"."assortment_purchase_evidence_bindings" ADD CONSTRAINT "assortment_purchase_evidence_bindings_issued_to_ck" CHECK ("issued_to_kind" in ('PRINCIPAL', 'GUEST'));--> statement-breakpoint
ALTER TABLE "assortment"."assortment_purchase_evidence_bindings" FORCE ROW LEVEL SECURITY;
