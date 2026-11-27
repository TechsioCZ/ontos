CREATE TABLE "commerce_customer_context"."retail_portal_permission_grant_transitions" (
	"retail_portal_permission_grant_transition_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"legal_entity_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"authority" text NOT NULL,
	"binding_revision" integer NOT NULL,
	"catalog_revision" text NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"permission_code" text NOT NULL,
	"retail_portal_profile_binding_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"transition" text NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"actor_principal_id" uuid NOT NULL,
	"reason" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ccc_portal_permission_grants_scope_id_uk" UNIQUE("tenant_id","legal_entity_id","retail_portal_permission_grant_transition_id"),
	CONSTRAINT "ccc_portal_permission_grants_revision_uk" UNIQUE("tenant_id","legal_entity_id","retail_portal_profile_binding_id","binding_revision","permission_code","revision"),
	CONSTRAINT "ccc_portal_permission_grants_revision_ck" CHECK ("revision" > 0),
	CONSTRAINT "ccc_portal_permission_grants_binding_revision_ck" CHECK ("binding_revision" > 0),
	CONSTRAINT "ccc_portal_permission_grants_code_ck" CHECK ("permission_code" in ('retail.profile.read', 'retail.settings.payment_term_preference.manage', 'retail.address_book.use', 'retail.address_book.manage', 'retail.history.read', 'retail.repeat_order', 'retail.aftercare.read', 'retail.claim.create', 'retail.consent.manage', 'retail.notifications.manage')),
	CONSTRAINT "ccc_portal_permission_grants_transition_ck" CHECK ("transition" = 'GRANTED' or ("transition" = 'REVOKED' and "authority" = 'ADMINISTRATION')),
	CONSTRAINT "ccc_portal_permission_grants_authority_ck" CHECK ("authority" in ('ENROLLMENT_BIND', 'ADMINISTRATION', 'MIGRATED_BASELINE')),
	CONSTRAINT "ccc_portal_permission_grants_catalog_ck" CHECK ("catalog_revision" = btrim("catalog_revision") and length("catalog_revision") > 0),
	CONSTRAINT "ccc_portal_permission_grants_reason_ck" CHECK ("reason" is null or ("reason" = btrim("reason") and length("reason") > 0))
);
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."retail_portal_permission_grant_transitions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."retail_portal_permission_grant_transitions" ADD CONSTRAINT "ccc_portal_permission_grants_binding_fk" FOREIGN KEY ("tenant_id","legal_entity_id","retail_portal_profile_binding_id") REFERENCES "commerce_customer_context"."retail_portal_profile_bindings"("tenant_id","legal_entity_id","retail_portal_profile_binding_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "ccc_portal_permission_grants_scope_select" ON "commerce_customer_context"."retail_portal_permission_grant_transitions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_customer_context"."retail_portal_permission_grant_transitions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."retail_portal_permission_grant_transitions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_portal_permission_grants_scope_insert" ON "commerce_customer_context"."retail_portal_permission_grant_transitions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_customer_context"."retail_portal_permission_grant_transitions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."retail_portal_permission_grant_transitions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_portal_permission_grants_scope_update" ON "commerce_customer_context"."retail_portal_permission_grant_transitions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_customer_context"."retail_portal_permission_grant_transitions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."retail_portal_permission_grant_transitions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_customer_context"."retail_portal_permission_grant_transitions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."retail_portal_permission_grant_transitions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_portal_permission_grants_scope_delete" ON "commerce_customer_context"."retail_portal_permission_grant_transitions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_customer_context"."retail_portal_permission_grant_transitions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."retail_portal_permission_grant_transitions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_portal_permission_grants_scope_owner_routine" ON "commerce_customer_context"."retail_portal_permission_grant_transitions" AS PERMISSIVE FOR ALL TO public USING ("commerce_customer_context"."retail_portal_permission_grant_transitions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."retail_portal_permission_grant_transitions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_customer_context"."retail_portal_permission_grant_transitions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."retail_portal_permission_grant_transitions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);