ALTER TABLE "tax"."tax_buyer_vat_status_declarations" ADD COLUMN "source" text DEFAULT 'ONTOS_MANUAL' NOT NULL;--> statement-breakpoint
ALTER TABLE "tax"."tax_buyer_vat_status_declarations" ADD COLUMN "issuer_id" text;--> statement-breakpoint
ALTER TABLE "tax"."tax_buyer_vat_status_declarations" ADD COLUMN "source_namespace" text;--> statement-breakpoint
ALTER TABLE "tax"."tax_buyer_vat_status_declarations" ADD COLUMN "route_id" text;--> statement-breakpoint
ALTER TABLE "tax"."tax_buyer_vat_status_declarations" ADD COLUMN "source_record_id" text;--> statement-breakpoint
ALTER TABLE "tax"."tax_buyer_vat_status_declarations" ADD COLUMN "source_revision" text;--> statement-breakpoint
ALTER TABLE "tax"."tax_buyer_vat_status_declarations" ADD CONSTRAINT "tax_buyer_vat_status_declarations_source_ck" CHECK (("source" = 'ONTOS_MANUAL' and num_nonnulls("issuer_id", "source_namespace", "route_id", "source_record_id", "source_revision") = 0) or ("source" = 'ERP_VIA_SYMMY' and "kind" = 'DECLARED' and "status" is not null and "valid_to" is null and num_nonnulls("issuer_id", "source_namespace", "route_id", "source_record_id", "source_revision") = 5));