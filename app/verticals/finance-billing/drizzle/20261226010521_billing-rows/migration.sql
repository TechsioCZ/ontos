-- Retire the original ledger in place. Old releases can read it but cannot accept writes after commit.
-- The source lock fences late writers. An unprivileged migration must fail, never see zero companies.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL row_security = off;
--> statement-breakpoint
LOCK TABLE finance_billing.finance_states IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TABLE "finance_billing"."accounting_exports" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"actor_label" text,
	"actor_principal_id" text,
	"batch_number" text NOT NULL,
	"confirmation_evidence" text,
	"confirmed_at" text,
	"confirmed_by_label" text,
	"content" text NOT NULL,
	"created_at" text NOT NULL,
	"file_name" text NOT NULL,
	"format" text NOT NULL,
	"id" text,
	"issuer_ico" text,
	"issuer_name" text,
	"schema_version" text NOT NULL,
	"sha256" text NOT NULL,
	"failed_at" text,
	"failed_by_label" text,
	"failure_reason" text,
	"handed_over_at" text,
	"handed_over_by_label" text,
	"status" text NOT NULL,
	"version" bigint NOT NULL,
	CONSTRAINT "accounting_exports_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "accounting_exports_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "accounting_exports_values_ck" CHECK (length("actor_label") between 1 and 500 and
      length("actor_principal_id") between 1 and 500 and
      length("batch_number") between 1 and 500 and
      length("confirmation_evidence") between 1 and 500 and
      "confirmed_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("confirmed_at"::timestamptz) and
      length("confirmed_by_label") between 1 and 500 and
      length("content") between 0 and 2000000 and
      "created_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("created_at"::timestamptz) and
      length("file_name") between 1 and 500 and
      "format" in ('CSV','JSON','POHODA_XML') and
      length("id") between 1 and 500 and
      "issuer_ico" ~ '^[0-9]{8}$' and
      length("issuer_name") between 1 and 500 and
      "schema_version" = 'ontos-finance-export/1' and
      length("sha256") between 1 and 500 and
      "failed_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("failed_at"::timestamptz) and
      length("failed_by_label") between 1 and 500 and
      length("failure_reason") between 1 and 500 and
      "handed_over_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("handed_over_at"::timestamptz) and
      length("handed_over_by_label") between 1 and 500 and
      "status" in ('PREPARED','HANDED_OVER','CONFIRMED_BY_ACCOUNTANT','FAILED') and
      "version" between 1 and 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."accounting_exports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."accounting_setup" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"issuer_city" text,
	"issuer_ico" text,
	"issuer_street" text,
	"issuer_vat_id" text,
	"issuer_zip" text,
	"accountant" text,
	"approval_date" date,
	"product" text,
	"product_version" text,
	"transfer_format" text,
	"updated_at" text,
	"updated_by_label" text,
	CONSTRAINT "accounting_setup_pkey" PRIMARY KEY("tenant_id","legal_entity_id"),
	CONSTRAINT "accounting_setup_values_ck" CHECK (length("issuer_city") between 1 and 500 and
      "issuer_ico" ~ '^[0-9]{8}$' and
      length("issuer_street") between 1 and 500 and
      "issuer_vat_id" ~ '^CZ[0-9]{8,10}$' and
      length("issuer_zip") between 1 and 500 and
      length("accountant") between 1 and 500 and
      length("product") between 1 and 500 and
      length("product_version") between 1 and 500 and
      length("transfer_format") between 1 and 500 and
      "updated_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("updated_at"::timestamptz) and
      length("updated_by_label") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."accounting_setup" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."budget_lines" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"actor_label" text,
	"actor_principal_id" text,
	"actual_manual_minor" bigint,
	"category" text NOT NULL,
	"cost_center" text,
	"explanation" text,
	"id" text,
	"kind" text NOT NULL,
	"period" text NOT NULL,
	"planned_minor" bigint NOT NULL,
	"property_ref" jsonb,
	"unit_ref" jsonb,
	"updated_at" text NOT NULL,
	CONSTRAINT "budget_lines_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "budget_lines_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "budget_lines_values_ck" CHECK (length("actor_label") between 1 and 500 and
      length("actor_principal_id") between 1 and 500 and
      "actual_manual_minor" between 0 and 1000000000000 and
      length("category") between 1 and 500 and
      length("cost_center") between 1 and 500 and
      length("explanation") between 1 and 500 and
      length("id") between 1 and 500 and
      "kind" in ('COST','REVENUE') and
      "period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and
      "planned_minor" between 0 and 1000000000000 and
      jsonb_typeof("property_ref") = 'object' and
      ("property_ref" is null or ("property_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("property_ref"->>'resourceId'),0) > 0)) and
      jsonb_typeof("unit_ref") = 'object' and
      ("unit_ref" is null or ("unit_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("unit_ref"->>'resourceId'),0) > 0)) and
      "updated_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("updated_at"::timestamptz))
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."budget_lines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."cash_flow_opening" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"actor_label" text,
	"actor_principal_id" text,
	"confirmed_at" text NOT NULL,
	"opening_balance_minor" bigint NOT NULL,
	"opening_date" date NOT NULL,
	CONSTRAINT "cash_flow_opening_pkey" PRIMARY KEY("tenant_id","legal_entity_id"),
	CONSTRAINT "cash_flow_opening_values_ck" CHECK (length("actor_label") between 1 and 500 and
      length("actor_principal_id") between 1 and 500 and
      "confirmed_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("confirmed_at"::timestamptz) and
      "opening_balance_minor" between -1000000000000 and 1000000000000)
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."cash_flow_opening" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."document_metadata" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"actor_label" text,
	"actor_principal_id" text,
	"file_name" text NOT NULL,
	"id" text,
	"invoice_resource_id" text,
	"mime_type" text NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"uploaded_at" text NOT NULL,
	CONSTRAINT "document_metadata_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "document_metadata_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "document_metadata_values_ck" CHECK (length("actor_label") between 1 and 500 and
      length("actor_principal_id") between 1 and 500 and
      length("file_name") between 1 and 500 and
      length("id") between 1 and 500 and
      length("invoice_resource_id") between 1 and 500 and
      length("mime_type") between 1 and 500 and
      length("sha256") between 1 and 500 and
      "size_bytes" between 1 and 9007199254740991 and
      "uploaded_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("uploaded_at"::timestamptz))
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."document_metadata" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."export_invoices" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"export_id" text,
	"position" integer,
	"invoice_resource_id" text NOT NULL,
	CONSTRAINT "export_invoices_pkey" PRIMARY KEY("tenant_id","legal_entity_id","export_id","position"),
	CONSTRAINT "export_invoices_values_ck" CHECK ("position" between 1 and 1000 and
      length("invoice_resource_id") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."export_invoices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."financial_plan_entries" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"id" text,
	"category" text NOT NULL,
	"currency" text NOT NULL,
	"kind" text NOT NULL,
	"period_end_exclusive" date NOT NULL,
	"period_start" date NOT NULL,
	"planned_minor" bigint NOT NULL,
	"property_ref" jsonb NOT NULL,
	"state" text NOT NULL,
	CONSTRAINT "financial_plan_entries_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "financial_plan_entries_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "financial_plan_entries_values_ck" CHECK (length("id") between 1 and 500 and
      length("category") between 1 and 500 and
      "currency" = 'CZK' and
      "kind" in ('COST','REVENUE') and
      "planned_minor" between 0 and 1000000000000 and
      jsonb_typeof("property_ref") = 'object' and
      ("property_ref" is null or ("property_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("property_ref"->>'resourceId'),0) > 0)) and
      "state" in ('PLANNED','CANCELLED','CONFIRMED'))
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."financial_plan_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."invoice_counters" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"series" text,
	"last_number" bigint NOT NULL,
	CONSTRAINT "invoice_counters_pkey" PRIMARY KEY("tenant_id","legal_entity_id","series"),
	CONSTRAINT "invoice_number_range" CHECK ("last_number" between 0 and 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."invoice_counters" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."invoice_lines" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"invoice_id" text,
	"position" integer,
	"description" text NOT NULL,
	"discount" jsonb,
	"price_list_item_id" text,
	"product_id" text,
	"quantity" integer NOT NULL,
	"unit_price_minor" bigint NOT NULL,
	"vat_rate" integer NOT NULL,
	"vat_classification" text,
	"vat_treatment" text,
	"tax_rule_revision_ref" jsonb,
	CONSTRAINT "invoice_lines_pkey" PRIMARY KEY("tenant_id","legal_entity_id","invoice_id","position"),
	CONSTRAINT "invoice_lines_values_ck" CHECK ("position" between 1 and 200 and
      length("description") between 1 and 500 and
      jsonb_typeof("discount") = 'object' and
      length("price_list_item_id") between 1 and 500 and
      length("product_id") between 1 and 500 and
      "quantity" between 1 and 1000000 and
      "unit_price_minor" between 0 and 1000000000000 and
      "vat_rate" between 0 and 100 and
      length("vat_classification") between 1 and 500 and
      "vat_treatment" in ('EXEMPT','REVERSE_CHARGE','NON_PAYER') and
      jsonb_typeof("tax_rule_revision_ref") = 'object' and
      ("tax_rule_revision_ref" is null or ("tax_rule_revision_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("tax_rule_revision_ref"->>'resourceId'),0) > 0)) and
      ("vat_treatment" is null or ("vat_rate" = 0 and "vat_classification" is null)) and
      ("tax_rule_revision_ref" is null or "vat_classification" is not null))
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."invoice_lines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."invoices" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"id" text,
	"contract_ref" jsonb,
	"counterparty_ref" jsonb NOT NULL,
	"currency" text NOT NULL,
	"direction" text NOT NULL,
	"document_number" text NOT NULL,
	"due_date" date NOT NULL,
	"issue_date" date NOT NULL,
	"note" text,
	"occupancy_ref" jsonb,
	"party_id" text,
	"property_ref" jsonb,
	"task_ref" jsonb,
	"total_minor" bigint NOT NULL,
	"unit_ref" jsonb,
	"approved_at" text,
	"approved_by_label" text,
	"cost_center" text,
	"payment_terms" jsonb,
	"prepared_at" text,
	"prepared_by_label" text,
	"prior_settlement" jsonb,
	"review_state" text,
	"budget_category" text,
	"corrects_invoice_ref" jsonb,
	"counterparty_company_id" text,
	"source_order" jsonb,
	"counterparty_name" text,
	"document_kind" text,
	"recurring_period" text,
	"recurring_template_id" text,
	"accounting_correlation" text NOT NULL,
	"accounting_sync_state" text NOT NULL,
	"business_state" text NOT NULL,
	"created_at" text NOT NULL,
	"external_accounting_reference" text,
	"number" text,
	"opportunity_id" text,
	"paid_minor" bigint NOT NULL,
	"payment_state" text NOT NULL,
	"subtotal_minor" bigint,
	"updated_at" text NOT NULL,
	"vat_minor" bigint,
	"vat_recap" jsonb,
	CONSTRAINT "invoices_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "invoices_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "invoices_number_uk" UNIQUE("tenant_id","legal_entity_id","number"),
	CONSTRAINT "invoices_values_ck" CHECK (length("id") between 1 and 500 and
      jsonb_typeof("contract_ref") = 'object' and
      ("contract_ref" is null or ("contract_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("contract_ref"->>'resourceId'),0) > 0)) and
      jsonb_typeof("counterparty_ref") = 'object' and
      ("counterparty_ref" is null or ("counterparty_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("counterparty_ref"->>'resourceId'),0) > 0)) and
      "currency" = 'CZK' and
      "direction" in ('INCOMING','OUTGOING') and
      length("document_number") between 1 and 500 and
      length("note") between 1 and 500 and
      jsonb_typeof("occupancy_ref") = 'object' and
      ("occupancy_ref" is null or ("occupancy_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("occupancy_ref"->>'resourceId'),0) > 0)) and
      length("party_id") between 1 and 500 and
      jsonb_typeof("property_ref") = 'object' and
      ("property_ref" is null or ("property_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("property_ref"->>'resourceId'),0) > 0)) and
      jsonb_typeof("task_ref") = 'object' and
      ("task_ref" is null or ("task_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("task_ref"->>'resourceId'),0) > 0)) and
      "total_minor" between 1 and 1000000000000 and
      jsonb_typeof("unit_ref") = 'object' and
      ("unit_ref" is null or ("unit_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("unit_ref"->>'resourceId'),0) > 0)) and
      "approved_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("approved_at"::timestamptz) and
      length("approved_by_label") between 1 and 500 and
      length("cost_center") between 1 and 500 and
      jsonb_typeof("payment_terms") = 'object' and
      "prepared_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("prepared_at"::timestamptz) and
      length("prepared_by_label") between 1 and 500 and
      jsonb_typeof("prior_settlement") = 'object' and
      "review_state" = 'PREPARED' and
      length("budget_category") between 1 and 500 and
      jsonb_typeof("corrects_invoice_ref") = 'object' and
      ("corrects_invoice_ref" is null or ("corrects_invoice_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("corrects_invoice_ref"->>'resourceId'),0) > 0)) and
      length("counterparty_company_id") between 1 and 500 and
      jsonb_typeof("source_order") = 'object' and
      length("counterparty_name") between 1 and 500 and
      "document_kind" in ('STANDARD','ADVANCE','PARTIAL','FINAL','RECURRING') and
      "recurring_period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and
      length("recurring_template_id") between 1 and 500 and
      length("accounting_correlation") between 1 and 500 and
      "accounting_sync_state" in ('NOT_SYNCED','PENDING','SYNCED','FAILED') and
      "business_state" in ('DRAFT','CONFIRMED','VOIDED') and
      "created_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("created_at"::timestamptz) and
      length("external_accounting_reference") between 1 and 500 and
      "number" ~ '^FV-[0-9]{4}-[0-9]{4,}$' and
      length("opportunity_id") between 1 and 500 and
      "paid_minor" between 0 and 1000000000000 and
      "payment_state" in ('UNPAID','PAID','PARTIALLY_PAID') and
      "subtotal_minor" between 0 and 1000000000000 and
      "updated_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("updated_at"::timestamptz) and
      "vat_minor" between 0 and 1000000000000 and
      jsonb_typeof("vat_recap") = 'array' and jsonb_array_length("vat_recap") <= 8)
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."invoices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."ledger_revisions" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"revision" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"collections" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "ledger_revisions_pkey" PRIMARY KEY("tenant_id","legal_entity_id"),
	CONSTRAINT "finance_revision_nonnegative" CHECK ("revision" >= 0)
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."ledger_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."manual_payments" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"actor_label" text,
	"actor_principal_id" text,
	"amount_minor" bigint NOT NULL,
	"id" text,
	"invoice_resource_id" text NOT NULL,
	"note" text,
	"paid_on" date NOT NULL,
	"recorded_at" text NOT NULL,
	"source" text,
	CONSTRAINT "manual_payments_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "manual_payments_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "manual_payments_values_ck" CHECK (length("actor_label") between 1 and 500 and
      length("actor_principal_id") between 1 and 500 and
      "amount_minor" between 1 and 1000000000000 and
      length("id") between 1 and 500 and
      length("invoice_resource_id") between 1 and 500 and
      length("note") between 1 and 500 and
      "recorded_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("recorded_at"::timestamptz) and
      "source" = 'IMPORT')
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."manual_payments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."opportunities_awaiting_vat" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"opportunity_id" text,
	"first_not_ready_at" text NOT NULL,
	CONSTRAINT "opportunities_awaiting_vat_pkey" PRIMARY KEY("tenant_id","legal_entity_id","opportunity_id"),
	CONSTRAINT "opportunities_awaiting_vat_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "opportunities_awaiting_vat_values_ck" CHECK (length("opportunity_id") between 1 and 500 and
      "first_not_ready_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("first_not_ready_at"::timestamptz))
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."opportunities_awaiting_vat" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."opportunities_left_won" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"opportunity_id" text,
	"left_at" text NOT NULL,
	"revision" bigint NOT NULL,
	CONSTRAINT "opportunities_left_won_pkey" PRIMARY KEY("tenant_id","legal_entity_id","opportunity_id"),
	CONSTRAINT "opportunities_left_won_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "opportunities_left_won_values_ck" CHECK (length("opportunity_id") between 1 and 500 and
      "left_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("left_at"::timestamptz) and
      "revision" between 0 and 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."opportunities_left_won" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."plan_items" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"actor_label" text,
	"actor_principal_id" text,
	"amount_minor" bigint NOT NULL,
	"contract_ref" jsonb,
	"created_at" text NOT NULL,
	"currency" text NOT NULL,
	"expected_date" date NOT NULL,
	"id" text,
	"kind" text NOT NULL,
	"note" text,
	"probability_percent" integer,
	"project_name" text,
	"property_ref" jsonb,
	"title" text NOT NULL,
	"unit_ref" jsonb,
	"updated_at" text NOT NULL,
	CONSTRAINT "plan_items_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "plan_items_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "plan_items_values_ck" CHECK (length("actor_label") between 1 and 500 and
      length("actor_principal_id") between 1 and 500 and
      "amount_minor" between 1 and 1000000000000 and
      jsonb_typeof("contract_ref") = 'object' and
      ("contract_ref" is null or ("contract_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("contract_ref"->>'resourceId'),0) > 0)) and
      "created_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("created_at"::timestamptz) and
      "currency" = 'CZK' and
      length("id") between 1 and 500 and
      "kind" in ('COST','REVENUE') and
      length("note") between 1 and 500 and
      "probability_percent" between 1 and 100 and
      length("project_name") between 1 and 500 and
      jsonb_typeof("property_ref") = 'object' and
      ("property_ref" is null or ("property_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("property_ref"->>'resourceId'),0) > 0)) and
      length("title") between 1 and 500 and
      jsonb_typeof("unit_ref") = 'object' and
      ("unit_ref" is null or ("unit_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("unit_ref"->>'resourceId'),0) > 0)) and
      "updated_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("updated_at"::timestamptz))
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."plan_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."price_list_items" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"actor_label" text,
	"actor_principal_id" text,
	"active" boolean NOT NULL,
	"code" text,
	"id" text,
	"name" text NOT NULL,
	"unit" text,
	"unit_price_minor" bigint NOT NULL,
	"updated_at" text NOT NULL,
	"vat_rate" integer NOT NULL,
	"vat_classification" text,
	"vat_treatment" text,
	CONSTRAINT "price_list_items_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "price_list_items_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "price_list_items_values_ck" CHECK (length("actor_label") between 1 and 500 and
      length("actor_principal_id") between 1 and 500 and
      length("code") between 1 and 500 and
      length("id") between 1 and 500 and
      length("name") between 1 and 500 and
      length("unit") between 1 and 500 and
      "unit_price_minor" between 0 and 1000000000000 and
      "updated_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("updated_at"::timestamptz) and
      "vat_rate" between 0 and 100 and
      length("vat_classification") between 1 and 500 and
      "vat_treatment" in ('EXEMPT','REVERSE_CHARGE','NON_PAYER') and
      ("vat_treatment" is null or ("vat_rate" = 0 and "vat_classification" is null)))
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."price_list_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."recurring_templates" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"active" boolean NOT NULL,
	"contract_ref" jsonb,
	"counterparty_name" text,
	"counterparty_ref" jsonb NOT NULL,
	"created_at" text NOT NULL,
	"due_days" integer NOT NULL,
	"id" text,
	"issue_day" integer NOT NULL,
	"name" text NOT NULL,
	"occupancy_ref" jsonb,
	"party_id" text,
	"property_ref" jsonb,
	"unit_ref" jsonb,
	CONSTRAINT "recurring_templates_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "recurring_templates_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "recurring_templates_values_ck" CHECK (jsonb_typeof("contract_ref") = 'object' and
      ("contract_ref" is null or ("contract_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("contract_ref"->>'resourceId'),0) > 0)) and
      length("counterparty_name") between 1 and 500 and
      jsonb_typeof("counterparty_ref") = 'object' and
      ("counterparty_ref" is null or ("counterparty_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("counterparty_ref"->>'resourceId'),0) > 0)) and
      "created_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("created_at"::timestamptz) and
      "due_days" between 1 and 90 and
      length("id") between 1 and 500 and
      "issue_day" between 1 and 28 and
      length("name") between 1 and 500 and
      jsonb_typeof("occupancy_ref") = 'object' and
      ("occupancy_ref" is null or ("occupancy_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("occupancy_ref"->>'resourceId'),0) > 0)) and
      length("party_id") between 1 and 500 and
      jsonb_typeof("property_ref") = 'object' and
      ("property_ref" is null or ("property_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("property_ref"->>'resourceId'),0) > 0)) and
      jsonb_typeof("unit_ref") = 'object' and
      ("unit_ref" is null or ("unit_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("unit_ref"->>'resourceId'),0) > 0)))
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."recurring_templates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."reminders" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"position" bigint NOT NULL,
	"actor_label" text,
	"actor_principal_id" text,
	"created_at" text NOT NULL,
	"delivery_mode" text NOT NULL,
	"id" text,
	"invoice_resource_id" text NOT NULL,
	"recipient" text NOT NULL,
	"status" text NOT NULL,
	"text" text NOT NULL,
	CONSTRAINT "reminders_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "reminders_order_uk" UNIQUE("tenant_id","legal_entity_id","position"),
	CONSTRAINT "reminders_values_ck" CHECK (length("actor_label") between 1 and 500 and
      length("actor_principal_id") between 1 and 500 and
      "created_at" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite("created_at"::timestamptz) and
      "delivery_mode" = 'EMAIL' and
      length("id") between 1 and 500 and
      length("invoice_resource_id") between 1 and 500 and
      length("recipient") between 1 and 500 and
      "status" = 'QUEUED' and
      length("text") between 1 and 4000)
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."reminders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "finance_billing"."template_lines" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"template_id" text,
	"position" integer,
	"description" text NOT NULL,
	"discount" jsonb,
	"price_list_item_id" text,
	"product_id" text,
	"quantity" integer NOT NULL,
	"unit_price_minor" bigint NOT NULL,
	"vat_rate" integer NOT NULL,
	"vat_classification" text,
	"vat_treatment" text,
	"tax_rule_revision_ref" jsonb,
	CONSTRAINT "template_lines_pkey" PRIMARY KEY("tenant_id","legal_entity_id","template_id","position"),
	CONSTRAINT "template_lines_values_ck" CHECK ("position" between 1 and 200 and
      length("description") between 1 and 500 and
      jsonb_typeof("discount") = 'object' and
      length("price_list_item_id") between 1 and 500 and
      length("product_id") between 1 and 500 and
      "quantity" between 1 and 1000000 and
      "unit_price_minor" between 0 and 1000000000000 and
      "vat_rate" between 0 and 100 and
      length("vat_classification") between 1 and 500 and
      "vat_treatment" in ('EXEMPT','REVERSE_CHARGE','NON_PAYER') and
      jsonb_typeof("tax_rule_revision_ref") = 'object' and
      ("tax_rule_revision_ref" is null or ("tax_rule_revision_ref"->>'tenantId' is not distinct from "tenant_id"::text and coalesce(length("tax_rule_revision_ref"->>'resourceId'),0) > 0)) and
      ("vat_treatment" is null or ("vat_rate" = 0 and "vat_classification" is null)) and
      ("tax_rule_revision_ref" is null or "vat_classification" is not null))
);
--> statement-breakpoint
ALTER TABLE "finance_billing"."template_lines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "document_metadata_invoice_idx" ON "finance_billing"."document_metadata" ("tenant_id","legal_entity_id","invoice_resource_id");--> statement-breakpoint
CREATE INDEX "export_invoices_invoice_idx" ON "finance_billing"."export_invoices" ("tenant_id","legal_entity_id","invoice_resource_id");--> statement-breakpoint
CREATE INDEX "invoices_opportunity_idx" ON "finance_billing"."invoices" ("tenant_id","legal_entity_id","opportunity_id");--> statement-breakpoint
CREATE INDEX "manual_payments_invoice_idx" ON "finance_billing"."manual_payments" ("tenant_id","legal_entity_id","invoice_resource_id");--> statement-breakpoint
CREATE INDEX "reminders_invoice_idx" ON "finance_billing"."reminders" ("tenant_id","legal_entity_id","invoice_resource_id");--> statement-breakpoint
ALTER TABLE "finance_billing"."accounting_exports" ADD CONSTRAINT "accounting_exports_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."accounting_setup" ADD CONSTRAINT "accounting_setup_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."budget_lines" ADD CONSTRAINT "budget_lines_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."cash_flow_opening" ADD CONSTRAINT "cash_flow_opening_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."document_metadata" ADD CONSTRAINT "document_metadata_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."document_metadata" ADD CONSTRAINT "document_metadata_invoice_fk" FOREIGN KEY ("tenant_id","legal_entity_id","invoice_resource_id") REFERENCES "finance_billing"."invoices"("tenant_id","legal_entity_id","id");--> statement-breakpoint
ALTER TABLE "finance_billing"."export_invoices" ADD CONSTRAINT "export_invoices_parent_fk" FOREIGN KEY ("tenant_id","legal_entity_id","export_id") REFERENCES "finance_billing"."accounting_exports"("tenant_id","legal_entity_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."export_invoices" ADD CONSTRAINT "export_invoices_invoice_fk" FOREIGN KEY ("tenant_id","legal_entity_id","invoice_resource_id") REFERENCES "finance_billing"."invoices"("tenant_id","legal_entity_id","id");--> statement-breakpoint
ALTER TABLE "finance_billing"."financial_plan_entries" ADD CONSTRAINT "financial_plan_entries_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."invoice_counters" ADD CONSTRAINT "invoice_counter_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."invoice_lines" ADD CONSTRAINT "invoice_lines_parent_fk" FOREIGN KEY ("tenant_id","legal_entity_id","invoice_id") REFERENCES "finance_billing"."invoices"("tenant_id","legal_entity_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."invoices" ADD CONSTRAINT "invoices_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."manual_payments" ADD CONSTRAINT "manual_payments_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."manual_payments" ADD CONSTRAINT "manual_payments_invoice_fk" FOREIGN KEY ("tenant_id","legal_entity_id","invoice_resource_id") REFERENCES "finance_billing"."invoices"("tenant_id","legal_entity_id","id");--> statement-breakpoint
ALTER TABLE "finance_billing"."opportunities_awaiting_vat" ADD CONSTRAINT "opportunities_awaiting_vat_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."opportunities_left_won" ADD CONSTRAINT "opportunities_left_won_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."plan_items" ADD CONSTRAINT "plan_items_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."price_list_items" ADD CONSTRAINT "price_list_items_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."recurring_templates" ADD CONSTRAINT "recurring_templates_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."reminders" ADD CONSTRAINT "reminders_ledger_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "finance_billing"."ledger_revisions"("tenant_id","legal_entity_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "finance_billing"."reminders" ADD CONSTRAINT "reminders_invoice_fk" FOREIGN KEY ("tenant_id","legal_entity_id","invoice_resource_id") REFERENCES "finance_billing"."invoices"("tenant_id","legal_entity_id","id");--> statement-breakpoint
ALTER TABLE "finance_billing"."template_lines" ADD CONSTRAINT "template_lines_parent_fk" FOREIGN KEY ("tenant_id","legal_entity_id","template_id") REFERENCES "finance_billing"."recurring_templates"("tenant_id","legal_entity_id","id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "accounting_exports_select" ON "finance_billing"."accounting_exports" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."accounting_exports"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_exports"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "accounting_exports_insert" ON "finance_billing"."accounting_exports" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."accounting_exports"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_exports"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "accounting_exports_update" ON "finance_billing"."accounting_exports" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."accounting_exports"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_exports"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."accounting_exports"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_exports"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "accounting_exports_delete" ON "finance_billing"."accounting_exports" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."accounting_exports"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_exports"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "accounting_setup_select" ON "finance_billing"."accounting_setup" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."accounting_setup"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_setup"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "accounting_setup_insert" ON "finance_billing"."accounting_setup" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."accounting_setup"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_setup"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "accounting_setup_update" ON "finance_billing"."accounting_setup" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."accounting_setup"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_setup"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."accounting_setup"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_setup"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "accounting_setup_delete" ON "finance_billing"."accounting_setup" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."accounting_setup"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."accounting_setup"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "budget_lines_select" ON "finance_billing"."budget_lines" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."budget_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."budget_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "budget_lines_insert" ON "finance_billing"."budget_lines" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."budget_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."budget_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "budget_lines_update" ON "finance_billing"."budget_lines" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."budget_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."budget_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."budget_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."budget_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "budget_lines_delete" ON "finance_billing"."budget_lines" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."budget_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."budget_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cash_flow_opening_select" ON "finance_billing"."cash_flow_opening" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."cash_flow_opening"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."cash_flow_opening"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cash_flow_opening_insert" ON "finance_billing"."cash_flow_opening" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."cash_flow_opening"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."cash_flow_opening"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cash_flow_opening_update" ON "finance_billing"."cash_flow_opening" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."cash_flow_opening"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."cash_flow_opening"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."cash_flow_opening"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."cash_flow_opening"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cash_flow_opening_delete" ON "finance_billing"."cash_flow_opening" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."cash_flow_opening"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."cash_flow_opening"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "document_metadata_select" ON "finance_billing"."document_metadata" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."document_metadata"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."document_metadata"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "document_metadata_insert" ON "finance_billing"."document_metadata" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."document_metadata"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."document_metadata"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "document_metadata_update" ON "finance_billing"."document_metadata" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."document_metadata"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."document_metadata"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."document_metadata"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."document_metadata"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "document_metadata_delete" ON "finance_billing"."document_metadata" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."document_metadata"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."document_metadata"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "export_invoices_select" ON "finance_billing"."export_invoices" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."export_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."export_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "export_invoices_insert" ON "finance_billing"."export_invoices" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."export_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."export_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "export_invoices_update" ON "finance_billing"."export_invoices" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."export_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."export_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."export_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."export_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "export_invoices_delete" ON "finance_billing"."export_invoices" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."export_invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."export_invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "financial_plan_entries_select" ON "finance_billing"."financial_plan_entries" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."financial_plan_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."financial_plan_entries"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "financial_plan_entries_insert" ON "finance_billing"."financial_plan_entries" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."financial_plan_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."financial_plan_entries"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "financial_plan_entries_update" ON "finance_billing"."financial_plan_entries" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."financial_plan_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."financial_plan_entries"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."financial_plan_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."financial_plan_entries"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "financial_plan_entries_delete" ON "finance_billing"."financial_plan_entries" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."financial_plan_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."financial_plan_entries"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_counters_select" ON "finance_billing"."invoice_counters" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."invoice_counters"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_counters"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_counters_insert" ON "finance_billing"."invoice_counters" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."invoice_counters"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_counters"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_counters_update" ON "finance_billing"."invoice_counters" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."invoice_counters"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_counters"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."invoice_counters"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_counters"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_counters_delete" ON "finance_billing"."invoice_counters" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."invoice_counters"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_counters"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_lines_select" ON "finance_billing"."invoice_lines" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."invoice_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_lines_insert" ON "finance_billing"."invoice_lines" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."invoice_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_lines_update" ON "finance_billing"."invoice_lines" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."invoice_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."invoice_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_lines_delete" ON "finance_billing"."invoice_lines" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."invoice_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoice_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoices_select" ON "finance_billing"."invoices" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoices_insert" ON "finance_billing"."invoices" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoices_update" ON "finance_billing"."invoices" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoices_delete" ON "finance_billing"."invoices" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."invoices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."invoices"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ledger_revisions_select" ON "finance_billing"."ledger_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."ledger_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."ledger_revisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ledger_revisions_insert" ON "finance_billing"."ledger_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."ledger_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."ledger_revisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ledger_revisions_update" ON "finance_billing"."ledger_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."ledger_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."ledger_revisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."ledger_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."ledger_revisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ledger_revisions_delete" ON "finance_billing"."ledger_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."ledger_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."ledger_revisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "manual_payments_select" ON "finance_billing"."manual_payments" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."manual_payments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."manual_payments"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "manual_payments_insert" ON "finance_billing"."manual_payments" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."manual_payments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."manual_payments"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "manual_payments_update" ON "finance_billing"."manual_payments" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."manual_payments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."manual_payments"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."manual_payments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."manual_payments"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "manual_payments_delete" ON "finance_billing"."manual_payments" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."manual_payments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."manual_payments"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunities_awaiting_vat_select" ON "finance_billing"."opportunities_awaiting_vat" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."opportunities_awaiting_vat"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_awaiting_vat"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunities_awaiting_vat_insert" ON "finance_billing"."opportunities_awaiting_vat" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."opportunities_awaiting_vat"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_awaiting_vat"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunities_awaiting_vat_update" ON "finance_billing"."opportunities_awaiting_vat" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."opportunities_awaiting_vat"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_awaiting_vat"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."opportunities_awaiting_vat"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_awaiting_vat"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunities_awaiting_vat_delete" ON "finance_billing"."opportunities_awaiting_vat" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."opportunities_awaiting_vat"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_awaiting_vat"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunities_left_won_select" ON "finance_billing"."opportunities_left_won" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."opportunities_left_won"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_left_won"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunities_left_won_insert" ON "finance_billing"."opportunities_left_won" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."opportunities_left_won"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_left_won"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunities_left_won_update" ON "finance_billing"."opportunities_left_won" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."opportunities_left_won"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_left_won"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."opportunities_left_won"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_left_won"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunities_left_won_delete" ON "finance_billing"."opportunities_left_won" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."opportunities_left_won"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."opportunities_left_won"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "plan_items_select" ON "finance_billing"."plan_items" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."plan_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."plan_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "plan_items_insert" ON "finance_billing"."plan_items" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."plan_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."plan_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "plan_items_update" ON "finance_billing"."plan_items" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."plan_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."plan_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."plan_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."plan_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "plan_items_delete" ON "finance_billing"."plan_items" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."plan_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."plan_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "price_list_items_select" ON "finance_billing"."price_list_items" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."price_list_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."price_list_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "price_list_items_insert" ON "finance_billing"."price_list_items" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."price_list_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."price_list_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "price_list_items_update" ON "finance_billing"."price_list_items" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."price_list_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."price_list_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."price_list_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."price_list_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "price_list_items_delete" ON "finance_billing"."price_list_items" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."price_list_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."price_list_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recurring_templates_select" ON "finance_billing"."recurring_templates" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."recurring_templates"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."recurring_templates"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recurring_templates_insert" ON "finance_billing"."recurring_templates" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."recurring_templates"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."recurring_templates"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recurring_templates_update" ON "finance_billing"."recurring_templates" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."recurring_templates"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."recurring_templates"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."recurring_templates"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."recurring_templates"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recurring_templates_delete" ON "finance_billing"."recurring_templates" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."recurring_templates"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."recurring_templates"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "reminders_select" ON "finance_billing"."reminders" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."reminders"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."reminders"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "reminders_insert" ON "finance_billing"."reminders" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."reminders"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."reminders"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "reminders_update" ON "finance_billing"."reminders" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."reminders"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."reminders"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."reminders"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."reminders"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "reminders_delete" ON "finance_billing"."reminders" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."reminders"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."reminders"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "template_lines_select" ON "finance_billing"."template_lines" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("finance_billing"."template_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."template_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "template_lines_insert" ON "finance_billing"."template_lines" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("finance_billing"."template_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."template_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "template_lines_update" ON "finance_billing"."template_lines" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("finance_billing"."template_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."template_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("finance_billing"."template_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."template_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "template_lines_delete" ON "finance_billing"."template_lines" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("finance_billing"."template_lines"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "finance_billing"."template_lines"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE finance_billing.accounting_exports FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.accounting_exports TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.accounting_setup FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.accounting_setup TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.budget_lines FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.budget_lines TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.cash_flow_opening FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.cash_flow_opening TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.document_metadata FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.document_metadata TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.export_invoices FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.export_invoices TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.financial_plan_entries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.financial_plan_entries TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.invoice_counters FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.invoice_counters TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.invoice_lines FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.invoice_lines TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.invoices FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.invoices TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.ledger_revisions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.ledger_revisions TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.manual_payments FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.manual_payments TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.opportunities_awaiting_vat FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.opportunities_awaiting_vat TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.opportunities_left_won FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.opportunities_left_won TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.plan_items FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.plan_items TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.price_list_items FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.price_list_items TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.recurring_templates FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.recurring_templates TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.reminders FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.reminders TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE finance_billing.template_lines FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON finance_billing.template_lines TO ontos_runtime;
--> statement-breakpoint
-- One statement snapshot, including the revision. Only requested sections run. Details use scoped keys.
-- Keep wire timestamps verbatim (the old records include offsets and sub-millisecond precision).
CREATE FUNCTION finance_billing.read_records(p_tenant uuid, p_entity uuid, p_sections text[] DEFAULT NULL,
  p_invoice text DEFAULT NULL, p_document text DEFAULT NULL)
RETURNS TABLE(revision integer, state jsonb)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT l.revision, jsonb_strip_nulls(jsonb_build_object(
    'invoices', CASE WHEN p_sections IS NULL OR 'invoices' = ANY(p_sections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'ref', jsonb_build_object('moduleId','finance.billing','resourceType','finance.billing.invoice','tenantId',p_tenant,'resourceId',r.id),
        'contractRef', r.contract_ref,
        'counterpartyRef', r.counterparty_ref,
        'currency', r.currency,
        'direction', r.direction,
        'documentNumber', r.document_number,
        'dueDate', r.due_date,
        'issueDate', r.issue_date,
        'note', r.note,
        'occupancyRef', r.occupancy_ref,
        'partyId', r.party_id,
        'propertyRef', r.property_ref,
        'taskRef', r.task_ref,
        'totalMinor', r.total_minor,
        'unitRef', r.unit_ref,
        'approvedAt', r.approved_at,
        'approvedByLabel', r.approved_by_label,
        'costCenter', r.cost_center,
        'paymentTerms', r.payment_terms,
        'preparedAt', r.prepared_at,
        'preparedByLabel', r.prepared_by_label,
        'priorSettlement', r.prior_settlement,
        'reviewState', r.review_state,
        'budgetCategory', r.budget_category,
        'correctsInvoiceRef', r.corrects_invoice_ref,
        'counterpartyCompanyId', r.counterparty_company_id,
        'sourceOrder', r.source_order,
        'counterpartyName', r.counterparty_name,
        'documentKind', r.document_kind,
        'recurringPeriod', r.recurring_period,
        'recurringTemplateId', r.recurring_template_id,
        'accountingCorrelation', r.accounting_correlation,
        'accountingSyncState', r.accounting_sync_state,
        'businessState', r.business_state,
        'createdAt', r.created_at,
        'externalAccountingReference', r.external_accounting_reference,
        'number', r.number,
        'opportunityId', r.opportunity_id,
        'paidMinor', r.paid_minor,
        'paymentState', r.payment_state,
        'subtotalMinor', r.subtotal_minor,
        'updatedAt', r.updated_at,
        'vatMinor', r.vat_minor,
        'vatRecap', r.vat_recap,
        'lines', (SELECT jsonb_agg(jsonb_build_object(
        'description', c.description,
        'discount', c.discount,
        'priceListItemId', c.price_list_item_id,
        'productId', c.product_id,
        'quantity', c.quantity,
        'unitPriceMinor', c.unit_price_minor,
        'vatRate', c.vat_rate,
        'vatClassification', c.vat_classification,
        'vatTreatment', c.vat_treatment,
        'taxRuleRevisionRef', c.tax_rule_revision_ref) ORDER BY c.position)
          FROM finance_billing.invoice_lines c WHERE c.tenant_id = p_tenant AND c.legal_entity_id = p_entity AND c.invoice_id = r.id)) ORDER BY r.position)
      FROM finance_billing.invoices r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity
        AND (p_invoice IS NULL OR r.id = p_invoice)
        AND (p_document IS NULL OR r.id = (SELECT d.invoice_resource_id FROM finance_billing.document_metadata d WHERE d.tenant_id = p_tenant AND d.legal_entity_id = p_entity AND d.id = p_document))), '[]'::jsonb) ELSE '[]'::jsonb END,
    'financialPlanEntries', CASE WHEN p_sections IS NULL OR 'financialPlanEntries' = ANY(p_sections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'ref', jsonb_build_object('moduleId','finance.billing','resourceType','finance.billing.financial-plan-entry','tenantId',p_tenant,'resourceId',r.id),
        'category', r.category,
        'currency', r.currency,
        'kind', r.kind,
        'periodEndExclusive', r.period_end_exclusive,
        'periodStart', r.period_start,
        'plannedMinor', r.planned_minor,
        'propertyRef', r.property_ref,
        'state', r.state) ORDER BY r.position)
      FROM finance_billing.financial_plan_entries r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) ELSE '[]'::jsonb END,
    'documents', CASE WHEN (p_sections IS NULL OR 'documents' = ANY(p_sections)) AND 'documents' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'actorLabel', r.actor_label,
        'actorPrincipalId', r.actor_principal_id,
        'fileName', r.file_name,
        'id', r.id,
        'invoiceResourceId', r.invoice_resource_id,
        'mimeType', r.mime_type,
        'sha256', r.sha256,
        'sizeBytes', r.size_bytes,
        'uploadedAt', r.uploaded_at) ORDER BY r.position)
      FROM finance_billing.document_metadata r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity
        AND (p_document IS NULL OR r.id = p_document) AND (p_invoice IS NULL OR r.invoice_resource_id = p_invoice)), '[]'::jsonb) END,
    'manualPayments', CASE WHEN (p_sections IS NULL OR 'manualPayments' = ANY(p_sections)) AND 'manualPayments' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'actorLabel', r.actor_label,
        'actorPrincipalId', r.actor_principal_id,
        'amountMinor', r.amount_minor,
        'id', r.id,
        'invoiceResourceId', r.invoice_resource_id,
        'note', r.note,
        'paidOn', r.paid_on,
        'recordedAt', r.recorded_at,
        'source', r.source) ORDER BY r.position)
      FROM finance_billing.manual_payments r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) END,
    'reminders', CASE WHEN (p_sections IS NULL OR 'reminders' = ANY(p_sections)) AND 'reminders' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'actorLabel', r.actor_label,
        'actorPrincipalId', r.actor_principal_id,
        'createdAt', r.created_at,
        'deliveryMode', r.delivery_mode,
        'id', r.id,
        'invoiceResourceId', r.invoice_resource_id,
        'recipient', r.recipient,
        'status', r.status,
        'text', r.text) ORDER BY r.position)
      FROM finance_billing.reminders r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) END,
    'recurringTemplates', CASE WHEN (p_sections IS NULL OR 'recurringTemplates' = ANY(p_sections)) AND 'recurringTemplates' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'active', r.active,
        'contractRef', r.contract_ref,
        'counterpartyName', r.counterparty_name,
        'counterpartyRef', r.counterparty_ref,
        'createdAt', r.created_at,
        'dueDays', r.due_days,
        'id', r.id,
        'issueDay', r.issue_day,
        'name', r.name,
        'occupancyRef', r.occupancy_ref,
        'partyId', r.party_id,
        'propertyRef', r.property_ref,
        'unitRef', r.unit_ref,
        'lines', (SELECT jsonb_agg(jsonb_build_object(
        'description', c.description,
        'discount', c.discount,
        'priceListItemId', c.price_list_item_id,
        'productId', c.product_id,
        'quantity', c.quantity,
        'unitPriceMinor', c.unit_price_minor,
        'vatRate', c.vat_rate,
        'vatClassification', c.vat_classification,
        'vatTreatment', c.vat_treatment,
        'taxRuleRevisionRef', c.tax_rule_revision_ref) ORDER BY c.position)
          FROM finance_billing.template_lines c WHERE c.tenant_id = p_tenant AND c.legal_entity_id = p_entity AND c.template_id = r.id)) ORDER BY r.position)
      FROM finance_billing.recurring_templates r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) END,
    'accountingExports', CASE WHEN (p_sections IS NULL OR 'accountingExports' = ANY(p_sections)) AND 'accountingExports' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'actorLabel', r.actor_label,
        'actorPrincipalId', r.actor_principal_id,
        'batchNumber', r.batch_number,
        'confirmationEvidence', r.confirmation_evidence,
        'confirmedAt', r.confirmed_at,
        'confirmedByLabel', r.confirmed_by_label,
        'content', r.content,
        'createdAt', r.created_at,
        'fileName', r.file_name,
        'format', r.format,
        'id', r.id,
        'issuerIco', r.issuer_ico,
        'issuerName', r.issuer_name,
        'schemaVersion', r.schema_version,
        'sha256', r.sha256,
        'failedAt', r.failed_at,
        'failedByLabel', r.failed_by_label,
        'failureReason', r.failure_reason,
        'handedOverAt', r.handed_over_at,
        'handedOverByLabel', r.handed_over_by_label,
        'status', r.status,
        'version', r.version,
        'invoiceResourceIds', (SELECT jsonb_agg(c.invoice_resource_id ORDER BY c.position)
          FROM finance_billing.export_invoices c WHERE c.tenant_id = p_tenant AND c.legal_entity_id = p_entity AND c.export_id = r.id)) ORDER BY r.position)
      FROM finance_billing.accounting_exports r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) END,
    'budgets', CASE WHEN (p_sections IS NULL OR 'budgets' = ANY(p_sections)) AND 'budgets' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'actorLabel', r.actor_label,
        'actorPrincipalId', r.actor_principal_id,
        'actualManualMinor', r.actual_manual_minor,
        'category', r.category,
        'costCenter', r.cost_center,
        'explanation', r.explanation,
        'id', r.id,
        'kind', r.kind,
        'period', r.period,
        'plannedMinor', r.planned_minor,
        'propertyRef', r.property_ref,
        'unitRef', r.unit_ref,
        'updatedAt', r.updated_at) ORDER BY r.position)
      FROM finance_billing.budget_lines r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) END,
    'planItems', CASE WHEN (p_sections IS NULL OR 'planItems' = ANY(p_sections)) AND 'planItems' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'actorLabel', r.actor_label,
        'actorPrincipalId', r.actor_principal_id,
        'amountMinor', r.amount_minor,
        'contractRef', r.contract_ref,
        'createdAt', r.created_at,
        'currency', r.currency,
        'expectedDate', r.expected_date,
        'id', r.id,
        'kind', r.kind,
        'note', r.note,
        'probabilityPercent', r.probability_percent,
        'projectName', r.project_name,
        'propertyRef', r.property_ref,
        'title', r.title,
        'unitRef', r.unit_ref,
        'updatedAt', r.updated_at) ORDER BY r.position)
      FROM finance_billing.plan_items r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) END,
    'priceList', CASE WHEN (p_sections IS NULL OR 'priceList' = ANY(p_sections)) AND 'priceList' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'actorLabel', r.actor_label,
        'actorPrincipalId', r.actor_principal_id,
        'active', r.active,
        'code', r.code,
        'id', r.id,
        'name', r.name,
        'unit', r.unit,
        'unitPriceMinor', r.unit_price_minor,
        'updatedAt', r.updated_at,
        'vatRate', r.vat_rate,
        'vatClassification', r.vat_classification,
        'vatTreatment', r.vat_treatment) ORDER BY r.position)
      FROM finance_billing.price_list_items r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) END,
    'opportunitiesAwaitingVat', CASE WHEN (p_sections IS NULL OR 'opportunitiesAwaitingVat' = ANY(p_sections)) AND 'opportunitiesAwaitingVat' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'opportunityId', r.opportunity_id,
        'firstNotReadyAt', r.first_not_ready_at) ORDER BY r.position)
      FROM finance_billing.opportunities_awaiting_vat r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) END,
    'opportunitiesLeftWon', CASE WHEN (p_sections IS NULL OR 'opportunitiesLeftWon' = ANY(p_sections)) AND 'opportunitiesLeftWon' = ANY(l.collections) THEN
      coalesce((SELECT jsonb_agg(jsonb_build_object(
        'opportunityId', r.opportunity_id,
        'leftAt', r.left_at,
        'revision', r.revision) ORDER BY r.position)
      FROM finance_billing.opportunities_left_won r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity), '[]'::jsonb) END,
    'accountingSetup', CASE WHEN p_sections IS NULL OR 'accountingSetup' = ANY(p_sections) THEN
      (SELECT jsonb_build_object(
        'issuerCity', r.issuer_city,
        'issuerIco', r.issuer_ico,
        'issuerStreet', r.issuer_street,
        'issuerVatId', r.issuer_vat_id,
        'issuerZip', r.issuer_zip,
        'accountant', r.accountant,
        'approvalDate', r.approval_date,
        'product', r.product,
        'productVersion', r.product_version,
        'transferFormat', r.transfer_format,
        'updatedAt', r.updated_at,
        'updatedByLabel', r.updated_by_label)
      FROM finance_billing.accounting_setup r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity) END,
    'cashFlowOpening', CASE WHEN p_sections IS NULL OR 'cashFlowOpening' = ANY(p_sections) THEN
      (SELECT jsonb_build_object(
        'actorLabel', r.actor_label,
        'actorPrincipalId', r.actor_principal_id,
        'confirmedAt', r.confirmed_at,
        'openingBalanceMinor', r.opening_balance_minor,
        'openingDate', r.opening_date)
      FROM finance_billing.cash_flow_opening r WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_entity) END))
  FROM finance_billing.ledger_revisions l WHERE l.tenant_id = p_tenant AND l.legal_entity_id = p_entity
$$;
--> statement-breakpoint
-- Only changed records, never a replacement ledger. Existing positions survive deletes and edits.
-- Child rows are compared in order, so paying an invoice does not rewrite its lines.
CREATE FUNCTION finance_billing.put_records(p_tenant uuid, p_entity uuid, p_put jsonb) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_put ? 'invoices' THEN
    INSERT INTO finance_billing.invoices (tenant_id, legal_entity_id, position, id, contract_ref, counterparty_ref, currency, direction, document_number,
      due_date, issue_date, note, occupancy_ref, party_id, property_ref, task_ref, total_minor, unit_ref,
      approved_at, approved_by_label, cost_center, payment_terms, prepared_at, prepared_by_label, prior_settlement,
      review_state, budget_category, corrects_invoice_ref, counterparty_company_id, source_order, counterparty_name,
      document_kind, recurring_period, recurring_template_id, accounting_correlation, accounting_sync_state,
      business_state, created_at, external_accounting_reference, number, opportunity_id, paid_minor, payment_state,
      subtotal_minor, updated_at, vat_minor, vat_recap)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.invoices WHERE tenant_id = p_tenant AND
      legal_entity_id = p_entity) + n, item#>>'{ref,resourceId}', item->'contractRef', item->'counterpartyRef',
      item->>'currency', item->>'direction', item->>'documentNumber', (item->>'dueDate')::date,
      (item->>'issueDate')::date, item->>'note', item->'occupancyRef', item->>'partyId', item->'propertyRef',
      item->'taskRef', (item->>'totalMinor')::bigint, item->'unitRef', item->>'approvedAt',
      item->>'approvedByLabel', item->>'costCenter', item->'paymentTerms', item->>'preparedAt',
      item->>'preparedByLabel', item->'priorSettlement', item->>'reviewState', item->>'budgetCategory',
      item->'correctsInvoiceRef', item->>'counterpartyCompanyId', item->'sourceOrder', item->>'counterpartyName',
      item->>'documentKind', item->>'recurringPeriod', item->>'recurringTemplateId', item->>'accountingCorrelation',
      item->>'accountingSyncState', item->>'businessState', item->>'createdAt',
      item->>'externalAccountingReference', item->>'number', item->>'opportunityId', (item->>'paidMinor')::bigint,
      item->>'paymentState', (item->>'subtotalMinor')::bigint, item->>'updatedAt', (item->>'vatMinor')::bigint,
      item->'vatRecap'
    FROM jsonb_array_elements(p_put->'invoices') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      contract_ref = excluded.contract_ref, counterparty_ref = excluded.counterparty_ref, currency = excluded.currency,
      direction = excluded.direction, document_number = excluded.document_number, due_date = excluded.due_date,
      issue_date = excluded.issue_date, note = excluded.note, occupancy_ref = excluded.occupancy_ref, party_id =
      excluded.party_id, property_ref = excluded.property_ref, task_ref = excluded.task_ref, total_minor =
      excluded.total_minor, unit_ref = excluded.unit_ref, approved_at = excluded.approved_at, approved_by_label =
      excluded.approved_by_label, cost_center = excluded.cost_center, payment_terms = excluded.payment_terms,
      prepared_at = excluded.prepared_at, prepared_by_label = excluded.prepared_by_label, prior_settlement =
      excluded.prior_settlement, review_state = excluded.review_state, budget_category = excluded.budget_category,
      corrects_invoice_ref = excluded.corrects_invoice_ref, counterparty_company_id =
      excluded.counterparty_company_id, source_order = excluded.source_order, counterparty_name =
      excluded.counterparty_name, document_kind = excluded.document_kind, recurring_period =
      excluded.recurring_period, recurring_template_id = excluded.recurring_template_id, accounting_correlation =
      excluded.accounting_correlation, accounting_sync_state = excluded.accounting_sync_state, business_state =
      excluded.business_state, created_at = excluded.created_at, external_accounting_reference =
      excluded.external_accounting_reference, number = excluded.number, opportunity_id = excluded.opportunity_id,
      paid_minor = excluded.paid_minor, payment_state = excluded.payment_state, subtotal_minor =
      excluded.subtotal_minor, updated_at = excluded.updated_at, vat_minor = excluded.vat_minor, vat_recap =
      excluded.vat_recap;
    DELETE FROM finance_billing.invoice_lines c USING jsonb_array_elements(p_put->'invoices') AS rows(item)
      WHERE c.tenant_id = p_tenant AND c.legal_entity_id = p_entity AND c.invoice_id = item#>>'{ref,resourceId}'
        AND c.position > coalesce(jsonb_array_length(item->'lines'),0);
    INSERT INTO finance_billing.invoice_lines AS c (tenant_id, legal_entity_id, invoice_id, position, description, discount, price_list_item_id, product_id, quantity, unit_price_minor, vat_rate, vat_classification,
      vat_treatment, tax_rule_revision_ref)
    SELECT p_tenant, p_entity, item#>>'{ref,resourceId}', n, entry->>'description', entry->'discount', entry->>'priceListItemId', entry->>'productId',
      (entry->>'quantity')::integer, (entry->>'unitPriceMinor')::bigint, (entry->>'vatRate')::integer,
      entry->>'vatClassification', entry->>'vatTreatment', entry->'taxRuleRevisionRef'
    FROM jsonb_array_elements(p_put->'invoices') AS rows(item)
    CROSS JOIN LATERAL jsonb_array_elements(item->'lines') WITH ORDINALITY AS entries(entry,n)
    WHERE NOT EXISTS (SELECT FROM finance_billing.invoice_lines prev
      WHERE prev.tenant_id = p_tenant AND prev.legal_entity_id = p_entity AND prev.invoice_id = item#>>'{ref,resourceId}' AND prev.position = n
        AND ROW(prev.description, prev.discount, prev.price_list_item_id, prev.product_id, prev.quantity, prev.unit_price_minor,
      prev.vat_rate, prev.vat_classification, prev.vat_treatment, prev.tax_rule_revision_ref) IS NOT DISTINCT FROM ROW(entry->>'description', entry->'discount', entry->>'priceListItemId', entry->>'productId',
      (entry->>'quantity')::integer, (entry->>'unitPriceMinor')::bigint, (entry->>'vatRate')::integer,
      entry->>'vatClassification', entry->>'vatTreatment', entry->'taxRuleRevisionRef'))
    ON CONFLICT (tenant_id, legal_entity_id, invoice_id, position) DO UPDATE SET
      description = excluded.description, discount = excluded.discount, price_list_item_id = excluded.price_list_item_id,
      product_id = excluded.product_id, quantity = excluded.quantity, unit_price_minor = excluded.unit_price_minor,
      vat_rate = excluded.vat_rate, vat_classification = excluded.vat_classification, vat_treatment =
      excluded.vat_treatment, tax_rule_revision_ref = excluded.tax_rule_revision_ref;
    IF (SELECT count(*) FROM finance_billing.invoices WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 1000 THEN
      RAISE EXCEPTION 'Finance invoices exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'financialPlanEntries' THEN
    INSERT INTO finance_billing.financial_plan_entries (tenant_id, legal_entity_id, position, id, category, currency, kind, period_end_exclusive, period_start,
      planned_minor, property_ref, state)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.financial_plan_entries WHERE tenant_id =
      p_tenant AND legal_entity_id = p_entity) + n, item#>>'{ref,resourceId}', item->>'category', item->>'currency',
      item->>'kind', (item->>'periodEndExclusive')::date, (item->>'periodStart')::date,
      (item->>'plannedMinor')::bigint, item->'propertyRef', item->>'state'
    FROM jsonb_array_elements(p_put->'financialPlanEntries') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      category = excluded.category, currency = excluded.currency, kind = excluded.kind, period_end_exclusive =
      excluded.period_end_exclusive, period_start = excluded.period_start, planned_minor = excluded.planned_minor,
      property_ref = excluded.property_ref, state = excluded.state;
    IF (SELECT count(*) FROM finance_billing.financial_plan_entries WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 1000 THEN
      RAISE EXCEPTION 'Finance financialPlanEntries exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'documents' THEN
    INSERT INTO finance_billing.document_metadata (tenant_id, legal_entity_id, position, actor_label, actor_principal_id, file_name, id, invoice_resource_id,
      mime_type, sha256, size_bytes, uploaded_at)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.document_metadata WHERE tenant_id =
      p_tenant AND legal_entity_id = p_entity) + n, item->>'actorLabel', item->>'actorPrincipalId',
      item->>'fileName', item->>'id', item->>'invoiceResourceId', item->>'mimeType', item->>'sha256',
      (item->>'sizeBytes')::bigint, item->>'uploadedAt'
    FROM jsonb_array_elements(p_put->'documents') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      actor_label = excluded.actor_label, actor_principal_id = excluded.actor_principal_id, file_name =
      excluded.file_name, invoice_resource_id = excluded.invoice_resource_id, mime_type = excluded.mime_type, sha256
      = excluded.sha256, size_bytes = excluded.size_bytes, uploaded_at = excluded.uploaded_at;
    IF (SELECT count(*) FROM finance_billing.document_metadata WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 500 THEN
      RAISE EXCEPTION 'Finance documents exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'manualPayments' THEN
    INSERT INTO finance_billing.manual_payments (tenant_id, legal_entity_id, position, actor_label, actor_principal_id, amount_minor, id, invoice_resource_id, note,
      paid_on, recorded_at, source)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.manual_payments WHERE tenant_id =
      p_tenant AND legal_entity_id = p_entity) + n, item->>'actorLabel', item->>'actorPrincipalId',
      (item->>'amountMinor')::bigint, item->>'id', item->>'invoiceResourceId', item->>'note',
      (item->>'paidOn')::date, item->>'recordedAt', item->>'source'
    FROM jsonb_array_elements(p_put->'manualPayments') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      actor_label = excluded.actor_label, actor_principal_id = excluded.actor_principal_id, amount_minor =
      excluded.amount_minor, invoice_resource_id = excluded.invoice_resource_id, note = excluded.note, paid_on =
      excluded.paid_on, recorded_at = excluded.recorded_at, source = excluded.source;
    IF (SELECT count(*) FROM finance_billing.manual_payments WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 5000 THEN
      RAISE EXCEPTION 'Finance manualPayments exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'reminders' THEN
    INSERT INTO finance_billing.reminders (tenant_id, legal_entity_id, position, actor_label, actor_principal_id, created_at, delivery_mode, id,
      invoice_resource_id, recipient, status, text)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.reminders WHERE tenant_id = p_tenant AND
      legal_entity_id = p_entity) + n, item->>'actorLabel', item->>'actorPrincipalId', item->>'createdAt',
      item->>'deliveryMode', item->>'id', item->>'invoiceResourceId', item->>'recipient', item->>'status',
      item->>'text'
    FROM jsonb_array_elements(p_put->'reminders') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      actor_label = excluded.actor_label, actor_principal_id = excluded.actor_principal_id, created_at =
      excluded.created_at, delivery_mode = excluded.delivery_mode, invoice_resource_id =
      excluded.invoice_resource_id, recipient = excluded.recipient, status = excluded.status, text = excluded.text;
    IF (SELECT count(*) FROM finance_billing.reminders WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 5000 THEN
      RAISE EXCEPTION 'Finance reminders exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'recurringTemplates' THEN
    INSERT INTO finance_billing.recurring_templates (tenant_id, legal_entity_id, position, active, contract_ref, counterparty_name, counterparty_ref, created_at,
      due_days, id, issue_day, name, occupancy_ref, party_id, property_ref, unit_ref)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.recurring_templates WHERE tenant_id =
      p_tenant AND legal_entity_id = p_entity) + n, (item->>'active')::boolean, item->'contractRef',
      item->>'counterpartyName', item->'counterpartyRef', item->>'createdAt', (item->>'dueDays')::integer,
      item->>'id', (item->>'issueDay')::integer, item->>'name', item->'occupancyRef', item->>'partyId',
      item->'propertyRef', item->'unitRef'
    FROM jsonb_array_elements(p_put->'recurringTemplates') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      active = excluded.active, contract_ref = excluded.contract_ref, counterparty_name = excluded.counterparty_name,
      counterparty_ref = excluded.counterparty_ref, created_at = excluded.created_at, due_days = excluded.due_days,
      issue_day = excluded.issue_day, name = excluded.name, occupancy_ref = excluded.occupancy_ref, party_id =
      excluded.party_id, property_ref = excluded.property_ref, unit_ref = excluded.unit_ref;
    DELETE FROM finance_billing.template_lines c USING jsonb_array_elements(p_put->'recurringTemplates') AS rows(item)
      WHERE c.tenant_id = p_tenant AND c.legal_entity_id = p_entity AND c.template_id = item->>'id'
        AND c.position > coalesce(jsonb_array_length(item->'lines'),0);
    INSERT INTO finance_billing.template_lines AS c (tenant_id, legal_entity_id, template_id, position, description, discount, price_list_item_id, product_id, quantity, unit_price_minor, vat_rate, vat_classification,
      vat_treatment, tax_rule_revision_ref)
    SELECT p_tenant, p_entity, item->>'id', n, entry->>'description', entry->'discount', entry->>'priceListItemId', entry->>'productId',
      (entry->>'quantity')::integer, (entry->>'unitPriceMinor')::bigint, (entry->>'vatRate')::integer,
      entry->>'vatClassification', entry->>'vatTreatment', entry->'taxRuleRevisionRef'
    FROM jsonb_array_elements(p_put->'recurringTemplates') AS rows(item)
    CROSS JOIN LATERAL jsonb_array_elements(item->'lines') WITH ORDINALITY AS entries(entry,n)
    WHERE NOT EXISTS (SELECT FROM finance_billing.template_lines prev
      WHERE prev.tenant_id = p_tenant AND prev.legal_entity_id = p_entity AND prev.template_id = item->>'id' AND prev.position = n
        AND ROW(prev.description, prev.discount, prev.price_list_item_id, prev.product_id, prev.quantity, prev.unit_price_minor,
      prev.vat_rate, prev.vat_classification, prev.vat_treatment, prev.tax_rule_revision_ref) IS NOT DISTINCT FROM ROW(entry->>'description', entry->'discount', entry->>'priceListItemId', entry->>'productId',
      (entry->>'quantity')::integer, (entry->>'unitPriceMinor')::bigint, (entry->>'vatRate')::integer,
      entry->>'vatClassification', entry->>'vatTreatment', entry->'taxRuleRevisionRef'))
    ON CONFLICT (tenant_id, legal_entity_id, template_id, position) DO UPDATE SET
      description = excluded.description, discount = excluded.discount, price_list_item_id = excluded.price_list_item_id,
      product_id = excluded.product_id, quantity = excluded.quantity, unit_price_minor = excluded.unit_price_minor,
      vat_rate = excluded.vat_rate, vat_classification = excluded.vat_classification, vat_treatment =
      excluded.vat_treatment, tax_rule_revision_ref = excluded.tax_rule_revision_ref;
    IF (SELECT count(*) FROM finance_billing.recurring_templates WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 500 THEN
      RAISE EXCEPTION 'Finance recurringTemplates exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'accountingExports' THEN
    INSERT INTO finance_billing.accounting_exports (tenant_id, legal_entity_id, position, actor_label, actor_principal_id, batch_number, confirmation_evidence,
      confirmed_at, confirmed_by_label, content, created_at, file_name, format, id, issuer_ico, issuer_name,
      schema_version, sha256, failed_at, failed_by_label, failure_reason, handed_over_at, handed_over_by_label,
      status, version)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.accounting_exports WHERE tenant_id =
      p_tenant AND legal_entity_id = p_entity) + n, item->>'actorLabel', item->>'actorPrincipalId',
      item->>'batchNumber', item->>'confirmationEvidence', item->>'confirmedAt', item->>'confirmedByLabel',
      item->>'content', item->>'createdAt', item->>'fileName', item->>'format', item->>'id', item->>'issuerIco',
      item->>'issuerName', item->>'schemaVersion', item->>'sha256', item->>'failedAt', item->>'failedByLabel',
      item->>'failureReason', item->>'handedOverAt', item->>'handedOverByLabel', item->>'status',
      (item->>'version')::bigint
    FROM jsonb_array_elements(p_put->'accountingExports') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      actor_label = excluded.actor_label, actor_principal_id = excluded.actor_principal_id, batch_number =
      excluded.batch_number, confirmation_evidence = excluded.confirmation_evidence, confirmed_at =
      excluded.confirmed_at, confirmed_by_label = excluded.confirmed_by_label, content = excluded.content,
      created_at = excluded.created_at, file_name = excluded.file_name, format = excluded.format, issuer_ico =
      excluded.issuer_ico, issuer_name = excluded.issuer_name, schema_version = excluded.schema_version, sha256 =
      excluded.sha256, failed_at = excluded.failed_at, failed_by_label = excluded.failed_by_label, failure_reason =
      excluded.failure_reason, handed_over_at = excluded.handed_over_at, handed_over_by_label =
      excluded.handed_over_by_label, status = excluded.status, version = excluded.version;
    DELETE FROM finance_billing.export_invoices c USING jsonb_array_elements(p_put->'accountingExports') AS rows(item)
      WHERE c.tenant_id = p_tenant AND c.legal_entity_id = p_entity AND c.export_id = item->>'id'
        AND c.position > coalesce(jsonb_array_length(item->'invoiceResourceIds'),0);
    INSERT INTO finance_billing.export_invoices AS c (tenant_id, legal_entity_id, export_id, position, invoice_resource_id)
    SELECT p_tenant, p_entity, item->>'id', n, entry#>>'{}'
    FROM jsonb_array_elements(p_put->'accountingExports') AS rows(item)
    CROSS JOIN LATERAL jsonb_array_elements(item->'invoiceResourceIds') WITH ORDINALITY AS entries(entry,n)
    WHERE NOT EXISTS (SELECT FROM finance_billing.export_invoices prev
      WHERE prev.tenant_id = p_tenant AND prev.legal_entity_id = p_entity AND prev.export_id = item->>'id' AND prev.position = n
        AND ROW(prev.invoice_resource_id) IS NOT DISTINCT FROM ROW(entry#>>'{}'))
    ON CONFLICT (tenant_id, legal_entity_id, export_id, position) DO UPDATE SET
      invoice_resource_id = excluded.invoice_resource_id;
    IF (SELECT count(*) FROM finance_billing.accounting_exports WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 200 THEN
      RAISE EXCEPTION 'Finance accountingExports exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'budgets' THEN
    INSERT INTO finance_billing.budget_lines (tenant_id, legal_entity_id, position, actor_label, actor_principal_id, actual_manual_minor, category, cost_center,
      explanation, id, kind, period, planned_minor, property_ref, unit_ref, updated_at)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.budget_lines WHERE tenant_id = p_tenant
      AND legal_entity_id = p_entity) + n, item->>'actorLabel', item->>'actorPrincipalId',
      (item->>'actualManualMinor')::bigint, item->>'category', item->>'costCenter', item->>'explanation',
      item->>'id', item->>'kind', item->>'period', (item->>'plannedMinor')::bigint, item->'propertyRef',
      item->'unitRef', item->>'updatedAt'
    FROM jsonb_array_elements(p_put->'budgets') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      actor_label = excluded.actor_label, actor_principal_id = excluded.actor_principal_id, actual_manual_minor =
      excluded.actual_manual_minor, category = excluded.category, cost_center = excluded.cost_center, explanation =
      excluded.explanation, kind = excluded.kind, period = excluded.period, planned_minor = excluded.planned_minor,
      property_ref = excluded.property_ref, unit_ref = excluded.unit_ref, updated_at = excluded.updated_at;
    IF (SELECT count(*) FROM finance_billing.budget_lines WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 2000 THEN
      RAISE EXCEPTION 'Finance budgets exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'planItems' THEN
    INSERT INTO finance_billing.plan_items (tenant_id, legal_entity_id, position, actor_label, actor_principal_id, amount_minor, contract_ref, created_at,
      currency, expected_date, id, kind, note, probability_percent, project_name, property_ref, title, unit_ref,
      updated_at)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.plan_items WHERE tenant_id = p_tenant AND
      legal_entity_id = p_entity) + n, item->>'actorLabel', item->>'actorPrincipalId',
      (item->>'amountMinor')::bigint, item->'contractRef', item->>'createdAt', item->>'currency',
      (item->>'expectedDate')::date, item->>'id', item->>'kind', item->>'note',
      (item->>'probabilityPercent')::integer, item->>'projectName', item->'propertyRef', item->>'title',
      item->'unitRef', item->>'updatedAt'
    FROM jsonb_array_elements(p_put->'planItems') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      actor_label = excluded.actor_label, actor_principal_id = excluded.actor_principal_id, amount_minor =
      excluded.amount_minor, contract_ref = excluded.contract_ref, created_at = excluded.created_at, currency =
      excluded.currency, expected_date = excluded.expected_date, kind = excluded.kind, note = excluded.note,
      probability_percent = excluded.probability_percent, project_name = excluded.project_name, property_ref =
      excluded.property_ref, title = excluded.title, unit_ref = excluded.unit_ref, updated_at = excluded.updated_at;
    IF (SELECT count(*) FROM finance_billing.plan_items WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 2000 THEN
      RAISE EXCEPTION 'Finance planItems exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'priceList' THEN
    INSERT INTO finance_billing.price_list_items (tenant_id, legal_entity_id, position, actor_label, actor_principal_id, active, code, id, name, unit,
      unit_price_minor, updated_at, vat_rate, vat_classification, vat_treatment)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.price_list_items WHERE tenant_id =
      p_tenant AND legal_entity_id = p_entity) + n, item->>'actorLabel', item->>'actorPrincipalId',
      (item->>'active')::boolean, item->>'code', item->>'id', item->>'name', item->>'unit',
      (item->>'unitPriceMinor')::bigint, item->>'updatedAt', (item->>'vatRate')::integer,
      item->>'vatClassification', item->>'vatTreatment'
    FROM jsonb_array_elements(p_put->'priceList') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, id) DO UPDATE SET
      actor_label = excluded.actor_label, actor_principal_id = excluded.actor_principal_id, active = excluded.active, code
      = excluded.code, name = excluded.name, unit = excluded.unit, unit_price_minor = excluded.unit_price_minor,
      updated_at = excluded.updated_at, vat_rate = excluded.vat_rate, vat_classification =
      excluded.vat_classification, vat_treatment = excluded.vat_treatment;
    IF (SELECT count(*) FROM finance_billing.price_list_items WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 500 THEN
      RAISE EXCEPTION 'Finance priceList exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'opportunitiesAwaitingVat' THEN
    INSERT INTO finance_billing.opportunities_awaiting_vat (tenant_id, legal_entity_id, position, opportunity_id, first_not_ready_at)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.opportunities_awaiting_vat WHERE
      tenant_id = p_tenant AND legal_entity_id = p_entity) + n, item->>'opportunityId', item->>'firstNotReadyAt'
    FROM jsonb_array_elements(p_put->'opportunitiesAwaitingVat') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, opportunity_id) DO UPDATE SET
      first_not_ready_at = excluded.first_not_ready_at;
    IF (SELECT count(*) FROM finance_billing.opportunities_awaiting_vat WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 1000 THEN
      RAISE EXCEPTION 'Finance opportunitiesAwaitingVat exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'opportunitiesLeftWon' THEN
    INSERT INTO finance_billing.opportunities_left_won (tenant_id, legal_entity_id, position, opportunity_id, left_at, revision)
    SELECT p_tenant, p_entity, (SELECT coalesce(max(position),0) FROM finance_billing.opportunities_left_won WHERE tenant_id =
      p_tenant AND legal_entity_id = p_entity) + n, item->>'opportunityId', item->>'leftAt',
      (item->>'revision')::bigint
    FROM jsonb_array_elements(p_put->'opportunitiesLeftWon') WITH ORDINALITY AS rows(item,n)
    ON CONFLICT (tenant_id, legal_entity_id, opportunity_id) DO UPDATE SET
      left_at = excluded.left_at, revision = excluded.revision, position = excluded.position;
    IF (SELECT count(*) FROM finance_billing.opportunities_left_won WHERE tenant_id = p_tenant AND legal_entity_id = p_entity) > 1000 THEN
      RAISE EXCEPTION 'Finance opportunitiesLeftWon exceeds the contract limit';
    END IF;
  END IF;
  IF p_put ? 'accountingSetup' THEN
    INSERT INTO finance_billing.accounting_setup (tenant_id, legal_entity_id, issuer_city, issuer_ico, issuer_street, issuer_vat_id, issuer_zip, accountant,
      approval_date, product, product_version, transfer_format, updated_at, updated_by_label)
    SELECT p_tenant, p_entity, item->>'issuerCity', item->>'issuerIco', item->>'issuerStreet', item->>'issuerVatId',
      item->>'issuerZip', item->>'accountant', (item->>'approvalDate')::date, item->>'product',
      item->>'productVersion', item->>'transferFormat', item->>'updatedAt', item->>'updatedByLabel'
    FROM (SELECT p_put->'accountingSetup' AS item) AS singleton
    ON CONFLICT (tenant_id, legal_entity_id) DO UPDATE SET
      issuer_city = excluded.issuer_city, issuer_ico = excluded.issuer_ico, issuer_street = excluded.issuer_street,
      issuer_vat_id = excluded.issuer_vat_id, issuer_zip = excluded.issuer_zip, accountant = excluded.accountant,
      approval_date = excluded.approval_date, product = excluded.product, product_version =
      excluded.product_version, transfer_format = excluded.transfer_format, updated_at = excluded.updated_at,
      updated_by_label = excluded.updated_by_label;
  END IF;
  IF p_put ? 'cashFlowOpening' THEN
    INSERT INTO finance_billing.cash_flow_opening (tenant_id, legal_entity_id, actor_label, actor_principal_id, confirmed_at, opening_balance_minor, opening_date)
    SELECT p_tenant, p_entity, item->>'actorLabel', item->>'actorPrincipalId', item->>'confirmedAt',
      (item->>'openingBalanceMinor')::bigint, (item->>'openingDate')::date
    FROM (SELECT p_put->'cashFlowOpening' AS item) AS singleton
    ON CONFLICT (tenant_id, legal_entity_id) DO UPDATE SET
      actor_label = excluded.actor_label, actor_principal_id = excluded.actor_principal_id, confirmed_at =
      excluded.confirmed_at, opening_balance_minor = excluded.opening_balance_minor, opening_date =
      excluded.opening_date;
  END IF;
END;
$$;
--> statement-breakpoint
-- Prepare outside write locks. The public expectedRevision is company-wide: exactly one writer can
-- publish a given revision. Check it last; a losing race rolls back just this function's changes,
-- including any number claimed, before returning a stale revision to Core. No global sequence.
CREATE FUNCTION finance_billing.commit_records(p_tenant uuid, p_entity uuid, p_expected integer, p_changes jsonb)
RETURNS TABLE(revision integer) LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  candidate text;
  allocated bigint;
  changed jsonb := p_changes->'put';
BEGIN
  IF NOT EXISTS (SELECT FROM finance_billing.ledger_revisions l
      WHERE l.tenant_id = p_tenant AND l.legal_entity_id = p_entity AND l.revision = p_expected) THEN
    IF p_expected <> 0 THEN RETURN; END IF;
    INSERT INTO finance_billing.ledger_revisions (tenant_id,legal_entity_id,revision)
      VALUES (p_tenant,p_entity,0) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;
  FOR candidate IN SELECT item->>'number' FROM jsonb_array_elements(changed->'invoices') AS entries(item)
    WHERE item ? 'number' AND NOT EXISTS (SELECT FROM finance_billing.invoices i
      WHERE i.tenant_id = p_tenant AND i.legal_entity_id = p_entity AND i.id = item#>>'{ref,resourceId}')
  LOOP
    INSERT INTO finance_billing.invoice_counters AS c (tenant_id,legal_entity_id,series,last_number)
      VALUES (p_tenant,p_entity,'FV-2026-',1)
      ON CONFLICT (tenant_id,legal_entity_id,series) DO UPDATE SET last_number = c.last_number + 1
      RETURNING last_number INTO allocated;
    IF candidate IS DISTINCT FROM 'FV-2026-' || lpad(allocated::text,greatest(4,length(allocated::text)),'0') THEN
      RAISE EXCEPTION USING ERRCODE = 'FB001', MESSAGE = 'Stale invoice number';
    END IF;
  END LOOP;
  IF p_changes->'remove' ? 'budgets' THEN
    DELETE FROM finance_billing.budget_lines WHERE tenant_id = p_tenant AND legal_entity_id = p_entity
      AND id IN (SELECT jsonb_array_elements_text(p_changes#>'{remove,budgets}'));
  END IF;
  IF p_changes->'remove' ? 'planItems' THEN
    DELETE FROM finance_billing.plan_items WHERE tenant_id = p_tenant AND legal_entity_id = p_entity
      AND id IN (SELECT jsonb_array_elements_text(p_changes#>'{remove,planItems}'));
  END IF;
  IF p_changes->'remove' ? 'opportunitiesLeftWon' THEN
    DELETE FROM finance_billing.opportunities_left_won WHERE tenant_id = p_tenant AND legal_entity_id = p_entity
      AND opportunity_id IN (SELECT jsonb_array_elements_text(p_changes#>'{remove,opportunitiesLeftWon}'));
  END IF;
  IF p_changes->'remove' ? 'opportunitiesAwaitingVat' THEN
    DELETE FROM finance_billing.opportunities_awaiting_vat WHERE tenant_id = p_tenant AND legal_entity_id = p_entity
      AND opportunity_id IN (SELECT jsonb_array_elements_text(p_changes#>'{remove,opportunitiesAwaitingVat}'));
  END IF;
  PERFORM finance_billing.put_records(p_tenant,p_entity,changed);
  UPDATE finance_billing.ledger_revisions l
    SET revision = p_expected + 1, updated_at = clock_timestamp(),
      collections = ARRAY(SELECT unnest(l.collections) UNION SELECT jsonb_object_keys(changed))
    WHERE l.tenant_id = p_tenant AND l.legal_entity_id = p_entity AND l.revision = p_expected;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'FB001', MESSAGE = 'Stale revision'; END IF;
  RETURN QUERY SELECT p_expected + 1;
EXCEPTION
  WHEN SQLSTATE 'FB001' THEN RETURN;
  WHEN unique_violation THEN
    IF EXISTS (SELECT FROM finance_billing.ledger_revisions l WHERE l.tenant_id = p_tenant
      AND l.legal_entity_id = p_entity AND l.revision <> p_expected) THEN RETURN; END IF;
    RAISE;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION finance_billing.read_records(uuid,uuid,text[],text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION finance_billing.read_records(uuid,uuid,text[],text,text) TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON FUNCTION finance_billing.put_records(uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION finance_billing.put_records(uuid,uuid,jsonb) TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON FUNCTION finance_billing.commit_records(uuid,uuid,integer,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION finance_billing.commit_records(uuid,uuid,integer,jsonb) TO ontos_runtime;
--> statement-breakpoint
-- Compare the exact JSONB projection, not a lossy schema decode or a count. This also rejects unknown
-- fields, nulls, missing required collections, string/number coercions, duplicate identities and bad refs.
DO $$
DECLARE
  old finance_billing.finance_states%ROWTYPE;
  restored record;
BEGIN
  FOR old IN SELECT * FROM finance_billing.finance_states LOOP
    -- Nested snapshots intentionally remain JSONB. Unlike ordinary columns they would round-trip
    -- unchanged even if malformed. Require the exact wire shapes and scalar domains before copying.
    IF EXISTS (
      WITH fields AS (
        SELECT k, v FROM jsonb_path_query(old.state, 'strict $.** ? (@.type() == "object")') AS objects(obj)
          CROSS JOIN LATERAL jsonb_each(obj) AS fields(k,v)
      )
      SELECT FROM fields
      WHERE CASE
        WHEN k IN ('contractRef','counterpartyRef','correctsInvoiceRef','occupancyRef','propertyRef','taskRef','unitRef','taxRuleRevisionRef') THEN
          v IS DISTINCT FROM jsonb_build_object('tenantId',old.tenant_id,'resourceId',v->>'resourceId',
            'moduleId',CASE k WHEN 'contractRef' THEN 'legal.agreements' WHEN 'counterpartyRef' THEN 'party.registry'
              WHEN 'correctsInvoiceRef' THEN 'finance.billing' WHEN 'occupancyRef' THEN 'property.leasing'
              WHEN 'taskRef' THEN 'work.tasks' WHEN 'taxRuleRevisionRef' THEN 'commerce.tax' ELSE 'property.portfolio' END,
            'resourceType',CASE k WHEN 'contractRef' THEN 'legal.agreements.contract' WHEN 'counterpartyRef' THEN 'party.registry.counterparty'
              WHEN 'correctsInvoiceRef' THEN 'finance.billing.invoice' WHEN 'occupancyRef' THEN 'property.leasing.occupancy'
              WHEN 'taskRef' THEN 'work.tasks.task' WHEN 'taxRuleRevisionRef' THEN 'commerce.tax.tax-rule-revision'
              WHEN 'propertyRef' THEN 'property.portfolio.property' ELSE 'property.portfolio.unit' END)
          OR (k IN ('contractRef','occupancyRef','propertyRef','unitRef') AND
              (v->>'resourceId') !~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
        WHEN k = 'resourceId' THEN jsonb_typeof(v) <> 'string' OR length(v#>>'{}') NOT BETWEEN 1 AND 300
        WHEN k = 'vatClassification' THEN v#>>'{}' NOT IN ('cz.vat.standard','cz.vat.reduced')
        WHEN k = 'sourceOrder' THEN v IS DISTINCT FROM jsonb_build_object('id',v->>'id','number',v->>'number')
          OR NOT (v ?& ARRAY['id','number']) OR length(v->>'number') NOT BETWEEN 1 AND 500
        WHEN k = 'discount' THEN NOT (v ?& ARRAY['kind','reason','value']) OR v - ARRAY['kind','reason','value'] <> '{}'::jsonb
          OR v->>'kind' NOT IN ('PERCENT','AMOUNT')
        WHEN k = 'paymentTerms' THEN NOT (v ? 'updatedAt') OR v - ARRAY['lateInterestApprovedMinor','lateInterestText',
          'skontoApprovedMinor','skontoText','updatedAt','updatedByLabel','updatedByPrincipalId'] <> '{}'::jsonb
        WHEN k = 'priorSettlement' THEN NOT (v ?& ARRAY['confirmedAt','entries']) OR v - ARRAY['confirmedAt',
          'confirmedByLabel','confirmedByPrincipalId','entries','note'] <> '{}'::jsonb
        WHEN k = 'entries' THEN jsonb_array_length(v) NOT BETWEEN 1 AND 20 OR EXISTS (
          SELECT FROM jsonb_array_elements(v) entry WHERE NOT (entry ?& ARRAY['amountMinor','invoiceResourceId','number'])
            OR entry - ARRAY['amountMinor','invoiceResourceId','number'] <> '{}'::jsonb
            OR jsonb_typeof(entry->'number') <> 'string' OR length(entry->>'number') NOT BETWEEN 1 AND 500)
        WHEN k = 'vatRecap' THEN EXISTS (SELECT FROM jsonb_array_elements(v) entry
          WHERE NOT (entry ?& ARRAY['baseMinor','rate','vatMinor']) OR entry - ARRAY['baseMinor','rate','vatMinor'] <> '{}'::jsonb)
        WHEN k IN ('value','amountMinor','rate','baseMinor','vatMinor','lateInterestApprovedMinor','skontoApprovedMinor') THEN
          jsonb_typeof(v) <> 'number' OR (v#>>'{}')::numeric <> trunc((v#>>'{}')::numeric)
          OR (v#>>'{}')::numeric NOT BETWEEN CASE WHEN k IN ('value','amountMinor') THEN 1 ELSE 0 END
            AND CASE WHEN k = 'rate' THEN 100 ELSE 1000000000000 END
        WHEN k IN ('confirmedAt','updatedAt') THEN jsonb_typeof(v) <> 'string' OR (v#>>'{}')::timestamptz IS NULL
          OR (v#>>'{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
        WHEN k IN ('reason','id','invoiceResourceId','note','lateInterestText','skontoText','updatedByLabel',
          'updatedByPrincipalId','confirmedByLabel','confirmedByPrincipalId') THEN
          jsonb_typeof(v) <> 'string' OR length(v#>>'{}') NOT BETWEEN 1 AND 500 OR (v#>>'{}') !~ '[^[:space:]]'
        ELSE jsonb_typeof(v) = 'string' AND k <> 'content' AND (v#>>'{}') !~ '[^[:space:]]'
      END
    ) THEN
      RAISE EXCEPTION 'Invalid Finance value for tenant %, company %',old.tenant_id,old.legal_entity_id;
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(old.state->'recurringTemplates') t
        WHERE coalesce(jsonb_array_length(t->'lines'),0) = 0)
      OR EXISTS (SELECT FROM jsonb_array_elements(old.state->'accountingExports') e
        WHERE coalesce(jsonb_array_length(e->'invoiceResourceIds'),0) = 0) THEN
      RAISE EXCEPTION 'Finance template or export missing its children';
    END IF;
    INSERT INTO finance_billing.ledger_revisions(tenant_id,legal_entity_id,revision,updated_at,collections)
      VALUES (old.tenant_id,old.legal_entity_id,old.revision,old.updated_at,ARRAY(SELECT jsonb_object_keys(old.state)));
    PERFORM finance_billing.put_records(old.tenant_id,old.legal_entity_id,old.state);
    INSERT INTO finance_billing.invoice_counters(tenant_id,legal_entity_id,series,last_number)
      SELECT old.tenant_id,old.legal_entity_id,'FV-2026-',coalesce(max(substr(i.number,9)::bigint),0)
        FROM finance_billing.invoices i WHERE i.tenant_id = old.tenant_id AND i.legal_entity_id = old.legal_entity_id
          AND i.number LIKE 'FV-2026-%';
    SELECT * INTO STRICT restored FROM finance_billing.read_records(old.tenant_id,old.legal_entity_id);
    IF restored.revision IS DISTINCT FROM old.revision OR restored.state IS DISTINCT FROM old.state THEN
      RAISE EXCEPTION 'Finance migration did not round-trip for tenant %, company %',old.tenant_id,old.legal_entity_id;
    END IF;
  END LOOP;
END;
$$;
--> statement-breakpoint
DROP FUNCTION finance_billing.read_finance_state_for_worker(uuid,uuid);
--> statement-breakpoint
DROP FUNCTION finance_billing.save_finance_state_for_worker(uuid,uuid,integer,jsonb);
--> statement-breakpoint
DROP TRIGGER finance_states_vat_classification ON finance_billing.finance_states;
--> statement-breakpoint
DROP POLICY finance_billing_scope_insert ON finance_billing.finance_states;
--> statement-breakpoint
DROP POLICY finance_billing_scope_update ON finance_billing.finance_states;
--> statement-breakpoint
DROP POLICY finance_billing_scope_delete ON finance_billing.finance_states;
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON finance_billing.finance_states FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
-- Revoke any other grant, including column grants, without assuming the installed set of login roles.
DO $$
DECLARE
  grantee_name name;
BEGIN
  FOR grantee_name IN
    SELECT DISTINCT r.rolname FROM pg_class c
    CROSS JOIN LATERAL (
      SELECT grantee, privilege_type FROM aclexplode(c.relacl)
      UNION ALL
      SELECT a.grantee, a.privilege_type FROM pg_attribute att, aclexplode(att.attacl) a
      WHERE att.attrelid = c.oid
    ) acl
    JOIN pg_roles r ON r.oid = acl.grantee
    WHERE c.oid = 'finance_billing.finance_states'::regclass AND r.oid <> c.relowner
      AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE')
  LOOP
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON finance_billing.finance_states FROM %I',grantee_name);
  END LOOP;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = 'finance_billing.finance_states'::regclass AND polcmd <> 'r') THEN
    RAISE EXCEPTION 'Unexpected policy on retired Finance ledger';
  END IF;
END;
$$;
--> statement-breakpoint
DROP FUNCTION finance_billing.vat_classify_finance_state();
--> statement-breakpoint
DROP FUNCTION finance_billing.vat_classified_state(jsonb);
--> statement-breakpoint
DROP FUNCTION finance_billing.vat_classified_lines(jsonb);
--> statement-breakpoint
DROP FUNCTION finance_billing.vat_classified_entry(jsonb);
--> statement-breakpoint
SET LOCAL row_security TO DEFAULT;
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
