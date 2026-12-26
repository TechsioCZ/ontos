CREATE TABLE "commerce_cart"."cart_price_confirmations" (
	"action_invocation_id" uuid,
	"cart_id" uuid NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"ordinal" bigint GENERATED ALWAYS AS IDENTITY (sequence name "commerce_cart"."cart_price_confirmations_ordinal_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"revision_id" uuid NOT NULL,
	"tenant_id" uuid,
	"terms" jsonb NOT NULL,
	CONSTRAINT "cart_price_confirmations_pk" PRIMARY KEY("tenant_id","action_invocation_id"),
	CONSTRAINT "cart_price_confirmations_ordinal_uk" UNIQUE("tenant_id","cart_id","ordinal"),
	CONSTRAINT "cart_price_confirmations_size_ck" CHECK (octet_length("terms"::text) between 2 and 262144)
);
--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_price_confirmations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_price_confirmations" ADD CONSTRAINT "cart_price_confirmations_revision_fk" FOREIGN KEY ("tenant_id","legal_entity_id","cart_id","revision_id") REFERENCES "commerce_cart"."cart_revisions"("tenant_id","legal_entity_id","cart_id","revision_id");--> statement-breakpoint
CREATE POLICY "cart_price_confirmations_scope_select" ON "commerce_cart"."cart_price_confirmations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_cart"."cart_price_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_price_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_price_confirmations_scope_insert" ON "commerce_cart"."cart_price_confirmations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_cart"."cart_price_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_price_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_price_confirmations_scope_update" ON "commerce_cart"."cart_price_confirmations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_cart"."cart_price_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_price_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_cart"."cart_price_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_price_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_price_confirmations_scope_delete" ON "commerce_cart"."cart_price_confirmations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_cart"."cart_price_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_price_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
-- A confirmation is evidence of what the customer accepted: the runtime reads and appends it and never changes it.
GRANT SELECT, INSERT ON TABLE commerce_cart.cart_price_confirmations TO ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER cart_price_confirmations_immutable BEFORE UPDATE OR DELETE ON commerce_cart.cart_price_confirmations FOR EACH ROW EXECUTE FUNCTION commerce_cart.reject_immutable_change();
--> statement-breakpoint
ALTER TABLE commerce_cart.cart_price_confirmations FORCE ROW LEVEL SECURITY;
