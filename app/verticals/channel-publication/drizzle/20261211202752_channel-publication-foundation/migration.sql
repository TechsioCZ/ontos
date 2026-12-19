CREATE SCHEMA "channel_publication";
--> statement-breakpoint
CREATE TABLE "channel_publication"."artifact_chunk" (
	"artifact_id" uuid,
	"bytes" bytea NOT NULL,
	"chunk_number" integer,
	"revision_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "artifact_chunk_pk" PRIMARY KEY("tenant_id","artifact_id","chunk_number"),
	CONSTRAINT "artifact_chunk_number_ck" CHECK ("chunk_number" >= 0)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."artifact_chunk" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."change_signal" (
	"handled_at" timestamp with time zone,
	"id" uuid DEFAULT gen_random_uuid(),
	"item_key" text,
	"observed_at" timestamp with time zone NOT NULL,
	"owner" text NOT NULL,
	"owner_position" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"scope_kind" text NOT NULL,
	"signal_sequence" bigint CONSTRAINT "change_signal_sequence_uk" UNIQUE GENERATED ALWAYS AS IDENTITY (sequence name "channel_publication"."change_signal_signal_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"storefront_application_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "change_signal_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "change_signal_position_uk" UNIQUE("tenant_id","owner","storefront_application_id","owner_position"),
	CONSTRAINT "change_signal_owner_ck" CHECK ("owner" in ('STOREFRONT_REGISTRY', 'COMMERCE_MARKET_CATALOG', 'STOREFRONT_ADDRESSES', 'CONTENT', 'CATALOG', 'ASSORTMENT', 'PRICING', 'TAX', 'AVAILABILITY', 'CORE_MEDIA', 'COMMERCE_CUSTOMER_CONTEXT', 'DISPATCH')),
	CONSTRAINT "change_signal_scope_ck" CHECK ("scope_kind" in ('ITEM', 'APPLICATION')),
	CONSTRAINT "change_signal_item_ck" CHECK (("scope_kind" = 'ITEM') = ("item_key" is not null)),
	CONSTRAINT "change_signal_position_ck" CHECK (length("owner_position") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."change_signal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."configuration_entry" (
	"id" uuid DEFAULT gen_random_uuid(),
	"introduced_version" integer NOT NULL,
	"kind" text NOT NULL,
	"retired_version" integer,
	"subject_key" text NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	"value" jsonb NOT NULL,
	CONSTRAINT "configuration_entry_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "configuration_entry_kind_ck" CHECK ("kind" in ('CATEGORY_MAPPING', 'OFFER_OVERRIDE', 'EXCLUSION', 'PRODUCT_CONFIGURATION_SELECTION')),
	CONSTRAINT "configuration_entry_versions_ck" CHECK ("retired_version" is null or "retired_version" > "introduced_version"),
	CONSTRAINT "configuration_entry_subject_ck" CHECK (length("subject_key") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."configuration_entry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."configuration_version" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_principal_id" uuid NOT NULL,
	"target_id" uuid,
	"tenant_id" uuid,
	"version" integer,
	CONSTRAINT "configuration_version_pk" PRIMARY KEY("tenant_id","target_id","version"),
	CONSTRAINT "configuration_version_ck" CHECK ("version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."configuration_version" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."context_evidence" (
	"contract_version" text NOT NULL,
	"dimension" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"owner" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reference" text NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	"verified_value" text NOT NULL,
	CONSTRAINT "context_evidence_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "context_evidence_dimension_ck" CHECK ("dimension" in ('STOREFRONT_APPLICATION', 'AUDIENCE', 'CHANNEL', 'SITE_SCOPE', 'COMMERCIAL_SCOPE', 'LANGUAGE')),
	CONSTRAINT "context_evidence_owner_ck" CHECK ("owner" in ('STOREFRONT_REGISTRY', 'COMMERCE_MARKET_CATALOG', 'STOREFRONT_ADDRESSES', 'CONTENT', 'CATALOG', 'ASSORTMENT', 'PRICING', 'TAX', 'AVAILABILITY', 'CORE_MEDIA', 'COMMERCE_CUSTOMER_CONTEXT', 'DISPATCH')),
	CONSTRAINT "context_evidence_reference_ck" CHECK (length("reference") between 1 and 500),
	CONSTRAINT "context_evidence_value_ck" CHECK (length("verified_value") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."context_evidence" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."gateway_assertion_redemptions" (
	"audience" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"issuer" text NOT NULL,
	"jti" uuid NOT NULL,
	"redeemed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_publication_gateway_redemptions_identity_uk" UNIQUE("issuer","audience","jti")
);
--> statement-breakpoint
CREATE TABLE "channel_publication"."generation_attempt" (
	"activation_epoch" integer NOT NULL,
	"configuration_version" integer NOT NULL,
	"failure_reason" text,
	"fencing_token" bigint DEFAULT 1 NOT NULL,
	"finished_at" timestamp with time zone,
	"generation_sequence" bigint NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"invalidation_sequence_seen" bigint NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"lease_holder" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text DEFAULT 'RUNNING' NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "generation_attempt_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "generation_attempt_sequence_uk" UNIQUE("tenant_id","target_id","generation_sequence"),
	CONSTRAINT "generation_attempt_revision_basis_uk" UNIQUE("tenant_id","id","target_id","generation_sequence","activation_epoch","configuration_version","invalidation_sequence_seen"),
	CONSTRAINT "generation_attempt_state_ck" CHECK ("state" in ('RUNNING', 'COMPLETED', 'FAILED', 'SUPERSEDED', 'UNKNOWN')),
	CONSTRAINT "generation_attempt_finish_ck" CHECK (("state" in ('RUNNING', 'UNKNOWN')) = ("finished_at" is null) or "state" = 'UNKNOWN'),
	CONSTRAINT "generation_attempt_counters_ck" CHECK ("generation_sequence" >= 1 and "activation_epoch" >= 1 and "configuration_version" >= 1 and "invalidation_sequence_seen" >= 0 and "fencing_token" >= 1),
	CONSTRAINT "generation_attempt_holder_ck" CHECK (length("lease_holder") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."generation_attempt" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."intent_event" (
	"activation_epoch" integer NOT NULL,
	"actor_principal_id" uuid,
	"business_intent_key" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"kind" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "intent_event_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "intent_event_business_intent_uk" UNIQUE("tenant_id","business_intent_key"),
	CONSTRAINT "intent_event_epoch_uk" UNIQUE("tenant_id","target_id","kind","activation_epoch"),
	CONSTRAINT "intent_event_kind_ck" CHECK ("kind" in ('ACTIVATED', 'WITHDRAWN', 'RECOVERED')),
	CONSTRAINT "intent_event_epoch_ck" CHECK ("activation_epoch" >= 1),
	CONSTRAINT "intent_event_key_ck" CHECK (length("business_intent_key") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."intent_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."invalidation" (
	"business_intent_key" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"observed_at" timestamp with time zone NOT NULL,
	"owner" text,
	"reason" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sequence" bigint NOT NULL,
	"subject_key" text,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "invalidation_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "invalidation_sequence_uk" UNIQUE("tenant_id","target_id","sequence"),
	CONSTRAINT "invalidation_business_intent_uk" UNIQUE("tenant_id","business_intent_key"),
	CONSTRAINT "invalidation_reason_ck" CHECK ("reason" in ('OWNER_SIGNAL', 'REVOCATION', 'CONFIGURATION_CHANGED', 'MANUAL', 'REVALIDATION')),
	CONSTRAINT "invalidation_owner_ck" CHECK ("owner" is null or "owner" in ('STOREFRONT_REGISTRY', 'COMMERCE_MARKET_CATALOG', 'STOREFRONT_ADDRESSES', 'CONTENT', 'CATALOG', 'ASSORTMENT', 'PRICING', 'TAX', 'AVAILABILITY', 'CORE_MEDIA', 'COMMERCE_CUSTOMER_CONTEXT', 'DISPATCH')),
	CONSTRAINT "invalidation_key_ck" CHECK (length("business_intent_key") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."invalidation" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."issuance" (
	"activation_epoch" integer NOT NULL,
	"business_intent_key" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"previous_revision_id" uuid,
	"revision_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "issuance_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "issuance_business_intent_uk" UNIQUE("tenant_id","business_intent_key"),
	CONSTRAINT "issuance_revision_uk" UNIQUE("tenant_id","revision_id"),
	CONSTRAINT "issuance_pointer_basis_uk" UNIQUE("tenant_id","id","target_id","revision_id"),
	CONSTRAINT "issuance_epoch_ck" CHECK ("activation_epoch" >= 1),
	CONSTRAINT "issuance_key_ck" CHECK (length("business_intent_key") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."issuance" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."owner_position" (
	"handled_sequence" bigint NOT NULL,
	"owner" text,
	"storefront_application_id" uuid,
	"tenant_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owner_position_pk" PRIMARY KEY("tenant_id","owner","storefront_application_id"),
	CONSTRAINT "owner_position_owner_ck" CHECK ("owner" in ('STOREFRONT_REGISTRY', 'COMMERCE_MARKET_CATALOG', 'STOREFRONT_ADDRESSES', 'CONTENT', 'CATALOG', 'ASSORTMENT', 'PRICING', 'TAX', 'AVAILABILITY', 'CORE_MEDIA', 'COMMERCE_CUSTOMER_CONTEXT', 'DISPATCH')),
	CONSTRAINT "owner_position_sequence_ck" CHECK ("handled_sequence" >= 0)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."owner_position" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."publication_item" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"identity_key" text NOT NULL,
	"kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "publication_item_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "publication_item_identity_uk" UNIQUE("tenant_id","target_id","identity_key"),
	CONSTRAINT "publication_item_target_uk" UNIQUE("tenant_id","id","target_id"),
	CONSTRAINT "publication_item_kind_ck" CHECK ("kind" in ('ROUTE', 'OFFER')),
	CONSTRAINT "publication_item_key_ck" CHECK (length("identity_key") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."publication_item" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."publication_revision" (
	"activation_epoch" integer NOT NULL,
	"attempt_id" uuid NOT NULL,
	"completeness_evidence_id" uuid NOT NULL,
	"completeness_state" text DEFAULT 'COMPLETE' NOT NULL,
	"configuration_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"generation_sequence" bigint NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"invalidation_sequence_seen" bigint NOT NULL,
	"item_count" integer NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	"valid_until" timestamp with time zone,
	CONSTRAINT "publication_revision_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "publication_revision_target_uk" UNIQUE("tenant_id","id","target_id"),
	CONSTRAINT "publication_revision_attempt_uk" UNIQUE("tenant_id","attempt_id"),
	CONSTRAINT "publication_revision_sequence_uk" UNIQUE("tenant_id","target_id","generation_sequence"),
	CONSTRAINT "publication_revision_complete_ck" CHECK ("completeness_state" = 'COMPLETE'),
	CONSTRAINT "publication_revision_item_count_ck" CHECK ("item_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."publication_revision" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."publication_target" (
	"activation_epoch" integer DEFAULT 0 NOT NULL,
	"audience" text DEFAULT 'PUBLIC' NOT NULL,
	"channel" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_principal_id" uuid NOT NULL,
	"currency" text,
	"current_configuration_version" integer DEFAULT 1 NOT NULL,
	"generation_sequence" bigint DEFAULT 0 NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"identity_key" text NOT NULL,
	"intent_state" text NOT NULL,
	"invalidation_sequence" bigint DEFAULT 0 NOT NULL,
	"language" text,
	"market_id" text,
	"output" text NOT NULL,
	"public_key_digest" bytea NOT NULL CONSTRAINT "publication_target_public_key_digest_uk" UNIQUE,
	"selling_legal_entity_id" uuid,
	"site_host" text,
	"site_path_prefix" text,
	"storefront_app_id" text NOT NULL,
	"storefront_application_id" uuid NOT NULL,
	"tenant_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "publication_target_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "publication_target_identity_uk" UNIQUE("tenant_id","identity_key"),
	CONSTRAINT "publication_target_output_uk" UNIQUE("tenant_id","id","output"),
	CONSTRAINT "publication_target_output_ck" CHECK ("output" in ('SITEMAP', 'GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI')),
	CONSTRAINT "publication_target_channel_ck" CHECK ("channel" in ('B2C', 'B2B')),
	CONSTRAINT "publication_target_audience_ck" CHECK ("audience" = 'PUBLIC'),
	CONSTRAINT "publication_target_identity_key_ck" CHECK (length("identity_key") between 1 and 2000),
	CONSTRAINT "publication_target_app_id_ck" CHECK (length("storefront_app_id") between 1 and 100),
	CONSTRAINT "publication_target_digest_ck" CHECK (octet_length("public_key_digest") = 32),
	CONSTRAINT "publication_target_context_ck" CHECK (case when "output" = 'SITEMAP'
        then "site_host" is not null and "site_path_prefix" is not null and "language" is null and "selling_legal_entity_id" is null and "market_id" is null and "currency" is null
        else "site_host" is null and "site_path_prefix" is null and "language" is not null and "selling_legal_entity_id" is not null and "market_id" is not null and "currency" = 'CZK'
      end),
	CONSTRAINT "publication_target_intent_ck" CHECK (case "intent_state"
        when 'NEVER_ACTIVATED' then "activation_epoch" = 0 and "output" <> 'SITEMAP'
        when 'ACTIVE' then "activation_epoch" >= 1
        when 'WITHDRAWN' then "activation_epoch" >= 1
        else false
      end),
	CONSTRAINT "publication_target_counters_ck" CHECK ("current_configuration_version" >= 1 and "invalidation_sequence" >= 0 and "generation_sequence" >= 0 and "version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."publication_target" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."published_revision" (
	"activation_epoch" integer NOT NULL,
	"issuance_id" uuid NOT NULL,
	"previous_revision_id" uuid,
	"revision_id" uuid NOT NULL,
	"switched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"target_id" uuid,
	"tenant_id" uuid,
	CONSTRAINT "published_revision_pk" PRIMARY KEY("tenant_id","target_id"),
	CONSTRAINT "published_revision_epoch_ck" CHECK ("activation_epoch" >= 1)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."published_revision" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."recipient_acknowledgement" (
	"evidence_ref" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"observed_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revision_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "recipient_acknowledgement_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "recipient_acknowledgement_evidence_ck" CHECK (length("evidence_ref") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."recipient_acknowledgement" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."recipient_offer_key" (
	"external_id" text NOT NULL,
	"held_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"item_id" uuid NOT NULL,
	"namespace" text NOT NULL,
	"released_at" timestamp with time zone,
	"state" text DEFAULT 'HELD' NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "recipient_offer_key_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "recipient_offer_key_state_ck" CHECK ("state" in ('HELD', 'RELEASED')),
	CONSTRAINT "recipient_offer_key_release_ck" CHECK (("state" = 'RELEASED') = ("released_at" is not null)),
	CONSTRAINT "recipient_offer_key_external_id_ck" CHECK (length("external_id") between 1 and 500),
	CONSTRAINT "recipient_offer_key_namespace_ck" CHECK (length("namespace") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."recipient_offer_key" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."recipient_registration_claim" (
	"account_key" text NOT NULL,
	"attested_by_principal_id" uuid,
	"feed_label" text,
	"held_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"output" text NOT NULL,
	"release_attestation_ref" text,
	"released_at" timestamp with time zone,
	"source_key" text NOT NULL,
	"state" text DEFAULT 'HELD' NOT NULL,
	"target_country" text NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "recipient_registration_claim_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "recipient_registration_claim_output_ck" CHECK ("output" in ('GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI')),
	CONSTRAINT "recipient_registration_claim_state_ck" CHECK ("state" in ('HELD', 'RELEASED')),
	CONSTRAINT "recipient_registration_claim_release_ck" CHECK (("state" = 'RELEASED') = ("released_at" is not null and "release_attestation_ref" is not null and "attested_by_principal_id" is not null)),
	CONSTRAINT "recipient_registration_claim_label_ck" CHECK (("output" = 'GOOGLE_MERCHANT') = ("feed_label" is not null)),
	CONSTRAINT "recipient_registration_claim_country_ck" CHECK ("target_country" ~ '^[A-Z]{2}$'),
	CONSTRAINT "recipient_registration_claim_account_ck" CHECK (length("account_key") between 1 and 200),
	CONSTRAINT "recipient_registration_claim_source_ck" CHECK (length("source_key") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."recipient_registration_claim" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."refresh_intent" (
	"activation_epoch" integer NOT NULL,
	"business_intent_key" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"kind" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by_principal_id" uuid,
	"resolved_at" timestamp with time zone,
	"satisfied_by_attempt_id" uuid,
	"state" text DEFAULT 'REQUESTED' NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "refresh_intent_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "refresh_intent_business_intent_uk" UNIQUE("tenant_id","business_intent_key"),
	CONSTRAINT "refresh_intent_kind_ck" CHECK ("kind" in ('SCHEDULED', 'MANUAL', 'INVALIDATION', 'CONFIGURATION')),
	CONSTRAINT "refresh_intent_state_ck" CHECK ("state" in ('REQUESTED', 'SATISFIED', 'REJECTED', 'UNRESOLVED')),
	CONSTRAINT "refresh_intent_resolution_ck" CHECK (("state" in ('SATISFIED', 'REJECTED')) = ("resolved_at" is not null) and ("satisfied_by_attempt_id" is null or "state" = 'SATISFIED')),
	CONSTRAINT "refresh_intent_key_ck" CHECK (length("business_intent_key") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."refresh_intent" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."refresh_schedule" (
	"interval_seconds" integer NOT NULL,
	"next_due_at" timestamp with time zone NOT NULL,
	"target_id" uuid,
	"tenant_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "refresh_schedule_pk" PRIMARY KEY("tenant_id","target_id"),
	CONSTRAINT "refresh_schedule_interval_ck" CHECK ("interval_seconds" between 60 and 2592000),
	CONSTRAINT "refresh_schedule_version_ck" CHECK ("version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."refresh_schedule" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."revision_artifact" (
	"byte_length" bigint NOT NULL,
	"chunk_count" integer NOT NULL,
	"content_type" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"is_primary" boolean DEFAULT false NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"revision_id" uuid NOT NULL,
	"sha256" bytea NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "revision_artifact_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "revision_artifact_name_uk" UNIQUE("tenant_id","revision_id","name"),
	CONSTRAINT "revision_artifact_chunk_basis_uk" UNIQUE("tenant_id","id","revision_id","target_id"),
	CONSTRAINT "revision_artifact_kind_ck" CHECK ("kind" in ('SITEMAP_INDEX', 'SITEMAP_PART', 'FEED')),
	CONSTRAINT "revision_artifact_content_type_ck" CHECK ("content_type" = 'application/xml; charset=utf-8'),
	CONSTRAINT "revision_artifact_sha256_ck" CHECK (octet_length("sha256") = 32),
	CONSTRAINT "revision_artifact_size_ck" CHECK ("byte_length" >= 0 and "chunk_count" >= 0),
	CONSTRAINT "revision_artifact_name_ck" CHECK (length("name") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."revision_artifact" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."revision_evidence" (
	"evidence_id" uuid,
	"revision_id" uuid,
	"tenant_id" uuid,
	CONSTRAINT "revision_evidence_pk" PRIMARY KEY("tenant_id","revision_id","evidence_id")
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."revision_evidence" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."source_evidence" (
	"attempt_id" uuid NOT NULL,
	"completeness" text,
	"contract_version" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"observed_at" timestamp with time zone NOT NULL,
	"owner" text NOT NULL,
	"reference" text NOT NULL,
	"role" text NOT NULL,
	"tenant_id" uuid,
	"valid_until" timestamp with time zone,
	CONSTRAINT "source_evidence_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "source_evidence_completeness_uk" UNIQUE("tenant_id","id","completeness"),
	CONSTRAINT "source_evidence_owner_ck" CHECK ("owner" in ('STOREFRONT_REGISTRY', 'COMMERCE_MARKET_CATALOG', 'STOREFRONT_ADDRESSES', 'CONTENT', 'CATALOG', 'ASSORTMENT', 'PRICING', 'TAX', 'AVAILABILITY', 'CORE_MEDIA', 'COMMERCE_CUSTOMER_CONTEXT', 'DISPATCH')),
	CONSTRAINT "source_evidence_role_ck" CHECK ("role" in ('INPUT', 'COMPLETENESS')),
	CONSTRAINT "source_evidence_completeness_ck" CHECK (("role" = 'COMPLETENESS') = ("completeness" is not null) and ("completeness" is null or "completeness" in ('COMPLETE', 'NOT_ESTABLISHED'))),
	CONSTRAINT "source_evidence_reference_ck" CHECK (length("reference") between 1 and 500),
	CONSTRAINT "source_evidence_contract_ck" CHECK (length("contract_version") between 1 and 100)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."source_evidence" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."withdrawal_path_effect" (
	"effect" text DEFAULT 'UNVERIFIED' NOT NULL,
	"evidence_ref" text,
	"path" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid,
	"withdrawal_id" uuid,
	CONSTRAINT "withdrawal_path_effect_pk" PRIMARY KEY("tenant_id","withdrawal_id","path"),
	CONSTRAINT "withdrawal_path_effect_path_ck" CHECK ("path" in ('ORIGIN', 'PART_URLS', 'RESPONSE_CACHE', 'STOREFRONT_ROUTE')),
	CONSTRAINT "withdrawal_path_effect_effect_ck" CHECK ("effect" in ('PROVEN_STOPPED', 'UNVERIFIED')),
	CONSTRAINT "withdrawal_path_effect_evidence_ck" CHECK (("effect" = 'PROVEN_STOPPED') = ("evidence_ref" is not null))
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."withdrawal_path_effect" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channel_publication"."withdrawal" (
	"activation_epoch" integer NOT NULL,
	"business_intent_key" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid(),
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by_principal_id" uuid,
	"state" text DEFAULT 'ACCEPTED' NOT NULL,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "withdrawal_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "withdrawal_epoch_uk" UNIQUE("tenant_id","target_id","activation_epoch"),
	CONSTRAINT "withdrawal_business_intent_uk" UNIQUE("tenant_id","business_intent_key"),
	CONSTRAINT "withdrawal_state_ck" CHECK ("state" in ('ACCEPTED', 'PARTIALLY_VERIFIED', 'COMPLETE')),
	CONSTRAINT "withdrawal_epoch_ck" CHECK ("activation_epoch" >= 1),
	CONSTRAINT "withdrawal_key_ck" CHECK (length("business_intent_key") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."withdrawal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "artifact_chunk_revision_idx" ON "channel_publication"."artifact_chunk" ("tenant_id","target_id","revision_id");--> statement-breakpoint
CREATE UNIQUE INDEX "configuration_entry_active_uk" ON "channel_publication"."configuration_entry" ("tenant_id","target_id","kind","subject_key") WHERE "retired_version" is null;--> statement-breakpoint
CREATE INDEX "context_evidence_target_idx" ON "channel_publication"."context_evidence" ("tenant_id","target_id");--> statement-breakpoint
CREATE INDEX "channel_publication_gateway_redemptions_expiry_idx" ON "channel_publication"."gateway_assertion_redemptions" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "generation_attempt_in_flight_uk" ON "channel_publication"."generation_attempt" ("tenant_id","target_id") WHERE "state" in ('RUNNING', 'UNKNOWN');--> statement-breakpoint
CREATE UNIQUE INDEX "publication_target_sitemap_scope_uk" ON "channel_publication"."publication_target" ("tenant_id","storefront_application_id","site_host","site_path_prefix") WHERE "output" = 'SITEMAP';--> statement-breakpoint
CREATE UNIQUE INDEX "publication_target_feed_scope_uk" ON "channel_publication"."publication_target" ("tenant_id","output","storefront_application_id","channel","language","market_id","selling_legal_entity_id","currency") WHERE "output" <> 'SITEMAP';--> statement-breakpoint
CREATE INDEX "published_revision_revision_idx" ON "channel_publication"."published_revision" ("tenant_id","revision_id");--> statement-breakpoint
CREATE UNIQUE INDEX "recipient_offer_key_namespace_uk" ON "channel_publication"."recipient_offer_key" ("tenant_id","namespace","external_id") WHERE "state" = 'HELD';--> statement-breakpoint
CREATE UNIQUE INDEX "recipient_offer_key_item_uk" ON "channel_publication"."recipient_offer_key" ("tenant_id","item_id") WHERE "state" = 'HELD';--> statement-breakpoint
CREATE UNIQUE INDEX "recipient_registration_claim_scope_uk" ON "channel_publication"."recipient_registration_claim" ("tenant_id","output","account_key","source_key") WHERE "state" = 'HELD';--> statement-breakpoint
CREATE UNIQUE INDEX "recipient_registration_claim_target_uk" ON "channel_publication"."recipient_registration_claim" ("tenant_id","target_id") WHERE "state" = 'HELD';--> statement-breakpoint
CREATE INDEX "refresh_intent_open_idx" ON "channel_publication"."refresh_intent" ("tenant_id","target_id") WHERE "state" in ('REQUESTED', 'UNRESOLVED');--> statement-breakpoint
CREATE INDEX "refresh_schedule_due_idx" ON "channel_publication"."refresh_schedule" ("next_due_at");--> statement-breakpoint
CREATE UNIQUE INDEX "revision_artifact_primary_uk" ON "channel_publication"."revision_artifact" ("tenant_id","revision_id") WHERE "is_primary";--> statement-breakpoint
CREATE INDEX "source_evidence_attempt_idx" ON "channel_publication"."source_evidence" ("tenant_id","attempt_id");--> statement-breakpoint
ALTER TABLE "channel_publication"."artifact_chunk" ADD CONSTRAINT "artifact_chunk_artifact_fk" FOREIGN KEY ("tenant_id","artifact_id","revision_id","target_id") REFERENCES "channel_publication"."revision_artifact"("tenant_id","id","revision_id","target_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."configuration_entry" ADD CONSTRAINT "configuration_entry_introduced_fk" FOREIGN KEY ("tenant_id","target_id","introduced_version") REFERENCES "channel_publication"."configuration_version"("tenant_id","target_id","version") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."configuration_entry" ADD CONSTRAINT "configuration_entry_retired_fk" FOREIGN KEY ("tenant_id","target_id","retired_version") REFERENCES "channel_publication"."configuration_version"("tenant_id","target_id","version") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."configuration_version" ADD CONSTRAINT "configuration_version_target_fk" FOREIGN KEY ("tenant_id","target_id") REFERENCES "channel_publication"."publication_target"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."context_evidence" ADD CONSTRAINT "context_evidence_target_fk" FOREIGN KEY ("tenant_id","target_id") REFERENCES "channel_publication"."publication_target"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."generation_attempt" ADD CONSTRAINT "generation_attempt_target_fk" FOREIGN KEY ("tenant_id","target_id") REFERENCES "channel_publication"."publication_target"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."intent_event" ADD CONSTRAINT "intent_event_target_fk" FOREIGN KEY ("tenant_id","target_id") REFERENCES "channel_publication"."publication_target"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."invalidation" ADD CONSTRAINT "invalidation_target_fk" FOREIGN KEY ("tenant_id","target_id") REFERENCES "channel_publication"."publication_target"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."issuance" ADD CONSTRAINT "issuance_revision_fk" FOREIGN KEY ("tenant_id","revision_id","target_id") REFERENCES "channel_publication"."publication_revision"("tenant_id","id","target_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."issuance" ADD CONSTRAINT "issuance_previous_fk" FOREIGN KEY ("tenant_id","previous_revision_id","target_id") REFERENCES "channel_publication"."publication_revision"("tenant_id","id","target_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."publication_item" ADD CONSTRAINT "publication_item_target_fk" FOREIGN KEY ("tenant_id","target_id") REFERENCES "channel_publication"."publication_target"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."publication_revision" ADD CONSTRAINT "publication_revision_attempt_fk" FOREIGN KEY ("tenant_id","attempt_id","target_id","generation_sequence","activation_epoch","configuration_version","invalidation_sequence_seen") REFERENCES "channel_publication"."generation_attempt"("tenant_id","id","target_id","generation_sequence","activation_epoch","configuration_version","invalidation_sequence_seen") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."publication_revision" ADD CONSTRAINT "publication_revision_completeness_fk" FOREIGN KEY ("tenant_id","completeness_evidence_id","completeness_state") REFERENCES "channel_publication"."source_evidence"("tenant_id","id","completeness") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."published_revision" ADD CONSTRAINT "published_revision_issuance_fk" FOREIGN KEY ("tenant_id","issuance_id","target_id","revision_id") REFERENCES "channel_publication"."issuance"("tenant_id","id","target_id","revision_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."recipient_acknowledgement" ADD CONSTRAINT "recipient_acknowledgement_revision_fk" FOREIGN KEY ("tenant_id","revision_id","target_id") REFERENCES "channel_publication"."publication_revision"("tenant_id","id","target_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."recipient_offer_key" ADD CONSTRAINT "recipient_offer_key_item_fk" FOREIGN KEY ("tenant_id","item_id","target_id") REFERENCES "channel_publication"."publication_item"("tenant_id","id","target_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."recipient_registration_claim" ADD CONSTRAINT "recipient_registration_claim_target_fk" FOREIGN KEY ("tenant_id","target_id","output") REFERENCES "channel_publication"."publication_target"("tenant_id","id","output") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."refresh_intent" ADD CONSTRAINT "refresh_intent_target_fk" FOREIGN KEY ("tenant_id","target_id") REFERENCES "channel_publication"."publication_target"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."refresh_intent" ADD CONSTRAINT "refresh_intent_attempt_fk" FOREIGN KEY ("tenant_id","satisfied_by_attempt_id") REFERENCES "channel_publication"."generation_attempt"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."refresh_schedule" ADD CONSTRAINT "refresh_schedule_target_fk" FOREIGN KEY ("tenant_id","target_id") REFERENCES "channel_publication"."publication_target"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."revision_artifact" ADD CONSTRAINT "revision_artifact_revision_fk" FOREIGN KEY ("tenant_id","revision_id","target_id") REFERENCES "channel_publication"."publication_revision"("tenant_id","id","target_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."revision_evidence" ADD CONSTRAINT "revision_evidence_revision_fk" FOREIGN KEY ("tenant_id","revision_id") REFERENCES "channel_publication"."publication_revision"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."revision_evidence" ADD CONSTRAINT "revision_evidence_evidence_fk" FOREIGN KEY ("tenant_id","evidence_id") REFERENCES "channel_publication"."source_evidence"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."source_evidence" ADD CONSTRAINT "source_evidence_attempt_fk" FOREIGN KEY ("tenant_id","attempt_id") REFERENCES "channel_publication"."generation_attempt"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."withdrawal_path_effect" ADD CONSTRAINT "withdrawal_path_effect_withdrawal_fk" FOREIGN KEY ("tenant_id","withdrawal_id") REFERENCES "channel_publication"."withdrawal"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "channel_publication"."withdrawal" ADD CONSTRAINT "withdrawal_target_fk" FOREIGN KEY ("tenant_id","target_id") REFERENCES "channel_publication"."publication_target"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "artifact_chunk_tenant_select" ON "channel_publication"."artifact_chunk" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."artifact_chunk"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "artifact_chunk_tenant_insert" ON "channel_publication"."artifact_chunk" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."artifact_chunk"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "artifact_chunk_tenant_update" ON "channel_publication"."artifact_chunk" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."artifact_chunk"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."artifact_chunk"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "artifact_chunk_tenant_delete" ON "channel_publication"."artifact_chunk" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."artifact_chunk"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "change_signal_tenant_select" ON "channel_publication"."change_signal" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."change_signal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "change_signal_tenant_insert" ON "channel_publication"."change_signal" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."change_signal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "change_signal_tenant_update" ON "channel_publication"."change_signal" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."change_signal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."change_signal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "change_signal_tenant_delete" ON "channel_publication"."change_signal" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."change_signal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_entry_tenant_select" ON "channel_publication"."configuration_entry" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."configuration_entry"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_entry_tenant_insert" ON "channel_publication"."configuration_entry" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."configuration_entry"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_entry_tenant_update" ON "channel_publication"."configuration_entry" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."configuration_entry"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."configuration_entry"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_entry_tenant_delete" ON "channel_publication"."configuration_entry" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."configuration_entry"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_version_tenant_select" ON "channel_publication"."configuration_version" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."configuration_version"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_version_tenant_insert" ON "channel_publication"."configuration_version" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."configuration_version"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_version_tenant_update" ON "channel_publication"."configuration_version" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."configuration_version"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."configuration_version"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_version_tenant_delete" ON "channel_publication"."configuration_version" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."configuration_version"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "context_evidence_tenant_select" ON "channel_publication"."context_evidence" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."context_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "context_evidence_tenant_insert" ON "channel_publication"."context_evidence" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."context_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "context_evidence_tenant_update" ON "channel_publication"."context_evidence" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."context_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."context_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "context_evidence_tenant_delete" ON "channel_publication"."context_evidence" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."context_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "generation_attempt_tenant_select" ON "channel_publication"."generation_attempt" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."generation_attempt"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "generation_attempt_tenant_insert" ON "channel_publication"."generation_attempt" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."generation_attempt"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "generation_attempt_tenant_update" ON "channel_publication"."generation_attempt" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."generation_attempt"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."generation_attempt"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "generation_attempt_tenant_delete" ON "channel_publication"."generation_attempt" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."generation_attempt"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "intent_event_tenant_select" ON "channel_publication"."intent_event" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."intent_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "intent_event_tenant_insert" ON "channel_publication"."intent_event" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."intent_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "intent_event_tenant_update" ON "channel_publication"."intent_event" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."intent_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."intent_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "intent_event_tenant_delete" ON "channel_publication"."intent_event" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."intent_event"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invalidation_tenant_select" ON "channel_publication"."invalidation" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."invalidation"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invalidation_tenant_insert" ON "channel_publication"."invalidation" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."invalidation"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invalidation_tenant_update" ON "channel_publication"."invalidation" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."invalidation"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."invalidation"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invalidation_tenant_delete" ON "channel_publication"."invalidation" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."invalidation"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "issuance_tenant_select" ON "channel_publication"."issuance" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."issuance"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "issuance_tenant_insert" ON "channel_publication"."issuance" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."issuance"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "issuance_tenant_update" ON "channel_publication"."issuance" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."issuance"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."issuance"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "issuance_tenant_delete" ON "channel_publication"."issuance" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."issuance"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "owner_position_tenant_select" ON "channel_publication"."owner_position" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."owner_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "owner_position_tenant_insert" ON "channel_publication"."owner_position" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."owner_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "owner_position_tenant_update" ON "channel_publication"."owner_position" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."owner_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."owner_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "owner_position_tenant_delete" ON "channel_publication"."owner_position" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."owner_position"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_item_tenant_select" ON "channel_publication"."publication_item" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."publication_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_item_tenant_insert" ON "channel_publication"."publication_item" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."publication_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_item_tenant_update" ON "channel_publication"."publication_item" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."publication_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."publication_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_item_tenant_delete" ON "channel_publication"."publication_item" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."publication_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_revision_tenant_select" ON "channel_publication"."publication_revision" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."publication_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_revision_tenant_insert" ON "channel_publication"."publication_revision" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."publication_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_revision_tenant_update" ON "channel_publication"."publication_revision" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."publication_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."publication_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_revision_tenant_delete" ON "channel_publication"."publication_revision" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."publication_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_target_tenant_select" ON "channel_publication"."publication_target" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."publication_target"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_target_tenant_insert" ON "channel_publication"."publication_target" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."publication_target"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_target_tenant_update" ON "channel_publication"."publication_target" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."publication_target"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."publication_target"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "publication_target_tenant_delete" ON "channel_publication"."publication_target" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."publication_target"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "published_revision_tenant_select" ON "channel_publication"."published_revision" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."published_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "published_revision_tenant_insert" ON "channel_publication"."published_revision" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."published_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "published_revision_tenant_update" ON "channel_publication"."published_revision" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."published_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."published_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "published_revision_tenant_delete" ON "channel_publication"."published_revision" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."published_revision"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_acknowledgement_tenant_select" ON "channel_publication"."recipient_acknowledgement" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."recipient_acknowledgement"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_acknowledgement_tenant_insert" ON "channel_publication"."recipient_acknowledgement" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."recipient_acknowledgement"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_acknowledgement_tenant_update" ON "channel_publication"."recipient_acknowledgement" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."recipient_acknowledgement"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."recipient_acknowledgement"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_acknowledgement_tenant_delete" ON "channel_publication"."recipient_acknowledgement" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."recipient_acknowledgement"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_offer_key_tenant_select" ON "channel_publication"."recipient_offer_key" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."recipient_offer_key"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_offer_key_tenant_insert" ON "channel_publication"."recipient_offer_key" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."recipient_offer_key"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_offer_key_tenant_update" ON "channel_publication"."recipient_offer_key" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."recipient_offer_key"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."recipient_offer_key"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_offer_key_tenant_delete" ON "channel_publication"."recipient_offer_key" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."recipient_offer_key"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_registration_claim_tenant_select" ON "channel_publication"."recipient_registration_claim" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."recipient_registration_claim"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_registration_claim_tenant_insert" ON "channel_publication"."recipient_registration_claim" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."recipient_registration_claim"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_registration_claim_tenant_update" ON "channel_publication"."recipient_registration_claim" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."recipient_registration_claim"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."recipient_registration_claim"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recipient_registration_claim_tenant_delete" ON "channel_publication"."recipient_registration_claim" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."recipient_registration_claim"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "refresh_intent_tenant_select" ON "channel_publication"."refresh_intent" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."refresh_intent"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "refresh_intent_tenant_insert" ON "channel_publication"."refresh_intent" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."refresh_intent"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "refresh_intent_tenant_update" ON "channel_publication"."refresh_intent" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."refresh_intent"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."refresh_intent"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "refresh_intent_tenant_delete" ON "channel_publication"."refresh_intent" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."refresh_intent"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "refresh_schedule_tenant_select" ON "channel_publication"."refresh_schedule" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."refresh_schedule"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "refresh_schedule_tenant_insert" ON "channel_publication"."refresh_schedule" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."refresh_schedule"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "refresh_schedule_tenant_update" ON "channel_publication"."refresh_schedule" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."refresh_schedule"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."refresh_schedule"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "refresh_schedule_tenant_delete" ON "channel_publication"."refresh_schedule" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."refresh_schedule"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "revision_artifact_tenant_select" ON "channel_publication"."revision_artifact" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."revision_artifact"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "revision_artifact_tenant_insert" ON "channel_publication"."revision_artifact" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."revision_artifact"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "revision_artifact_tenant_update" ON "channel_publication"."revision_artifact" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."revision_artifact"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."revision_artifact"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "revision_artifact_tenant_delete" ON "channel_publication"."revision_artifact" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."revision_artifact"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "revision_evidence_tenant_select" ON "channel_publication"."revision_evidence" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."revision_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "revision_evidence_tenant_insert" ON "channel_publication"."revision_evidence" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."revision_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "revision_evidence_tenant_update" ON "channel_publication"."revision_evidence" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."revision_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."revision_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "revision_evidence_tenant_delete" ON "channel_publication"."revision_evidence" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."revision_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "source_evidence_tenant_select" ON "channel_publication"."source_evidence" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."source_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "source_evidence_tenant_insert" ON "channel_publication"."source_evidence" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."source_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "source_evidence_tenant_update" ON "channel_publication"."source_evidence" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."source_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."source_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "source_evidence_tenant_delete" ON "channel_publication"."source_evidence" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."source_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "withdrawal_path_effect_tenant_select" ON "channel_publication"."withdrawal_path_effect" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."withdrawal_path_effect"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "withdrawal_path_effect_tenant_insert" ON "channel_publication"."withdrawal_path_effect" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."withdrawal_path_effect"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "withdrawal_path_effect_tenant_update" ON "channel_publication"."withdrawal_path_effect" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."withdrawal_path_effect"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."withdrawal_path_effect"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "withdrawal_path_effect_tenant_delete" ON "channel_publication"."withdrawal_path_effect" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."withdrawal_path_effect"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "withdrawal_tenant_select" ON "channel_publication"."withdrawal" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."withdrawal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "withdrawal_tenant_insert" ON "channel_publication"."withdrawal" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."withdrawal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "withdrawal_tenant_update" ON "channel_publication"."withdrawal" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."withdrawal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."withdrawal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "withdrawal_tenant_delete" ON "channel_publication"."withdrawal" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."withdrawal"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);