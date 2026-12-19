ALTER TABLE "content"."content_change" ADD COLUMN "storefront_application_id" uuid;--> statement-breakpoint
ALTER TABLE "content"."selection_event" ADD COLUMN "storefront_application_id" uuid;--> statement-breakpoint
ALTER TABLE "content"."use_selection" ADD COLUMN "storefront_application_id" uuid;--> statement-breakpoint
-- Existing Storefront-scoped history predates the registration binding. Bind every existing row that names a
-- Storefront to the Storefront Registry application of its storefront_app_id before the checks require the binding,
-- so the migration also succeeds on rows written before it. The append-only history guards are lifted for this one
-- backfill only and restored in the same transaction; forced row-level security is lifted for the tables read or
-- rewritten and restored below.
ALTER TABLE "content"."content_change" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "content"."selection_event" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "content"."use_selection" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_applications" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "content"."content_change" DISABLE TRIGGER "content_change_append_only";--> statement-breakpoint
ALTER TABLE "content"."selection_event" DISABLE TRIGGER "selection_event_append_only";--> statement-breakpoint
UPDATE "content"."content_change" AS target
SET "storefront_application_id" = registered."storefront_application_id"
FROM "storefront_registry"."storefront_applications" AS registered
WHERE target."storefront_app_id" IS NOT NULL
  AND target."storefront_application_id" IS NULL
  AND registered."tenant_id" = target."tenant_id"
  AND registered."storefront_app_id" = target."storefront_app_id";--> statement-breakpoint
UPDATE "content"."selection_event" AS target
SET "storefront_application_id" = registered."storefront_application_id"
FROM "storefront_registry"."storefront_applications" AS registered
WHERE target."storefront_app_id" IS NOT NULL
  AND target."storefront_application_id" IS NULL
  AND registered."tenant_id" = target."tenant_id"
  AND registered."storefront_app_id" = target."storefront_app_id";--> statement-breakpoint
UPDATE "content"."use_selection" AS target
SET "storefront_application_id" = registered."storefront_application_id"
FROM "storefront_registry"."storefront_applications" AS registered
WHERE target."storefront_app_id" IS NOT NULL
  AND target."storefront_application_id" IS NULL
  AND registered."tenant_id" = target."tenant_id"
  AND registered."storefront_app_id" = target."storefront_app_id";--> statement-breakpoint
-- Existing Storefront-scoped rows whose Storefront has no Registry application were made before determinations were
-- bound to a registration and belong to none. They are kept, bound to the nil UUID: Registry issues its ids with
-- gen_random_uuid() and never the nil UUID, so these rows name no registration that exists or can be registered.
-- Storefront reads and the change feed match a Storefront row only by the registration Registry has just confirmed
-- (ofRegistration in src/database/scope-columns.ts), so a later registration of the same storefront_app_id is told
-- nothing of them, and a new determination rewrites the row for its own registration, as for an earlier registration.
UPDATE "content"."content_change"
SET "storefront_application_id" = '00000000-0000-0000-0000-000000000000'
WHERE "storefront_app_id" IS NOT NULL
  AND "storefront_application_id" IS NULL;--> statement-breakpoint
UPDATE "content"."selection_event"
SET "storefront_application_id" = '00000000-0000-0000-0000-000000000000'
WHERE "storefront_app_id" IS NOT NULL
  AND "storefront_application_id" IS NULL;--> statement-breakpoint
UPDATE "content"."use_selection"
SET "storefront_application_id" = '00000000-0000-0000-0000-000000000000'
WHERE "storefront_app_id" IS NOT NULL
  AND "storefront_application_id" IS NULL;--> statement-breakpoint
ALTER TABLE "content"."content_change" ENABLE TRIGGER "content_change_append_only";--> statement-breakpoint
ALTER TABLE "content"."selection_event" ENABLE TRIGGER "selection_event_append_only";--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_applications" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "content"."content_change" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "content"."selection_event" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "content"."use_selection" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "content"."content_change" ADD CONSTRAINT "content_change_storefront_registration_ck" CHECK (("storefront_app_id" is null) = ("storefront_application_id" is null));--> statement-breakpoint
ALTER TABLE "content"."selection_event" ADD CONSTRAINT "selection_event_storefront_registration_ck" CHECK (("storefront_app_id" is null) = ("storefront_application_id" is null));--> statement-breakpoint
ALTER TABLE "content"."use_selection" ADD CONSTRAINT "use_selection_storefront_registration_ck" CHECK (("storefront_app_id" is null) = ("storefront_application_id" is null));--> statement-breakpoint
-- Handwritten from here: Drizzle cannot express column grants. A determination is rewritten in place, for the
-- registration it is made for now.
GRANT UPDATE ("storefront_application_id") ON TABLE "content"."use_selection" TO "ontos_runtime";
