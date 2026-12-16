ALTER TABLE "content"."content_change" ADD COLUMN "storefront_application_id" uuid;--> statement-breakpoint
ALTER TABLE "content"."selection_event" ADD COLUMN "storefront_application_id" uuid;--> statement-breakpoint
ALTER TABLE "content"."use_selection" ADD COLUMN "storefront_application_id" uuid;--> statement-breakpoint
ALTER TABLE "content"."content_change" ADD CONSTRAINT "content_change_storefront_registration_ck" CHECK (("storefront_app_id" is null) = ("storefront_application_id" is null));--> statement-breakpoint
ALTER TABLE "content"."selection_event" ADD CONSTRAINT "selection_event_storefront_registration_ck" CHECK (("storefront_app_id" is null) = ("storefront_application_id" is null));--> statement-breakpoint
ALTER TABLE "content"."use_selection" ADD CONSTRAINT "use_selection_storefront_registration_ck" CHECK (("storefront_app_id" is null) = ("storefront_application_id" is null));--> statement-breakpoint
-- Handwritten from here: Drizzle cannot express column grants. A determination is rewritten in place, for the
-- registration it is made for now.
GRANT UPDATE ("storefront_application_id") ON TABLE "content"."use_selection" TO "ontos_runtime";
