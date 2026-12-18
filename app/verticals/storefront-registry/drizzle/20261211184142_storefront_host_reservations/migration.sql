CREATE TABLE "storefront_registry"."storefront_host_reservations" (
	"host" text PRIMARY KEY,
	"host_normalizer_version" integer NOT NULL,
	"tenant_id" uuid NOT NULL,
	"storefront_application_id" uuid NOT NULL,
	"state" text NOT NULL,
	"current_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storefront_registry_host_reservations_host_ck" CHECK (length("host") between 1 and 253 and "host" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
	CONSTRAINT "storefront_registry_host_reservations_version_ck" CHECK ("host_normalizer_version" = 1),
	CONSTRAINT "storefront_registry_host_reservations_state_ck" CHECK ("state" in ('CURRENT', 'RELEASED')),
	CONSTRAINT "storefront_registry_host_reservations_revision_ck" CHECK ("current_revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "storefront_registry"."storefront_host_revisions" (
	"storefront_host_revision_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"host" text NOT NULL,
	"revision_number" integer NOT NULL,
	"state" text NOT NULL,
	"tenant_id" uuid NOT NULL,
	"storefront_application_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storefront_registry_host_revisions_number_uk" UNIQUE("host","revision_number"),
	CONSTRAINT "storefront_registry_host_revisions_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "storefront_registry_host_revisions_number_ck" CHECK ("revision_number" > 0),
	CONSTRAINT "storefront_registry_host_revisions_state_ck" CHECK ("state" in ('CURRENT', 'RELEASED')),
	CONSTRAINT "storefront_registry_host_revisions_reason_ck" CHECK ("reason" = btrim("reason") and length("reason") between 1 and 500)
);
--> statement-breakpoint
CREATE INDEX "storefront_registry_host_reservations_application_idx" ON "storefront_registry"."storefront_host_reservations" ("tenant_id","storefront_application_id");--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_host_reservations" ADD CONSTRAINT "storefront_registry_host_reservations_application_fk" FOREIGN KEY ("tenant_id","storefront_application_id") REFERENCES "storefront_registry"."storefront_applications"("tenant_id","storefront_application_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_host_revisions" ADD CONSTRAINT "storefront_registry_host_revisions_host_fk" FOREIGN KEY ("host") REFERENCES "storefront_registry"."storefront_host_reservations"("host") ON DELETE RESTRICT;