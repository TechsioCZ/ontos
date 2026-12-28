CREATE TABLE "commerce_cart"."cart_diagnostic_records" (
	"actor_kind" text NOT NULL,
	"cart_id" uuid,
	"classification" text NOT NULL,
	"effect_identity" uuid,
	"expected_revision" integer,
	"observed_at" timestamp with time zone NOT NULL,
	"operation" text NOT NULL,
	"owner" text,
	"reason" text NOT NULL,
	"record_key" text,
	"request_ref" text NOT NULL,
	"resulting_revision" integer,
	"tenant_id" uuid,
	CONSTRAINT "cart_diagnostic_records_pk" PRIMARY KEY("tenant_id","record_key"),
	CONSTRAINT "cart_diagnostic_records_actor_ck" CHECK ("actor_kind" in ('BUYER', 'GUEST', 'RETAIL', 'SYSTEM')),
	CONSTRAINT "cart_diagnostic_records_classification_ck" CHECK ("classification" in ('ACCEPTED', 'CONFLICT', 'PARTIAL_READ', 'REJECTED', 'REPLAY', 'UNCONFIRMED')),
	CONSTRAINT "cart_diagnostic_records_operation_ck" CHECK ("operation" in ('ADD', 'CHANGE', 'CHOICE', 'CLOSE_INACTIVE', 'CONFIRM_PRICE', 'READ', 'REMOVE', 'REPEAT_ORDER', 'TRANSFER')),
	CONSTRAINT "cart_diagnostic_records_reason_ck" CHECK ("reason" in ('AUTHORITY_DENIED', 'AUTHORITY_UNAVAILABLE', 'CART_CLOSED', 'CART_NOT_FOUND', 'INPUT_INVALID', 'NONE', 'OWNER_REJECTED', 'OWNER_UNAVAILABLE', 'PRICE_TERMS_CHANGED', 'REVISION_CONFLICT', 'STORAGE_UNAVAILABLE')),
	CONSTRAINT "cart_diagnostic_records_owner_ck" CHECK ("owner" is null or "owner" in ('PURCHASING_CONTEXT', 'CATALOG', 'QUANTITY_RESOLUTION', 'ASSORTMENT', 'AVAILABILITY', 'PRICING', 'TAX', 'PURCHASE_CURRENCY', 'PAYMENT_TERMS')),
	CONSTRAINT "cart_diagnostic_records_key_ck" CHECK (char_length("record_key") between 1 and 600),
	CONSTRAINT "cart_diagnostic_records_reference_ck" CHECK ("request_ref" ~ '^[A-Za-z0-9._:-]{1,200}$'),
	CONSTRAINT "cart_diagnostic_records_revision_ck" CHECK (("expected_revision" is null or "expected_revision" >= 1) and ("resulting_revision" is null or "resulting_revision" >= 1))
);
--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_diagnostic_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "cart_diagnostic_records_time_idx" ON "commerce_cart"."cart_diagnostic_records" ("tenant_id","observed_at" DESC NULLS LAST,"record_key" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "cart_diagnostic_records_request_idx" ON "commerce_cart"."cart_diagnostic_records" ("tenant_id","request_ref");--> statement-breakpoint
CREATE INDEX "cart_diagnostic_records_cart_idx" ON "commerce_cart"."cart_diagnostic_records" ("tenant_id","cart_id","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE POLICY "cart_diagnostic_records_scope_select" ON "commerce_cart"."cart_diagnostic_records" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_cart"."cart_diagnostic_records"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_diagnostic_records_scope_insert" ON "commerce_cart"."cart_diagnostic_records" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_cart"."cart_diagnostic_records"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_diagnostic_records_scope_update" ON "commerce_cart"."cart_diagnostic_records" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_cart"."cart_diagnostic_records"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("commerce_cart"."cart_diagnostic_records"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_diagnostic_records_scope_delete" ON "commerce_cart"."cart_diagnostic_records" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_cart"."cart_diagnostic_records"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);
--> statement-breakpoint
-- A diagnostic record is evidence of what one Cart operation did: the runtime reads and appends it and never changes it.
-- It stays immutable (fail closed): a later ANONYMIZE or DELETE needs Privacy's Disposition Decision for the
-- `commerce.cart.diagnostics` scope (#1781, #1978) and its own reviewed change of this guard. No retention period, timer
-- or default is chosen here, and nothing claims an erasure.
GRANT SELECT, INSERT ON TABLE commerce_cart.cart_diagnostic_records TO ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER cart_diagnostic_records_immutable BEFORE UPDATE OR DELETE ON commerce_cart.cart_diagnostic_records FOR EACH ROW EXECUTE FUNCTION commerce_cart.reject_immutable_change();
--> statement-breakpoint
ALTER TABLE commerce_cart.cart_diagnostic_records FORCE ROW LEVEL SECURITY;
