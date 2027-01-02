ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "customer_principal_id" uuid;--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "device_id" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "ip" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "legal_entity_id" uuid;--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "refusal_code" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "staff_session_ref" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "storefront_app_id" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "user_agent" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."staff_impersonation" ADD COLUMN "armed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "commerce_auth"."staff_impersonation" ADD COLUMN "device_id" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."staff_impersonation" ADD COLUMN "ip" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."staff_impersonation" ADD COLUMN "staff_session_ref" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."staff_impersonation" ADD COLUMN "storefront_app_id" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."staff_impersonation" ADD COLUMN "user_agent" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."staff_impersonation" DROP CONSTRAINT "commerce_auth_staff_impersonation_end_ck", ADD CONSTRAINT "commerce_auth_staff_impersonation_end_ck" CHECK (("ended_at" is null) = ("end_reason" is null) and ("end_reason" is null or "end_reason" in ('ENDED', 'EXPIRED', 'REVOKED', 'STAFF_SESSION_ENDED', 'STAFF_CREDENTIAL_CHANGED', 'STAFF_DISABLED', 'SWITCHED_OFF')));--> statement-breakpoint
-- A session started before this migration names no shop and no staff sign-in, so nothing could prove it: each one ends.
DELETE FROM "commerce_auth"."session" WHERE "id" IN (SELECT "session_id" FROM "commerce_auth"."staff_impersonation" WHERE "ended_at" IS NULL);--> statement-breakpoint
UPDATE "commerce_auth"."staff_impersonation" SET "ended_at" = now(), "end_reason" = 'REVOKED' WHERE "ended_at" IS NULL;
