CREATE TABLE "commerce_order"."order_cancellations" (
	"tenant_id" uuid NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"order_id" text NOT NULL,
	"line_id" text NOT NULL,
	"invocation_id" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"cancelled_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text NOT NULL,
	"quantity" numeric NOT NULL,
	"unit" text NOT NULL,
	"dispatch_revision" text NOT NULL,
	"shipped" numeric NOT NULL,
	"previously_cancelled" numeric NOT NULL,
	CONSTRAINT "order_cancellations_invocation_uk" UNIQUE("tenant_id","legal_entity_id","invocation_id"),
	CONSTRAINT "order_cancellations_balance_uk" UNIQUE("tenant_id","legal_entity_id","order_id","line_id","previously_cancelled"),
	CONSTRAINT "order_cancellations_quantity_ck" CHECK ("quantity" > 0 and "shipped" >= 0 and "previously_cancelled" >= 0)
);
--> statement-breakpoint
ALTER TABLE "commerce_order"."order_cancellations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "commerce_order"."commitment_attempts" ADD COLUMN "submission_id" text;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ADD COLUMN "submission_id" text;--> statement-breakpoint
ALTER TABLE "commerce_order"."acceptance_bundles" ALTER COLUMN "approval_request_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_order"."acceptance_bundles" ALTER COLUMN "buyer_principal_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_order"."commitment_attempts" ALTER COLUMN "buyer_principal_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ALTER COLUMN "approval_request_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ADD CONSTRAINT "order_orders_submission_uk" UNIQUE("tenant_id","legal_entity_id","submission_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_attempt_submission_uk" ON "commerce_order"."commitment_attempts" ("tenant_id","legal_entity_id","submission_id") WHERE "status" <> 'CANCELLED';--> statement-breakpoint
ALTER TABLE "commerce_order"."acceptance_bundles" ADD CONSTRAINT "order_bundle_path_ck" CHECK (case when "snapshot"->>'bundleVersion' = 'order-acceptance-bundle.v2' then "approval_request_id" is null and "snapshot"#>>'{purchase,submissionId}' is not null and "snapshot"#>>'{purchase,buyer,principalId}' is not distinct from "buyer_principal_id"::text else "approval_request_id" is not null and "buyer_principal_id" is not null end);--> statement-breakpoint
ALTER TABLE "commerce_order"."commitment_attempts" ADD CONSTRAINT "order_attempt_path_ck" CHECK (case when "submission_id" is null then "buyer_principal_id" is not null else "submission_id" = "commitment_correlation_id" end);--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ADD CONSTRAINT "order_commit_path_ck" CHECK (case when "submission_id" is null then "approval_request_id" is not null else "approval_request_id" is null and "submission_id" is not distinct from "snapshot"#>>'{binding,submissionId}' end);--> statement-breakpoint
CREATE POLICY "order_cancellations_select" ON "commerce_order"."order_cancellations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_order"."order_cancellations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_cancellations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_cancellations_insert" ON "commerce_order"."order_cancellations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_order"."order_cancellations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_cancellations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_cancellations_update" ON "commerce_order"."order_cancellations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_order"."order_cancellations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_cancellations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_order"."order_cancellations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_cancellations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_cancellations_delete" ON "commerce_order"."order_cancellations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_order"."order_cancellations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_cancellations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);