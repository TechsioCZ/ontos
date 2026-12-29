CREATE TABLE "demo_merchandise"."withdrawals" (
	"legal_entity_id" uuid,
	"tenant_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"customer_email" text NOT NULL,
	"customer_name" text NOT NULL,
	"deadline_at" text,
	"deadline_reason" text,
	"deadline_state" text NOT NULL,
	"declaration_text" text NOT NULL,
	"delivery_date" text,
	"id" text,
	"order_id" text NOT NULL,
	"order_number" text NOT NULL,
	"request_id" text NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "withdrawals_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "demo_merchandise_withdrawal_deadline_state" CHECK ("deadline_state" in ('TIMELY', 'UNKNOWN_DELIVERY_DATE', 'EXPIRED', 'LEGAL_EXCEPTION'))
);
--> statement-breakpoint
ALTER TABLE "demo_merchandise"."withdrawals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "demo_merchandise_withdrawals_order" ON "demo_merchandise"."withdrawals" ("tenant_id","legal_entity_id","order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "demo_merchandise_withdrawals_request" ON "demo_merchandise"."withdrawals" ("tenant_id","legal_entity_id","request_id");--> statement-breakpoint
CREATE INDEX "demo_merchandise_withdrawals_submitted" ON "demo_merchandise"."withdrawals" ("tenant_id","legal_entity_id","submitted_at");--> statement-breakpoint
CREATE POLICY "demo_merchandise_withdrawal_scope_select" ON "demo_merchandise"."withdrawals" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("demo_merchandise"."withdrawals"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."withdrawals"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_withdrawal_scope_insert" ON "demo_merchandise"."withdrawals" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("demo_merchandise"."withdrawals"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."withdrawals"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_withdrawal_scope_update" ON "demo_merchandise"."withdrawals" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("demo_merchandise"."withdrawals"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."withdrawals"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("demo_merchandise"."withdrawals"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."withdrawals"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_withdrawal_scope_delete" ON "demo_merchandise"."withdrawals" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("demo_merchandise"."withdrawals"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."withdrawals"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "demo_merchandise"."withdrawals" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "demo_merchandise"."withdrawals" TO ontos_runtime;