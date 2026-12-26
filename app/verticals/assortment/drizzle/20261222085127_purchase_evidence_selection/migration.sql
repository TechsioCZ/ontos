ALTER TABLE "assortment"."assortment_purchase_evidence_bindings" ADD COLUMN "selection" jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "assortment"."assortment_purchase_evidence_bindings" ADD CONSTRAINT "assortment_purchase_evidence_bindings_selection_ck" CHECK (jsonb_typeof("selection") = 'object');--> statement-breakpoint
ALTER TABLE "assortment"."assortment_purchase_evidence_bindings" FORCE ROW LEVEL SECURITY;
