CREATE TABLE "commerce_auth"."staff_impersonation" (
	"action_invocation_id" uuid NOT NULL,
	"customer_name" text NOT NULL,
	"customer_principal_id" uuid NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"expires_at" timestamp with time zone NOT NULL,
	"handoff_digest" text NOT NULL,
	"handoff_expires_at" timestamp with time zone NOT NULL,
	"impersonation_id" uuid PRIMARY KEY,
	"legal_entity_id" uuid NOT NULL,
	"opened_at" timestamp with time zone,
	"provider_subject_id" text NOT NULL,
	"reason" text NOT NULL,
	"session_id" text NOT NULL,
	"staff_name" text NOT NULL,
	"staff_principal_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"tenant_id" uuid NOT NULL,
	"test_orders" boolean NOT NULL,
	CONSTRAINT "commerce_auth_staff_impersonation_end_ck" CHECK (("ended_at" is null) = ("end_reason" is null) and ("end_reason" is null or "end_reason" in ('ENDED', 'EXPIRED')))
);
--> statement-breakpoint
ALTER TABLE "commerce_auth"."portal_auth_audit_event" ADD COLUMN "acting_staff_principal_id" uuid;--> statement-breakpoint
CREATE INDEX "commerce_auth_audit_event_session_ref_idx" ON "commerce_auth"."portal_auth_audit_event" ("session_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "commerce_auth_staff_impersonation_handoff_uk" ON "commerce_auth"."staff_impersonation" ("handoff_digest");--> statement-breakpoint
CREATE UNIQUE INDEX "commerce_auth_staff_impersonation_session_uk" ON "commerce_auth"."staff_impersonation" ("session_id");--> statement-breakpoint
CREATE INDEX "commerce_auth_staff_impersonation_company_started_idx" ON "commerce_auth"."staff_impersonation" ("tenant_id","legal_entity_id","started_at");