CREATE TABLE "commerce_search"."discovery_group_units" (
	"analyzer_identity" text NOT NULL,
	"build" jsonb,
	"core_active_revision" bigint,
	"core_invalidation_revision" bigint,
	"covered_at" timestamp with time zone,
	"covered_position" bigint,
	"group_kind" text NOT NULL,
	"incarnation" text,
	"language_tag" text NOT NULL,
	"next_edge" timestamp with time zone,
	"profile" jsonb NOT NULL,
	"profile_fingerprint" text NOT NULL,
	"selling_legal_entity_id" uuid NOT NULL,
	"skipped_count" integer DEFAULT 0 NOT NULL,
	"state" text NOT NULL,
	"storefront_app_id" text NOT NULL,
	"tenant_id" uuid,
	"unit_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commerce_search_discovery_group_units_pk" PRIMARY KEY("tenant_id","unit_id"),
	CONSTRAINT "commerce_search_discovery_group_units_group_ck" CHECK ("group_kind" in ('CATEGORIES', 'CONTENT')),
	CONSTRAINT "commerce_search_discovery_group_units_state_ck" CHECK ("state" in ('REQUESTED', 'SERVING', 'RETIRED')),
	CONSTRAINT "commerce_search_discovery_group_units_skipped_ck" CHECK ("skipped_count" >= 0),
	CONSTRAINT "commerce_search_discovery_group_units_serving_ck" CHECK ("state" <> 'SERVING' or (
        "core_active_revision" is not null and "core_active_revision" >= 0
        and "core_invalidation_revision" is not null and "core_invalidation_revision" >= 0
        and "covered_position" is not null and "covered_position" >= 0 and "covered_at" is not null
      )),
	CONSTRAINT "commerce_search_discovery_group_units_storefront_ck" CHECK ("storefront_app_id" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("storefront_app_id") <= 100),
	CONSTRAINT "commerce_search_discovery_group_units_language_ck" CHECK (length("language_tag") between 2 and 35 and "language_tag" = btrim("language_tag", U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff'))
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_group_units" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" ADD COLUMN "category_unit_id" uuid;--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" ADD COLUMN "content_unit_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "commerce_search_discovery_group_units_non_retired_uk" ON "commerce_search"."discovery_group_units" ("tenant_id","selling_legal_entity_id","storefront_app_id","language_tag","group_kind","profile_fingerprint") WHERE "state" <> 'RETIRED';--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" ADD CONSTRAINT "commerce_search_discovery_slices_category_unit_fk" FOREIGN KEY ("tenant_id","category_unit_id") REFERENCES "commerce_search"."discovery_group_units"("tenant_id","unit_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" ADD CONSTRAINT "commerce_search_discovery_slices_content_unit_fk" FOREIGN KEY ("tenant_id","content_unit_id") REFERENCES "commerce_search"."discovery_group_units"("tenant_id","unit_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "commerce_search_discovery_group_units_seller_select" ON "commerce_search"."discovery_group_units" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."discovery_group_units"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_search"."discovery_group_units"."selling_legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_group_units" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."discovery_group_units" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "commerce_search"."discovery_group_units" TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_group_units(uuid, uuid)
RETURNS TABLE (unit jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT jsonb_build_object(
      'analyzerIdentity', u.analyzer_identity, 'build', u.build,
      'coreActiveRevision', u.core_active_revision::text, 'coreInvalidationRevision', u.core_invalidation_revision::text,
      'coveredAtMs', floor(extract(epoch FROM u.covered_at) * 1000)::bigint::text, 'coveredPosition', u.covered_position::text,
      'groupKind', u.group_kind, 'incarnation', u.incarnation, 'languageTag', u.language_tag,
      'nextEdgeMs', floor(extract(epoch FROM u.next_edge) * 1000)::bigint::text, 'profile', u.profile, 'profileFingerprint', u.profile_fingerprint,
      'skippedCount', u.skipped_count, 'state', u.state, 'storefrontAppId', u.storefront_app_id, 'unitId', u.unit_id
    )
    FROM commerce_search.discovery_group_units u
    WHERE u.tenant_id = $1 AND u.selling_legal_entity_id = $2 AND u.state <> 'RETIRED'
    ORDER BY u.unit_id;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_group_units(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_group_units(uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_request_group_unit(uuid, uuid, text, uuid, text, text, text, text, jsonb, text)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    INSERT INTO commerce_search.discovery_group_units (
      tenant_id, selling_legal_entity_id, unit_id, storefront_app_id, language_tag, group_kind, profile_fingerprint,
      profile, analyzer_identity, state, build
    )
    SELECT $1, $2, $4, $5, $6, $7, $8, $9, $10, 'REQUESTED', '{}'::jsonb
    WHERE NOT EXISTS (SELECT 1 FROM commerce_search.discovery_group_units u WHERE u.tenant_id = $1 AND u.selling_legal_entity_id = $2 AND u.storefront_app_id = $5 AND u.language_tag = $6
        AND u.group_kind = $7 AND u.profile_fingerprint = $8 AND u.state <> 'RETIRED')
    ON CONFLICT DO NOTHING
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_request_group_unit(uuid, uuid, text, uuid, text, text, text, text, jsonb, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_request_group_unit(uuid, uuid, text, uuid, text, text, text, text, jsonb, text) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_record_group_build(uuid, uuid, text, uuid, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.discovery_group_units u SET build = $5, updated_at = statement_timestamp()
    WHERE u.tenant_id = $1 AND u.selling_legal_entity_id = $2 AND u.unit_id = $4 AND u.state <> 'RETIRED'
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_record_group_build(uuid, uuid, text, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_record_group_build(uuid, uuid, text, uuid, jsonb) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_serve_group_unit(uuid, uuid, text, uuid, bigint, bigint, bigint, timestamptz, timestamptz, text, integer)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.discovery_group_units u
    SET state = 'SERVING', build = NULL, core_active_revision = $5, core_invalidation_revision = $6,
        covered_position = $7, covered_at = $8, next_edge = $9, incarnation = $10, skipped_count = $11,
        updated_at = statement_timestamp()
    WHERE u.tenant_id = $1 AND u.selling_legal_entity_id = $2 AND u.unit_id = $4 AND u.state <> 'RETIRED' AND u.build IS NOT NULL AND $11 >= 0
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_serve_group_unit(uuid, uuid, text, uuid, bigint, bigint, bigint, timestamptz, timestamptz, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_serve_group_unit(uuid, uuid, text, uuid, bigint, bigint, bigint, timestamptz, timestamptz, text, integer) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_record_group_catch_up(uuid, uuid, text, uuid, bigint, bigint, bigint, timestamptz, timestamptz, integer)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.discovery_group_units u
    SET core_active_revision = $5, core_invalidation_revision = $6, covered_position = $7,
        covered_at = greatest(u.covered_at, $8), next_edge = $9, skipped_count = u.skipped_count + $10,
        updated_at = statement_timestamp()
    WHERE u.tenant_id = $1 AND u.selling_legal_entity_id = $2 AND u.unit_id = $4 AND u.state = 'SERVING' AND u.build IS NULL AND $7 >= u.covered_position AND $10 >= 0
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_record_group_catch_up(uuid, uuid, text, uuid, bigint, bigint, bigint, timestamptz, timestamptz, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_record_group_catch_up(uuid, uuid, text, uuid, bigint, bigint, bigint, timestamptz, timestamptz, integer) TO ontos_runtime;
