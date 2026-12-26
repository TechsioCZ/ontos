CREATE TABLE "commerce_cart"."cart_selection_preparations" (
	"cart_id" uuid,
	"legal_entity_id" uuid NOT NULL,
	"origin_revision_id" uuid NOT NULL,
	"preparation" jsonb NOT NULL,
	"selection_id" uuid,
	"tenant_id" uuid,
	CONSTRAINT "cart_selection_preparations_pk" PRIMARY KEY("tenant_id","cart_id","selection_id"),
	CONSTRAINT "cart_selection_preparations_size_ck" CHECK (octet_length("preparation"::text) between 2 and 16384)
);
--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_selection_preparations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_selection_preparations" ADD CONSTRAINT "cart_selection_preparations_occurrence_fk" FOREIGN KEY ("tenant_id","cart_id","origin_revision_id","selection_id") REFERENCES "commerce_cart"."cart_revision_selections"("tenant_id","cart_id","revision_id","selection_id");--> statement-breakpoint
CREATE POLICY "cart_selection_preparations_scope_select" ON "commerce_cart"."cart_selection_preparations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_cart"."cart_selection_preparations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_selection_preparations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_selection_preparations_scope_insert" ON "commerce_cart"."cart_selection_preparations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_cart"."cart_selection_preparations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_selection_preparations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_selection_preparations_scope_update" ON "commerce_cart"."cart_selection_preparations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_cart"."cart_selection_preparations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_selection_preparations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_cart"."cart_selection_preparations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_selection_preparations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_selection_preparations_scope_delete" ON "commerce_cart"."cart_selection_preparations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_cart"."cart_selection_preparations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_selection_preparations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
-- A preparation is evidence about an immutable occurrence: the runtime reads and writes it once and never changes it.
GRANT SELECT, INSERT ON TABLE commerce_cart.cart_selection_preparations TO ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER cart_selection_preparations_immutable BEFORE UPDATE OR DELETE ON commerce_cart.cart_selection_preparations FOR EACH ROW EXECUTE FUNCTION commerce_cart.reject_immutable_change();

--> statement-breakpoint
ALTER TABLE commerce_cart.cart_selection_preparations FORCE ROW LEVEL SECURITY;
