-- Main created this table in 20261201145013_access-write-provenance, which demo never applied. Demo takes main's
-- access writes (#2249), which record their provenance here, so the same statements run after demo's own history.
CREATE TABLE "core"."access_write_provenance" (
	"change" text,
	"correlation_id" text NOT NULL,
	"executor_auth_method" text NOT NULL,
	"executor_kind" text NOT NULL,
	"executor_principal_id" uuid NOT NULL,
	"impersonator_principal_id" uuid,
	"record_id" uuid,
	"record_kind" text,
	"recorded_at" timestamp with time zone NOT NULL,
	"source_module_key" text NOT NULL,
	"source_ref" text NOT NULL,
	"subject_principal_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "access_write_provenance_pk" PRIMARY KEY("tenant_id","record_id","record_kind","change"),
	CONSTRAINT "access_write_provenance_record_kind_ck" CHECK ("record_kind" in ('assignment', 'membership', 'role', 'role_revision')),
	CONSTRAINT "access_write_provenance_change_ck" CHECK ("change" in ('created', 'ended')),
	CONSTRAINT "access_write_provenance_executor_kind_ck" CHECK ("executor_kind" in ('human', 'service', 'integration', 'agent', 'system', 'unknown')),
	CONSTRAINT "access_write_provenance_auth_method_ck" CHECK ("executor_auth_method" in ('session', 'api_key', 'system', 'support_impersonation')),
	CONSTRAINT "access_write_provenance_impersonation_ck" CHECK (("executor_auth_method" = 'support_impersonation') = ("impersonator_principal_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "core"."access_write_provenance" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."access_write_provenance" ADD CONSTRAINT "access_write_provenance_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."access_write_provenance" ADD CONSTRAINT "access_write_provenance_subject_fk" FOREIGN KEY ("tenant_id","subject_principal_id") REFERENCES "core"."principals"("tenant_id","principal_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "access_write_provenance_select" ON "core"."access_write_provenance" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."access_write_provenance"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "access_write_provenance_insert" ON "core"."access_write_provenance" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."access_write_provenance"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
-- Provenance is evidence: only its own tenant reads and appends it, and nothing rewrites or removes it.
ALTER TABLE "core"."access_write_provenance" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TRIGGER core_access_write_provenance_append_only
BEFORE UPDATE OR DELETE ON core.access_write_provenance
FOR EACH ROW EXECUTE FUNCTION core.reject_access_append_only_change();
--> statement-breakpoint
CREATE TRIGGER core_access_write_provenance_no_truncate
BEFORE TRUNCATE ON core.access_write_provenance
FOR EACH STATEMENT EXECUTE FUNCTION core.reject_access_append_only_change();
--> statement-breakpoint
GRANT SELECT, INSERT ON core.access_write_provenance TO ontos_runtime;--> statement-breakpoint
REVOKE UPDATE, DELETE ON core.access_write_provenance FROM ontos_runtime;
