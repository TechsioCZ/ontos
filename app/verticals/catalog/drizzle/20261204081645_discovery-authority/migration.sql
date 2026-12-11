CREATE TABLE "catalog"."discovery_field_grant_revisions" (
	"tenant_id" uuid,
	"grant_id" uuid,
	"revision" integer,
	"state" text NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"effective_to" timestamp with time zone,
	"reason" text NOT NULL,
	"evidence_refs" text[] NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_discovery_field_grant_revisions_pk" PRIMARY KEY("tenant_id","grant_id","revision"),
	CONSTRAINT "catalog_discovery_field_grant_revisions_invocation_uk" UNIQUE("tenant_id","grant_id","action_invocation_id"),
	CONSTRAINT "catalog_discovery_field_grant_revisions_number_ck" CHECK ("revision" > 0),
	CONSTRAINT "catalog_discovery_field_grant_revisions_state_ck" CHECK ("state" in ('GRANTED', 'REVOKED')),
	CONSTRAINT "catalog_discovery_field_grant_revisions_window_ck" CHECK ("effective_to" is null or "effective_to" > "effective_from"),
	CONSTRAINT "catalog_discovery_field_grant_revisions_reason_ck" CHECK ("reason" = btrim("reason") and length("reason") between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_field_grant_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."discovery_field_grants" (
	"grant_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"field" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"attribute_definition_id" uuid,
	"member_variant_id" uuid,
	"use" text NOT NULL,
	"language" text,
	"current_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_discovery_field_grants_scope_id_uk" UNIQUE("tenant_id","grant_id"),
	CONSTRAINT "catalog_discovery_field_grants_head_uk" UNIQUE NULLS NOT DISTINCT("tenant_id","scope","field","resource_type","resource_id","attribute_definition_id","member_variant_id","use","language"),
	CONSTRAINT "catalog_discovery_field_grants_scope_ck" CHECK ("scope" in ('B2C_GUEST_DISCOVERY')),
	CONSTRAINT "catalog_discovery_field_grants_field_ck" CHECK ("field" ~ '^[A-Z][A-Z_]{0,63}$'),
	CONSTRAINT "catalog_discovery_field_grants_resource_type_ck" CHECK ("resource_type" ~ '^commerce[.]catalog[.][a-z][a-z-]{0,79}$'),
	CONSTRAINT "catalog_discovery_field_grants_use_ck" CHECK ("use" in ('DISPLAY', 'FACET', 'LOOKUP', 'MATCH')),
	CONSTRAINT "catalog_discovery_field_grants_language_ck" CHECK ("language" is null or ("language" = btrim("language") and length("language") between 2 and 64)),
	CONSTRAINT "catalog_discovery_field_grants_revision_ck" CHECK ("current_revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_field_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."discovery_localized_label_revisions" (
	"tenant_id" uuid,
	"label_id" uuid,
	"revision" integer,
	"label" text NOT NULL,
	"state" text NOT NULL,
	"reason" text NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_discovery_localized_label_revisions_pk" PRIMARY KEY("tenant_id","label_id","revision"),
	CONSTRAINT "catalog_discovery_localized_label_revisions_invocation_uk" UNIQUE("tenant_id","label_id","action_invocation_id"),
	CONSTRAINT "catalog_discovery_localized_label_revisions_number_ck" CHECK ("revision" > 0),
	CONSTRAINT "catalog_discovery_localized_label_revisions_label_ck" CHECK ("label" = btrim("label") and length("label") between 1 and 4000),
	CONSTRAINT "catalog_discovery_localized_label_revisions_state_ck" CHECK ("state" in ('APPROVED', 'RETIRED')),
	CONSTRAINT "catalog_discovery_localized_label_revisions_reason_ck" CHECK ("reason" = btrim("reason") and length("reason") between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_localized_label_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."discovery_localized_labels" (
	"label_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"locale" text NOT NULL,
	"current_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_discovery_localized_labels_scope_id_uk" UNIQUE("tenant_id","label_id"),
	CONSTRAINT "catalog_discovery_localized_labels_head_uk" UNIQUE("tenant_id","resource_type","resource_id","locale"),
	CONSTRAINT "catalog_discovery_localized_labels_resource_type_ck" CHECK ("resource_type" ~ '^commerce[.]catalog[.][a-z][a-z-]{0,79}$'),
	CONSTRAINT "catalog_discovery_localized_labels_locale_ck" CHECK ("locale" = btrim("locale") and length("locale") between 2 and 64),
	CONSTRAINT "catalog_discovery_localized_labels_revision_ck" CHECK ("current_revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_localized_labels" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."discovery_unit_binding_revisions" (
	"tenant_id" uuid,
	"binding_id" uuid,
	"revision" integer,
	"unit_id" uuid NOT NULL,
	"unit_revision" integer NOT NULL,
	"state" text NOT NULL,
	"reason" text NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_discovery_unit_binding_revisions_pk" PRIMARY KEY("tenant_id","binding_id","revision"),
	CONSTRAINT "catalog_discovery_unit_binding_revisions_invocation_uk" UNIQUE("tenant_id","binding_id","action_invocation_id"),
	CONSTRAINT "catalog_discovery_unit_binding_revisions_number_ck" CHECK ("revision" > 0),
	CONSTRAINT "catalog_discovery_unit_binding_revisions_state_ck" CHECK ("state" in ('BOUND', 'RETIRED')),
	CONSTRAINT "catalog_discovery_unit_binding_revisions_reason_ck" CHECK ("reason" = btrim("reason") and length("reason") between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_unit_binding_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."discovery_unit_bindings" (
	"binding_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"attribute_definition_id" uuid NOT NULL,
	"unit_symbol" text NOT NULL,
	"current_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_discovery_unit_bindings_scope_id_uk" UNIQUE("tenant_id","binding_id"),
	CONSTRAINT "catalog_discovery_unit_bindings_head_uk" UNIQUE("tenant_id","attribute_definition_id","unit_symbol"),
	CONSTRAINT "catalog_discovery_unit_bindings_symbol_ck" CHECK ("unit_symbol" = btrim("unit_symbol") and length("unit_symbol") between 1 and 80),
	CONSTRAINT "catalog_discovery_unit_bindings_revision_ck" CHECK ("current_revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_unit_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."search_source_epochs" (
	"tenant_id" uuid PRIMARY KEY,
	"incarnation" uuid NOT NULL,
	"epoch" bigint NOT NULL,
	CONSTRAINT "catalog_search_source_epochs_epoch_ck" CHECK ("epoch" >= 0 and ("epoch" = 0) = ("tenant_id" = '00000000-0000-0000-0000-000000000000'::uuid))
);
--> statement-breakpoint
ALTER TABLE "catalog"."search_source_epochs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."search_source_impacts" (
	"tenant_id" uuid,
	"impact_seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "catalog"."search_source_impacts_impact_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"epoch" bigint,
	"family" text NOT NULL,
	"impact_kind" text NOT NULL,
	"product_id" uuid,
	"statement_id" bigint NOT NULL,
	CONSTRAINT "catalog_search_source_impacts_pk" PRIMARY KEY("tenant_id","impact_seq"),
	CONSTRAINT "catalog_search_source_impacts_epoch_ck" CHECK ("epoch" is null or "epoch" > 0),
	CONSTRAINT "catalog_search_source_impacts_family_ck" CHECK ("family" ~ '^[A-Z][A-Z_]{0,63}$'),
	CONSTRAINT "catalog_search_source_impacts_kind_ck" CHECK (("impact_kind" = 'PRODUCT' and "product_id" is not null) or ("impact_kind" = 'SHARED_FAMILY' and "product_id" is null))
);
--> statement-breakpoint
ALTER TABLE "catalog"."search_source_impacts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "catalog_search_source_impacts_statement_idx" ON "catalog"."search_source_impacts" ("tenant_id","statement_id");--> statement-breakpoint
CREATE INDEX "catalog_search_source_impacts_pending_idx" ON "catalog"."search_source_impacts" ("tenant_id") WHERE "epoch" is null;--> statement-breakpoint
ALTER TABLE "catalog"."discovery_field_grant_revisions" ADD CONSTRAINT "catalog_discovery_field_grant_revisions_grant_fk" FOREIGN KEY ("tenant_id","grant_id") REFERENCES "catalog"."discovery_field_grants"("tenant_id","grant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."discovery_field_grants" ADD CONSTRAINT "catalog_discovery_field_grants_definition_fk" FOREIGN KEY ("tenant_id","attribute_definition_id") REFERENCES "catalog"."attribute_definitions"("tenant_id","attribute_definition_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."discovery_field_grants" ADD CONSTRAINT "catalog_discovery_field_grants_member_fk" FOREIGN KEY ("tenant_id","member_variant_id") REFERENCES "catalog"."product_variants"("tenant_id","variant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."discovery_localized_label_revisions" ADD CONSTRAINT "catalog_discovery_localized_label_revisions_label_fk" FOREIGN KEY ("tenant_id","label_id") REFERENCES "catalog"."discovery_localized_labels"("tenant_id","label_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."discovery_unit_binding_revisions" ADD CONSTRAINT "catalog_discovery_unit_binding_revisions_binding_fk" FOREIGN KEY ("tenant_id","binding_id") REFERENCES "catalog"."discovery_unit_bindings"("tenant_id","binding_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."discovery_unit_binding_revisions" ADD CONSTRAINT "catalog_discovery_unit_binding_revisions_unit_revision_fk" FOREIGN KEY ("tenant_id","unit_id","unit_revision") REFERENCES "catalog"."configuration_unit_revisions"("tenant_id","unit_id","revision") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."discovery_unit_bindings" ADD CONSTRAINT "catalog_discovery_unit_bindings_definition_fk" FOREIGN KEY ("tenant_id","attribute_definition_id") REFERENCES "catalog"."attribute_definitions"("tenant_id","attribute_definition_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "catalog_discovery_field_grant_revisions_tenant_select" ON "catalog"."discovery_field_grant_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."discovery_field_grant_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_field_grant_revisions_tenant_insert" ON "catalog"."discovery_field_grant_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."discovery_field_grant_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_field_grant_revisions_tenant_update" ON "catalog"."discovery_field_grant_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."discovery_field_grant_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."discovery_field_grant_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_field_grant_revisions_tenant_delete" ON "catalog"."discovery_field_grant_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."discovery_field_grant_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_field_grants_tenant_select" ON "catalog"."discovery_field_grants" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."discovery_field_grants"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_field_grants_tenant_insert" ON "catalog"."discovery_field_grants" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."discovery_field_grants"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_field_grants_tenant_update" ON "catalog"."discovery_field_grants" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."discovery_field_grants"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."discovery_field_grants"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_field_grants_tenant_delete" ON "catalog"."discovery_field_grants" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."discovery_field_grants"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_localized_label_revisions_tenant_select" ON "catalog"."discovery_localized_label_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."discovery_localized_label_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_localized_label_revisions_tenant_insert" ON "catalog"."discovery_localized_label_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."discovery_localized_label_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_localized_label_revisions_tenant_update" ON "catalog"."discovery_localized_label_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."discovery_localized_label_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."discovery_localized_label_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_localized_label_revisions_tenant_delete" ON "catalog"."discovery_localized_label_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."discovery_localized_label_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_localized_labels_tenant_select" ON "catalog"."discovery_localized_labels" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."discovery_localized_labels"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_localized_labels_tenant_insert" ON "catalog"."discovery_localized_labels" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."discovery_localized_labels"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_localized_labels_tenant_update" ON "catalog"."discovery_localized_labels" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."discovery_localized_labels"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."discovery_localized_labels"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_localized_labels_tenant_delete" ON "catalog"."discovery_localized_labels" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."discovery_localized_labels"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_unit_binding_revisions_tenant_select" ON "catalog"."discovery_unit_binding_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."discovery_unit_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_unit_binding_revisions_tenant_insert" ON "catalog"."discovery_unit_binding_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."discovery_unit_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_unit_binding_revisions_tenant_update" ON "catalog"."discovery_unit_binding_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."discovery_unit_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."discovery_unit_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_unit_binding_revisions_tenant_delete" ON "catalog"."discovery_unit_binding_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."discovery_unit_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_unit_bindings_tenant_select" ON "catalog"."discovery_unit_bindings" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."discovery_unit_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_unit_bindings_tenant_insert" ON "catalog"."discovery_unit_bindings" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."discovery_unit_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_unit_bindings_tenant_update" ON "catalog"."discovery_unit_bindings" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."discovery_unit_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."discovery_unit_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_discovery_unit_bindings_tenant_delete" ON "catalog"."discovery_unit_bindings" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."discovery_unit_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_search_source_epochs_tenant_select" ON "catalog"."search_source_epochs" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."search_source_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_search_source_epochs_tenant_insert" ON "catalog"."search_source_epochs" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."search_source_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_search_source_epochs_tenant_update" ON "catalog"."search_source_epochs" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."search_source_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."search_source_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_search_source_epochs_tenant_delete" ON "catalog"."search_source_epochs" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."search_source_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_search_source_impacts_tenant_select" ON "catalog"."search_source_impacts" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."search_source_impacts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_search_source_impacts_tenant_insert" ON "catalog"."search_source_impacts" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."search_source_impacts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_search_source_impacts_tenant_update" ON "catalog"."search_source_impacts" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."search_source_impacts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."search_source_impacts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_search_source_impacts_tenant_delete" ON "catalog"."search_source_impacts" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."search_source_impacts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);
--> statement-breakpoint
-- Discovery authority and the source stamps are tenant facts: the owner role is under RLS too.
ALTER TABLE "catalog"."discovery_field_grant_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_field_grants" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_localized_label_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_localized_labels" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_unit_binding_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "catalog"."discovery_unit_bindings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "catalog"."search_source_epochs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "catalog"."search_source_impacts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- An owner decision is historical evidence: append, never rewrite or erase.
CREATE TRIGGER "catalog_discovery_field_grant_revisions_append_only"
BEFORE UPDATE OR DELETE ON "catalog"."discovery_field_grant_revisions"
FOR EACH ROW EXECUTE FUNCTION "catalog"."reject_ledger_mutation"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_localized_label_revisions_append_only"
BEFORE UPDATE OR DELETE ON "catalog"."discovery_localized_label_revisions"
FOR EACH ROW EXECUTE FUNCTION "catalog"."reject_ledger_mutation"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_unit_binding_revisions_append_only"
BEFORE UPDATE OR DELETE ON "catalog"."discovery_unit_binding_revisions"
FOR EACH ROW EXECUTE FUNCTION "catalog"."reject_ledger_mutation"();
--> statement-breakpoint
-- A head is the identity its decisions approved. It is created at its first decision. Everything it
-- names is fixed at creation; only the revision pointer and the refresh timestamp move, and the
-- pointer never moves back. A different resource, use or language is a different head with its own
-- decisions.
CREATE FUNCTION "catalog"."protect_discovery_head_identity"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.current_revision <> 1 THEN
      RAISE EXCEPTION 'Catalog discovery head is not created at its first decision' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'catalog discovery head identity is immutable' USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - 'current_revision' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'current_revision' - 'updated_at')
    OR NEW.current_revision < OLD.current_revision THEN
    RAISE EXCEPTION 'catalog discovery head identity or revision progression is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_field_grants_identity_immutable"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."discovery_field_grants"
FOR EACH ROW EXECUTE FUNCTION "catalog"."protect_discovery_head_identity"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_localized_labels_identity_immutable"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."discovery_localized_labels"
FOR EACH ROW EXECUTE FUNCTION "catalog"."protect_discovery_head_identity"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_unit_bindings_identity_immutable"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."discovery_unit_bindings"
FOR EACH ROW EXECUTE FUNCTION "catalog"."protect_discovery_head_identity"();
--> statement-breakpoint
-- Decisions are appended in order: the first is revision 1 and each later one directly follows the
-- latest decision of its head. A revision can be neither skipped nor filled in afterwards, so the
-- ledger never shows an owner decision that was not the head's latest when it was recorded.
-- Argument: head key.
CREATE FUNCTION "catalog"."require_discovery_decision_successor"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_latest integer;
BEGIN
  EXECUTE format(
    'SELECT coalesce(max(r.revision), 0) FROM %1$I.%2$I r WHERE r.tenant_id = $1 AND r.%3$I = $2',
    TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_ARGV[0]
  ) INTO v_latest USING NEW.tenant_id, (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  IF NEW.revision IS DISTINCT FROM v_latest + 1 THEN
    RAISE EXCEPTION 'Catalog discovery decision does not directly follow the latest decision of its head' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_field_grant_revisions_ordered_append"
BEFORE INSERT ON "catalog"."discovery_field_grant_revisions"
FOR EACH ROW EXECUTE FUNCTION "catalog"."require_discovery_decision_successor"('grant_id');
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_localized_label_revisions_ordered_append"
BEFORE INSERT ON "catalog"."discovery_localized_label_revisions"
FOR EACH ROW EXECUTE FUNCTION "catalog"."require_discovery_decision_successor"('label_id');
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_unit_binding_revisions_ordered_append"
BEFORE INSERT ON "catalog"."discovery_unit_binding_revisions"
FOR EACH ROW EXECUTE FUNCTION "catalog"."require_discovery_decision_successor"('binding_id');
--> statement-breakpoint
-- At commit a head names its latest decision: not an older one, not a missing one, and a decision
-- is never appended without advancing its head. Arguments: head table, decision table, head key.
CREATE FUNCTION "catalog"."validate_discovery_head_current"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_current integer;
  v_latest integer;
BEGIN
  EXECUTE format(
    'SELECT h.current_revision, (SELECT max(r.revision) FROM catalog.%2$I r
        WHERE r.tenant_id = h.tenant_id AND r.%3$I = h.%3$I)
      FROM catalog.%1$I h WHERE h.tenant_id = $1 AND h.%3$I = $2',
    TG_ARGV[0], TG_ARGV[1], TG_ARGV[2]
  ) INTO v_current, v_latest USING NEW.tenant_id, (to_jsonb(NEW) ->> TG_ARGV[2])::uuid;
  IF v_current IS NULL OR v_latest IS NULL OR v_current <> v_latest THEN
    RAISE EXCEPTION 'Catalog discovery head does not name its latest decision' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_discovery_field_grants_current_revision_valid"
AFTER INSERT OR UPDATE ON "catalog"."discovery_field_grants" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."validate_discovery_head_current"('discovery_field_grants', 'discovery_field_grant_revisions', 'grant_id');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_discovery_field_grant_revisions_head_advanced"
AFTER INSERT ON "catalog"."discovery_field_grant_revisions" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."validate_discovery_head_current"('discovery_field_grants', 'discovery_field_grant_revisions', 'grant_id');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_discovery_localized_labels_current_revision_valid"
AFTER INSERT OR UPDATE ON "catalog"."discovery_localized_labels" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."validate_discovery_head_current"('discovery_localized_labels', 'discovery_localized_label_revisions', 'label_id');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_discovery_localized_label_revisions_head_advanced"
AFTER INSERT ON "catalog"."discovery_localized_label_revisions" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."validate_discovery_head_current"('discovery_localized_labels', 'discovery_localized_label_revisions', 'label_id');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_discovery_unit_bindings_current_revision_valid"
AFTER INSERT OR UPDATE ON "catalog"."discovery_unit_bindings" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."validate_discovery_head_current"('discovery_unit_bindings', 'discovery_unit_binding_revisions', 'binding_id');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_discovery_unit_binding_revisions_head_advanced"
AFTER INSERT ON "catalog"."discovery_unit_binding_revisions" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."validate_discovery_head_current"('discovery_unit_bindings', 'discovery_unit_binding_revisions', 'binding_id');
--> statement-breakpoint
-- Runtime appends owner decisions and never holds a privilege to change one.
REVOKE ALL ON TABLE "catalog"."discovery_field_grant_revisions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "catalog"."discovery_field_grant_revisions" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."discovery_localized_label_revisions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "catalog"."discovery_localized_label_revisions" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."discovery_unit_binding_revisions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "catalog"."discovery_unit_binding_revisions" TO ontos_runtime;
--> statement-breakpoint
-- Runtime reads the source stamp; only the Catalog change fence may write it.
REVOKE ALL ON TABLE "catalog"."search_source_epochs" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "catalog"."search_source_epochs" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."search_source_impacts" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "catalog"."search_source_impacts" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."discovery_field_grants" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "catalog"."discovery_field_grants" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."discovery_localized_labels" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "catalog"."discovery_localized_labels" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."discovery_unit_bindings" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "catalog"."discovery_unit_bindings" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON SEQUENCE "catalog"."search_source_impacts_impact_seq_seq" FROM PUBLIC, ontos_runtime;
