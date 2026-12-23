CREATE TABLE "commerce_order"."order_invoices" (
	"legal_entity_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"amount" numeric NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"currency_code" text NOT NULL,
	"invoice_number" text NOT NULL,
	"issued_at" date NOT NULL,
	"order_number" text NOT NULL,
	"source_issuer_id" text NOT NULL,
	"source_record_id" text NOT NULL,
	"source_record_namespace" text NOT NULL,
	"source_route_scope" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "order_invoices_identity_uk" UNIQUE("tenant_id","legal_entity_id","order_number","invoice_number"),
	CONSTRAINT "order_invoices_currency_ck" CHECK ("currency_code" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "commerce_order"."order_invoices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_order"."order_number_sequences" (
	"legal_entity_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"last_value" bigint NOT NULL,
	CONSTRAINT "order_number_sequences_scope_uk" UNIQUE("tenant_id","legal_entity_id"),
	CONSTRAINT "order_number_sequences_value_ck" CHECK ("last_value" > 0)
);
--> statement-breakpoint
ALTER TABLE "commerce_order"."order_number_sequences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ADD COLUMN "committed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ADD COLUMN "order_number" text;--> statement-breakpoint
-- Orders committed before this migration are numbered in commit order. The backfill is the one write to
-- the immutable rows, so the guard and FORCE row security are lifted only around it.
ALTER TABLE "commerce_order"."committed_orders" DISABLE TRIGGER order_orders_immutable;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "commerce_order"."committed_orders" AS o
SET "committed_at" = numbered."committed_at", "order_number" = lpad(numbered."position"::text, 10, '0')
FROM (
	SELECT "tenant_id", "legal_entity_id", "order_id", ("snapshot"->>'committedAt')::timestamptz AS "committed_at",
		row_number() OVER (
			PARTITION BY "tenant_id", "legal_entity_id"
			ORDER BY ("snapshot"->>'committedAt')::timestamptz, "order_id"
		) AS "position"
	FROM "commerce_order"."committed_orders"
) AS numbered
WHERE o."tenant_id" = numbered."tenant_id" AND o."legal_entity_id" = numbered."legal_entity_id"
	AND o."order_id" = numbered."order_id";--> statement-breakpoint
INSERT INTO "commerce_order"."order_number_sequences" ("tenant_id", "legal_entity_id", "last_value")
SELECT "tenant_id", "legal_entity_id", count(*) FROM "commerce_order"."committed_orders"
GROUP BY "tenant_id", "legal_entity_id";--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ENABLE TRIGGER order_orders_immutable;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ALTER COLUMN "committed_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ALTER COLUMN "order_number" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ADD CONSTRAINT "order_orders_number_uk" UNIQUE("tenant_id","legal_entity_id","order_number");--> statement-breakpoint
CREATE INDEX "order_orders_commit_time_idx" ON "commerce_order"."committed_orders" ("tenant_id","legal_entity_id","committed_at","order_number");--> statement-breakpoint
ALTER TABLE "commerce_order"."order_invoices" ADD CONSTRAINT "order_invoices_order_fk" FOREIGN KEY ("tenant_id","legal_entity_id","order_number") REFERENCES "commerce_order"."committed_orders"("tenant_id","legal_entity_id","order_number") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_order"."committed_orders" ADD CONSTRAINT "order_orders_number_ck" CHECK ("order_number" ~ '^[0-9]{10}$');--> statement-breakpoint
CREATE POLICY "order_invoices_select" ON "commerce_order"."order_invoices" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_order"."order_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_invoices_insert" ON "commerce_order"."order_invoices" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_order"."order_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_invoices_update" ON "commerce_order"."order_invoices" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_order"."order_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_order"."order_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_invoices_delete" ON "commerce_order"."order_invoices" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_order"."order_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_number_sequences_select" ON "commerce_order"."order_number_sequences" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_order"."order_number_sequences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_number_sequences"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_number_sequences_insert" ON "commerce_order"."order_number_sequences" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_order"."order_number_sequences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_number_sequences"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_number_sequences_update" ON "commerce_order"."order_number_sequences" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_order"."order_number_sequences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_number_sequences"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_order"."order_number_sequences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_number_sequences"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_number_sequences_delete" ON "commerce_order"."order_number_sequences" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_order"."order_number_sequences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_number_sequences"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE commerce_order.order_number_sequences FORCE ROW LEVEL SECURITY;
ALTER TABLE commerce_order.order_invoices FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT ON commerce_order.order_number_sequences, commerce_order.order_invoices TO ontos_runtime;
GRANT UPDATE (last_value) ON commerce_order.order_number_sequences TO ontos_runtime;
GRANT UPDATE (amount, currency_code, issued_at, source_issuer_id, source_record_id, source_record_namespace, source_route_scope, updated_at) ON commerce_order.order_invoices TO ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER order_number_sequences_no_delete BEFORE DELETE OR TRUNCATE ON commerce_order.order_number_sequences FOR EACH STATEMENT EXECUTE FUNCTION commerce_order.reject_immutable_commitment_change();
CREATE TRIGGER order_invoices_no_delete BEFORE DELETE OR TRUNCATE ON commerce_order.order_invoices FOR EACH STATEMENT EXECUTE FUNCTION commerce_order.reject_immutable_commitment_change();
