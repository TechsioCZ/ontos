-- A source correction moves a Price Group to another classification meaning and keeps the group's stable
-- fingerprint, which its definitions and fences bind to. Meaning is unique by `canonical_meaning` alone, so the
-- meaning the correction left is free again for another Price Group.
ALTER TABLE "price_group_catalog"."price_groups" DROP CONSTRAINT "price_group_catalog_groups_scope_meaning_uk";
--> statement-breakpoint
-- The correction no longer refuses that freed meaning because another group started with it.
DO $migration$
DECLARE
  v_definition text;
  v_old constant text :=
    '(other.canonical_meaning = v_canonical_meaning OR other.meaning_fingerprint = v_requested_fingerprint)';
  v_new constant text := 'other.canonical_meaning = v_canonical_meaning';
  v_match_at integer;
BEGIN
  SELECT pg_catalog.pg_get_functiondef(
           'price_group_catalog.create_definition_revision_with_continuity(uuid,jsonb)'::pg_catalog.regprocedure
         )
    INTO v_definition;

  v_match_at := pg_catalog.strpos(v_definition, v_old);
  IF v_match_at = 0
    OR pg_catalog.strpos(pg_catalog.substr(v_definition, v_match_at + pg_catalog.length(v_old)), v_old) > 0
  THEN
    RAISE EXCEPTION 'Price Group correction routine does not match the expected deployed contract'
      USING ERRCODE = '55000';
  END IF;

  EXECUTE pg_catalog.replace(v_definition, v_old, v_new);
END;
$migration$;
