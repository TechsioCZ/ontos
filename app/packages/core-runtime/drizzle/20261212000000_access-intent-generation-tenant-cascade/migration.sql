-- A tenant's access intent generation goes with the tenant: deleting a tenant removes its access intent rows, whose
-- triggers advance the generation, so a RESTRICT key left the tenant undeletable.
ALTER TABLE "core"."access_intent_generations" DROP CONSTRAINT "access_intent_generations_tenant_id_tenants_tenant_id_fkey";
--> statement-breakpoint
ALTER TABLE "core"."access_intent_generations" ADD CONSTRAINT "access_intent_generations_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE CASCADE;
