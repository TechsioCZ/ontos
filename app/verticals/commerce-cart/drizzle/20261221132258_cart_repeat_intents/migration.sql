CREATE TABLE "commerce_cart"."cart_repeat_intents" (
	"action_invocation_id" uuid NOT NULL,
	"cart_id" uuid NOT NULL,
	"closed_cart_id" uuid,
	"closed_revision_number" integer,
	"legal_entity_id" uuid NOT NULL,
	"lines" jsonb NOT NULL,
	"repeat_purchase_intent_id" uuid,
	"revision_id" uuid NOT NULL,
	"scope_key" text NOT NULL,
	"source_order_ref" jsonb NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "cart_repeat_intents_pk" PRIMARY KEY("tenant_id","repeat_purchase_intent_id"),
	CONSTRAINT "cart_repeat_intents_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "cart_repeat_intents_closed_ck" CHECK (("closed_cart_id" is null) = ("closed_revision_number" is null)),
	CONSTRAINT "cart_repeat_intents_size_ck" CHECK (octet_length("lines"::text) between 2 and 262144 and octet_length("source_order_ref"::text) between 2 and 4096)
);
--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_repeat_intents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_repeat_intents" ADD CONSTRAINT "cart_repeat_intents_revision_fk" FOREIGN KEY ("tenant_id","legal_entity_id","cart_id","revision_id") REFERENCES "commerce_cart"."cart_revisions"("tenant_id","legal_entity_id","cart_id","revision_id");--> statement-breakpoint
CREATE POLICY "cart_repeat_intents_scope_select" ON "commerce_cart"."cart_repeat_intents" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_cart"."cart_repeat_intents"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_repeat_intents"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_repeat_intents_scope_insert" ON "commerce_cart"."cart_repeat_intents" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_cart"."cart_repeat_intents"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_repeat_intents"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_repeat_intents_scope_update" ON "commerce_cart"."cart_repeat_intents" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_cart"."cart_repeat_intents"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_repeat_intents"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_cart"."cart_repeat_intents"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_repeat_intents"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_repeat_intents_scope_delete" ON "commerce_cart"."cart_repeat_intents" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_cart"."cart_repeat_intents"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_repeat_intents"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
-- A repeat record is evidence of what one deliberate repeat did: the runtime reads and appends it and never changes it.
-- It stays immutable (fail closed): a later ANONYMIZE or DELETE needs Privacy's Disposition Decision (#1781) and its own
-- reviewed change of this guard. Nothing here claims an erasure.
GRANT SELECT, INSERT ON TABLE commerce_cart.cart_repeat_intents TO ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER cart_repeat_intents_immutable BEFORE UPDATE OR DELETE ON commerce_cart.cart_repeat_intents FOR EACH ROW EXECUTE FUNCTION commerce_cart.reject_immutable_change();
--> statement-breakpoint
ALTER TABLE commerce_cart.cart_repeat_intents FORCE ROW LEVEL SECURITY;
