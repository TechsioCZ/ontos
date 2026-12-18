CREATE TABLE "storefront_registry"."storefront_host_noop_invocations" (
	"tenant_id" uuid,
	"action_invocation_id" uuid,
	"host" text NOT NULL,
	"operation" text NOT NULL,
	"revision_number" integer NOT NULL,
	"storefront_application_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storefront_registry_host_noop_invocations_pk" PRIMARY KEY("tenant_id","action_invocation_id"),
	CONSTRAINT "storefront_registry_host_noop_invocations_operation_ck" CHECK ("operation" in ('CLAIM', 'RELEASE')),
	CONSTRAINT "storefront_registry_host_noop_invocations_revision_ck" CHECK ("revision_number" > 0)
);
--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_host_noop_invocations" ADD CONSTRAINT "storefront_registry_host_noop_invocations_host_fk" FOREIGN KEY ("host") REFERENCES "storefront_registry"."storefront_host_reservations"("host") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_host_reservations" DROP CONSTRAINT "storefront_registry_host_reservations_host_ck", ADD CONSTRAINT "storefront_registry_host_reservations_host_ck" CHECK (length("host") between 1 and 253 and "host" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*(?=[a-z0-9-]*[a-z])[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$');