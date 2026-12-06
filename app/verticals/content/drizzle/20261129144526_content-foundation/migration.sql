CREATE SCHEMA "content";
--> statement-breakpoint
CREATE TABLE "content"."change_position" (
	"position" bigint NOT NULL,
	"tenant_id" uuid PRIMARY KEY,
	CONSTRAINT "change_position_positive_ck" CHECK ("position" >= 1)
);
--> statement-breakpoint
ALTER TABLE "content"."change_position" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "content"."content_change" (
	"channel" text,
	"content_id" uuid,
	"host" text,
	"kind" text NOT NULL,
	"language" text,
	"position" bigint,
	"previous_variant_id" uuid,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revision_id" uuid,
	"storefront_app_id" text,
	"subject_key" text,
	"target_kind" text,
	"tenant_id" uuid,
	"use_key" text,
	"variant_id" uuid,
	CONSTRAINT "content_change_pk" PRIMARY KEY("tenant_id","position"),
	CONSTRAINT "content_change_position_ck" CHECK ("position" >= 1),
	CONSTRAINT "content_change_kind_ck" CHECK (case
        when "kind" in ('PUBLICATION_CHANGED', 'REFERENCE_BINDING_CHANGED') then
          "content_id" is not null and "variant_id" is not null and "revision_id" is not null
          and "use_key" is null and "host" is null
        when "kind" = 'SELECTION_CHANGED' then
          "use_key" is not null and "language" is not null and "target_kind" is not null
          and "revision_id" is null and "host" is null
        when "kind" = 'EXTERNAL_DOMAIN_CHANGED' then
          "host" is not null and "content_id" is null and "variant_id" is null
          and "previous_variant_id" is null and "revision_id" is null and "use_key" is null
          and "language" is null and "target_kind" is null
        else false
      end),
	CONSTRAINT "content_change_target_ck" CHECK (case
        when "target_kind" is null then "channel" is null and "storefront_app_id" is null
        else case "target_kind"
    when 'TENANT' then "channel" is null and "storefront_app_id" is null
    when 'CHANNEL' then coalesce("channel" in ('B2C', 'B2B'), false) and "storefront_app_id" is null
    when 'STOREFRONT' then coalesce("channel" in ('B2C', 'B2B'), false) and coalesce("storefront_app_id" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("storefront_app_id") <= 100, false)
    else false
  end
      end),
	CONSTRAINT "content_change_language_ck" CHECK ("language" ~ '^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$' and length("language") between 2 and 64),
	CONSTRAINT "content_change_use_key_ck" CHECK ("use_key" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("use_key") between 1 and 120),
	CONSTRAINT "content_change_host_ck" CHECK ("host" ~ '^[a-z0-9_-]+([.][a-z0-9_-]+)*$' and length("host") between 1 and 253),
	CONSTRAINT "content_change_subject_key_ck" CHECK (("subject_key" = '' or "subject_key" ~ '^[^|]+[|].+$') and length("subject_key") <= 500),
	CONSTRAINT "content_change_subject_use_ck" CHECK (("use_key" is null) = ("subject_key" is null))
);
--> statement-breakpoint
ALTER TABLE "content"."content_change" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "content"."content_revision" (
	"author_principal_id" uuid NOT NULL,
	"base_revision_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"document" jsonb NOT NULL,
	"editorial_note" text,
	"id" uuid DEFAULT gen_random_uuid(),
	"sequence" integer NOT NULL,
	"tenant_id" uuid,
	"variant_id" uuid NOT NULL,
	CONSTRAINT "content_revision_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "content_revision_variant_id_uk" UNIQUE("tenant_id","variant_id","id"),
	CONSTRAINT "content_revision_sequence_uk" UNIQUE("tenant_id","variant_id","sequence"),
	CONSTRAINT "content_revision_sequence_ck" CHECK ("sequence" >= 1 and ("sequence" = 1) = ("base_revision_id" is null) and ("base_revision_id" is null or "base_revision_id" <> "id")),
	CONSTRAINT "content_revision_document_ck" CHECK (jsonb_typeof("document") = 'object')
);
--> statement-breakpoint
ALTER TABLE "content"."content_revision" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "content"."content_variant" (
	"channel" text,
	"content_id" uuid NOT NULL,
	"head_revision_id" uuid,
	"id" uuid DEFAULT gen_random_uuid(),
	"language" text NOT NULL,
	"publication_state" text DEFAULT 'NEVER_PUBLISHED' NOT NULL,
	"publication_version" integer DEFAULT 0 NOT NULL,
	"published_revision_id" uuid,
	"scope_kind" text NOT NULL,
	"storefront_app_id" text,
	"tenant_id" uuid,
	CONSTRAINT "content_variant_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "content_variant_scope_uk" UNIQUE NULLS NOT DISTINCT("tenant_id","content_id","language","scope_kind","channel","storefront_app_id"),
	CONSTRAINT "content_variant_language_ck" CHECK ("language" ~ '^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$' and length("language") between 2 and 64),
	CONSTRAINT "content_variant_scope_ck" CHECK (case "scope_kind"
    when 'TENANT' then "channel" is null and "storefront_app_id" is null
    when 'CHANNEL' then coalesce("channel" in ('B2C', 'B2B'), false) and "storefront_app_id" is null
    when 'STOREFRONT' then coalesce("channel" in ('B2C', 'B2B'), false) and coalesce("storefront_app_id" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("storefront_app_id") <= 100, false)
    else false
  end),
	CONSTRAINT "content_variant_state_ck" CHECK ("publication_state" in ('NEVER_PUBLISHED', 'PUBLISHED', 'WITHDRAWN')),
	CONSTRAINT "content_variant_publication_ck" CHECK (("publication_state" = 'PUBLISHED') = ("published_revision_id" is not null) and ("publication_state" = 'NEVER_PUBLISHED') = ("publication_version" = 0) and "publication_version" >= 0)
);
--> statement-breakpoint
ALTER TABLE "content"."content_variant" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "content"."content" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_principal_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"internal_name" text NOT NULL,
	"kind" text NOT NULL,
	"subject" jsonb,
	"subject_key" text DEFAULT '' NOT NULL,
	"tenant_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "content_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "content_kind_ck" CHECK ("kind" in ('PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE', 'NAMED_BLOCK', 'BANNER', 'MARKETING_COPY', 'COLLECTION')),
	CONSTRAINT "content_subject_by_kind_ck" CHECK (("kind" = 'MARKETING_COPY') = ("subject" is not null)),
	CONSTRAINT "content_subject_ck" CHECK (("subject_key" = '') = ("subject" is null) and ("subject" is null or jsonb_typeof("subject") = 'object')),
	CONSTRAINT "content_subject_key_ck" CHECK (("subject_key" = '' or "subject_key" ~ '^[^|]+[|].+$') and length("subject_key") <= 500),
	CONSTRAINT "content_internal_name_ck" CHECK ("internal_name" = btrim("internal_name") and length("internal_name") between 1 and 300),
	CONSTRAINT "content_version_ck" CHECK ("version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "content"."content" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "content"."external_host_event" (
	"allowed" boolean NOT NULL,
	"change_position" bigint NOT NULL,
	"host" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "external_host_event_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "external_host_event_position_uk" UNIQUE("tenant_id","change_position")
);
--> statement-breakpoint
ALTER TABLE "content"."external_host_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "content"."external_host" (
	"allowed" boolean NOT NULL,
	"host" text,
	"tenant_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "external_host_pk" PRIMARY KEY("tenant_id","host"),
	CONSTRAINT "external_host_host_ck" CHECK ("host" ~ '^[a-z0-9_-]+([.][a-z0-9_-]+)*$' and length("host") between 1 and 253),
	CONSTRAINT "external_host_version_ck" CHECK ("version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "content"."external_host" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "content"."gateway_assertion_redemptions" (
	"audience" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"issuer" text NOT NULL,
	"jti" uuid NOT NULL,
	"redeemed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_gateway_redemptions_identity_uk" UNIQUE("issuer","audience","jti")
);
--> statement-breakpoint
CREATE TABLE "content"."publication_event" (
	"change_position" bigint NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"kind" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revision_id" uuid NOT NULL,
	"tenant_id" uuid,
	"variant_id" uuid NOT NULL,
	CONSTRAINT "publication_event_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "publication_event_position_uk" UNIQUE("tenant_id","change_position"),
	CONSTRAINT "publication_event_kind_ck" CHECK ("kind" in ('PUBLISHED', 'WITHDRAWN'))
);
--> statement-breakpoint
ALTER TABLE "content"."publication_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "content"."selection_event" (
	"change_position" bigint NOT NULL,
	"channel" text,
	"id" uuid DEFAULT gen_random_uuid(),
	"language" text NOT NULL,
	"new_choice" text NOT NULL,
	"new_variant_id" uuid,
	"previous_choice" text NOT NULL,
	"previous_variant_id" uuid,
	"principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"storefront_app_id" text,
	"subject_key" text DEFAULT '' NOT NULL,
	"target_kind" text NOT NULL,
	"tenant_id" uuid,
	"use_key" text NOT NULL,
	CONSTRAINT "selection_event_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "selection_event_position_uk" UNIQUE("tenant_id","change_position"),
	CONSTRAINT "selection_event_use_key_ck" CHECK ("use_key" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("use_key") between 1 and 120),
	CONSTRAINT "selection_event_language_ck" CHECK ("language" ~ '^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$' and length("language") between 2 and 64),
	CONSTRAINT "selection_event_subject_key_ck" CHECK (("subject_key" = '' or "subject_key" ~ '^[^|]+[|].+$') and length("subject_key") <= 500),
	CONSTRAINT "selection_event_target_ck" CHECK (case "target_kind"
    when 'TENANT' then "channel" is null and "storefront_app_id" is null
    when 'CHANNEL' then coalesce("channel" in ('B2C', 'B2B'), false) and "storefront_app_id" is null
    when 'STOREFRONT' then coalesce("channel" in ('B2C', 'B2B'), false) and coalesce("storefront_app_id" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("storefront_app_id") <= 100, false)
    else false
  end),
	CONSTRAINT "selection_event_previous_choice_ck" CHECK ("previous_choice" in ('VARIANT', 'NONE', 'UNSET')),
	CONSTRAINT "selection_event_new_choice_ck" CHECK ("new_choice" in ('VARIANT', 'NONE', 'UNSET')),
	CONSTRAINT "selection_event_variant_choice_ck" CHECK (("previous_choice" = 'VARIANT') = ("previous_variant_id" is not null) and ("new_choice" = 'VARIANT') = ("new_variant_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "content"."selection_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "content"."use_selection" (
	"channel" text,
	"choice" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"language" text NOT NULL,
	"storefront_app_id" text,
	"subject_key" text DEFAULT '' NOT NULL,
	"target_kind" text NOT NULL,
	"tenant_id" uuid,
	"use_key" text NOT NULL,
	"variant_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "use_selection_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "use_selection_key_uk" UNIQUE NULLS NOT DISTINCT("tenant_id","use_key","subject_key","language","target_kind","channel","storefront_app_id"),
	CONSTRAINT "use_selection_use_key_ck" CHECK ("use_key" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("use_key") between 1 and 120),
	CONSTRAINT "use_selection_language_ck" CHECK ("language" ~ '^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$' and length("language") between 2 and 64),
	CONSTRAINT "use_selection_subject_key_ck" CHECK (("subject_key" = '' or "subject_key" ~ '^[^|]+[|].+$') and length("subject_key") <= 500),
	CONSTRAINT "use_selection_target_ck" CHECK (case "target_kind"
    when 'TENANT' then "channel" is null and "storefront_app_id" is null
    when 'CHANNEL' then coalesce("channel" in ('B2C', 'B2B'), false) and "storefront_app_id" is null
    when 'STOREFRONT' then coalesce("channel" in ('B2C', 'B2B'), false) and coalesce("storefront_app_id" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("storefront_app_id") <= 100, false)
    else false
  end),
	CONSTRAINT "use_selection_choice_ck" CHECK ("choice" in ('VARIANT', 'NONE', 'UNSET')),
	CONSTRAINT "use_selection_variant_choice_ck" CHECK (("choice" = 'VARIANT') = ("variant_id" is not null)),
	CONSTRAINT "use_selection_version_ck" CHECK ("version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "content"."use_selection" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "external_host_event_host_idx" ON "content"."external_host_event" ("tenant_id","host","change_position");--> statement-breakpoint
CREATE INDEX "content_gateway_redemptions_expiry_idx" ON "content"."gateway_assertion_redemptions" ("expires_at");--> statement-breakpoint
CREATE INDEX "publication_event_variant_idx" ON "content"."publication_event" ("tenant_id","variant_id","change_position");--> statement-breakpoint
CREATE INDEX "selection_event_key_idx" ON "content"."selection_event" ("tenant_id","use_key","language","change_position");--> statement-breakpoint
CREATE INDEX "selection_event_new_variant_idx" ON "content"."selection_event" ("tenant_id","new_variant_id","change_position");--> statement-breakpoint
CREATE INDEX "selection_event_previous_variant_idx" ON "content"."selection_event" ("tenant_id","previous_variant_id","change_position");--> statement-breakpoint
CREATE INDEX "use_selection_variant_idx" ON "content"."use_selection" ("tenant_id","variant_id");--> statement-breakpoint
ALTER TABLE "content"."content_change" ADD CONSTRAINT "content_change_content_fk" FOREIGN KEY ("tenant_id","content_id") REFERENCES "content"."content"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."content_change" ADD CONSTRAINT "content_change_variant_fk" FOREIGN KEY ("tenant_id","variant_id") REFERENCES "content"."content_variant"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."content_change" ADD CONSTRAINT "content_change_previous_variant_fk" FOREIGN KEY ("tenant_id","previous_variant_id") REFERENCES "content"."content_variant"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."content_change" ADD CONSTRAINT "content_change_revision_fk" FOREIGN KEY ("tenant_id","variant_id","revision_id") REFERENCES "content"."content_revision"("tenant_id","variant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."content_revision" ADD CONSTRAINT "content_revision_variant_fk" FOREIGN KEY ("tenant_id","variant_id") REFERENCES "content"."content_variant"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."content_revision" ADD CONSTRAINT "content_revision_base_fk" FOREIGN KEY ("tenant_id","variant_id","base_revision_id") REFERENCES "content"."content_revision"("tenant_id","variant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."content_variant" ADD CONSTRAINT "content_variant_content_fk" FOREIGN KEY ("tenant_id","content_id") REFERENCES "content"."content"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."external_host_event" ADD CONSTRAINT "external_host_event_host_fk" FOREIGN KEY ("tenant_id","host") REFERENCES "content"."external_host"("tenant_id","host") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."external_host_event" ADD CONSTRAINT "external_host_event_change_fk" FOREIGN KEY ("tenant_id","change_position") REFERENCES "content"."content_change"("tenant_id","position") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."publication_event" ADD CONSTRAINT "publication_event_revision_fk" FOREIGN KEY ("tenant_id","variant_id","revision_id") REFERENCES "content"."content_revision"("tenant_id","variant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."publication_event" ADD CONSTRAINT "publication_event_change_fk" FOREIGN KEY ("tenant_id","change_position") REFERENCES "content"."content_change"("tenant_id","position") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."selection_event" ADD CONSTRAINT "selection_event_new_variant_fk" FOREIGN KEY ("tenant_id","new_variant_id") REFERENCES "content"."content_variant"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."selection_event" ADD CONSTRAINT "selection_event_previous_variant_fk" FOREIGN KEY ("tenant_id","previous_variant_id") REFERENCES "content"."content_variant"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."selection_event" ADD CONSTRAINT "selection_event_change_fk" FOREIGN KEY ("tenant_id","change_position") REFERENCES "content"."content_change"("tenant_id","position") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "content"."use_selection" ADD CONSTRAINT "use_selection_variant_fk" FOREIGN KEY ("tenant_id","variant_id") REFERENCES "content"."content_variant"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "change_position_tenant_select" ON "content"."change_position" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."change_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "change_position_tenant_insert" ON "content"."change_position" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."change_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "change_position_tenant_update" ON "content"."change_position" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."change_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."change_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "change_position_tenant_delete" ON "content"."change_position" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."change_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_change_tenant_select" ON "content"."content_change" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."content_change"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_change_tenant_insert" ON "content"."content_change" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."content_change"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_change_tenant_update" ON "content"."content_change" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."content_change"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."content_change"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_change_tenant_delete" ON "content"."content_change" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."content_change"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_revision_tenant_select" ON "content"."content_revision" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."content_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_revision_tenant_insert" ON "content"."content_revision" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."content_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_revision_tenant_update" ON "content"."content_revision" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."content_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."content_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_revision_tenant_delete" ON "content"."content_revision" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."content_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_variant_tenant_select" ON "content"."content_variant" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."content_variant"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_variant_tenant_insert" ON "content"."content_variant" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."content_variant"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_variant_tenant_update" ON "content"."content_variant" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."content_variant"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."content_variant"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_variant_tenant_delete" ON "content"."content_variant" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."content_variant"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_tenant_select" ON "content"."content" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."content"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_tenant_insert" ON "content"."content" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."content"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_tenant_update" ON "content"."content" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."content"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."content"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "content_tenant_delete" ON "content"."content" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."content"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "external_host_event_tenant_select" ON "content"."external_host_event" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."external_host_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "external_host_event_tenant_insert" ON "content"."external_host_event" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."external_host_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "external_host_event_tenant_update" ON "content"."external_host_event" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."external_host_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."external_host_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "external_host_event_tenant_delete" ON "content"."external_host_event" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."external_host_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "external_host_tenant_select" ON "content"."external_host" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."external_host"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "external_host_tenant_insert" ON "content"."external_host" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."external_host"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "external_host_tenant_update" ON "content"."external_host" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."external_host"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."external_host"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "external_host_tenant_delete" ON "content"."external_host" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."external_host"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_event_tenant_select" ON "content"."publication_event" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."publication_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_event_tenant_insert" ON "content"."publication_event" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."publication_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_event_tenant_update" ON "content"."publication_event" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."publication_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."publication_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_event_tenant_delete" ON "content"."publication_event" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."publication_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "selection_event_tenant_select" ON "content"."selection_event" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."selection_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "selection_event_tenant_insert" ON "content"."selection_event" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."selection_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "selection_event_tenant_update" ON "content"."selection_event" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."selection_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."selection_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "selection_event_tenant_delete" ON "content"."selection_event" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."selection_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "use_selection_tenant_select" ON "content"."use_selection" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("content"."use_selection"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "use_selection_tenant_insert" ON "content"."use_selection" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("content"."use_selection"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "use_selection_tenant_update" ON "content"."use_selection" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("content"."use_selection"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("content"."use_selection"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "use_selection_tenant_delete" ON "content"."use_selection" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("content"."use_selection"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);