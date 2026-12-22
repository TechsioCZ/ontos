-- Never relocate an existing extension or alter owner/RLS/role grants.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm' AND n.nspname <> 'public'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'pg_trgm must already reside in public';
  END IF;
END
$$;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
    JOIN pg_catalog.pg_depend d ON d.refclassid = 'pg_catalog.pg_extension'::regclass
      AND d.refobjid = e.oid AND d.deptype = 'e'
    JOIN pg_catalog.pg_opclass c ON d.classid = 'pg_catalog.pg_opclass'::regclass AND d.objid = c.oid
    JOIN pg_catalog.pg_am a ON a.oid = c.opcmethod
    WHERE e.extname = 'pg_trgm' AND n.nspname = 'public'
      AND c.opcnamespace = n.oid AND c.opcname = 'gin_trgm_ops'
      AND c.opcintype = 'pg_catalog.text'::regtype AND a.amname = 'gin'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'public.pg_trgm GIN text operator class is incompatible';
  END IF;
END
$$;--> statement-breakpoint
-- Search expression functions shared by the customer-list queries and their trigram indexes. Folding matches the
-- UI/read normalization: NFD diacritic stripping and lower-casing for every Latin letter that decomposes to ASCII.
CREATE OR REPLACE FUNCTION party.fold_search_text(p_value text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT translate(lower(coalesce(p_value, '')), 'ABCDEFGHIJKLMNOPQRSTUVWXYZÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝàáâãäåçèéêëìíîïñòóôõöùúûüýÿĀāĂăĄąĆćĈĉĊċČčĎďĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĨĩĪīĬĭĮįİĴĵĶķĹĺĻļĽľŃńŅņŇňŌōŎŏŐőŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžƠơƯưǍǎǏǐǑǒǓǔǕǖǗǘǙǚǛǜǞǟǠǡǦǧǨǩǪǫǬǭǰǴǵǸǹǺǻȀȁȂȃȄȅȆȇȈȉȊȋȌȍȎȏȐȑȒȓȔȕȖȗȘșȚțȞȟȦȧȨȩȪȫȬȭȮȯȰȱȲȳḀḁḂḃḄḅḆḇḈḉḊḋḌḍḎḏḐḑḒḓḔḕḖḗḘḙḚḛḜḝḞḟḠḡḢḣḤḥḦḧḨḩḪḫḬḭḮḯḰḱḲḳḴḵḶḷḸḹḺḻḼḽḾḿṀṁṂṃṄṅṆṇṈṉṊṋṌṍṎṏṐṑṒṓṔṕṖṗṘṙṚṛṜṝṞṟṠṡṢṣṤṥṦṧṨṩṪṫṬṭṮṯṰṱṲṳṴṵṶṷṸṹṺṻṼṽṾṿẀẁẂẃẄẅẆẇẈẉẊẋẌẍẎẏẐẑẒẓẔẕẖẗẘẙẠạẢảẤấẦầẨẩẪẫẬậẮắẰằẲẳẴẵẶặẸẹẺẻẼẽẾếỀềỂểỄễỆệỈỉỊịỌọỎỏỐốỒồỔổỖỗỘộỚớỜờỞởỠỡỢợỤụỦủỨứỪừỬửỮữỰựỲỳỴỵỶỷỸỹ', 'abcdefghijklmnopqrstuvwxyzaaaaaaceeeeiiiinooooouuuuyaaaaaaceeeeiiiinooooouuuuyyaaaaaaccccccccddeeeeeeeeeegggggggghhiiiiiiiiijjkkllllllnnnnnnoooooorrrrrrssssssssttttuuuuuuuuuuuuwwyyyzzzzzzoouuaaiioouuuuuuuuuuaaaaggkkoooojggnnaaaaaaeeeeiiiioooorrrruuuusstthhaaeeooooooooyyaabbbbbbccddddddddddeeeeeeeeeeffgghhhhhhhhhhiiiikkkkkkllllllllmmmmmmnnnnnnnnoooooooopppprrrrrrrrssssssssssttttttttuuuuuuuuuuvvvvwwwwwwwwwwxxxxyyzzzzzzhtwyaaaaaaaaaaaaaaaaaaaaaaaaeeeeeeeeeeeeeeeeiiiioooooooooooooooooooooooouuuuuuuuuuuuuuyyyyyyyy');
$$;
--> statement-breakpoint
-- Digits of a phone value without the Czech country prefix, so a 9-digit national number matches `+420`/`00420`.
CREATE OR REPLACE FUNCTION party.phone_search_digits(p_value text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN d ~ '^(00)?420[0-9]{9}$' THEN right(d, 9) ELSE d END
  FROM (SELECT regexp_replace(coalesce(p_value, ''), '[^0-9]', '', 'g') AS d) s;
$$;
--> statement-breakpoint
CREATE INDEX "party_parties_display_name_trgm_idx" ON "party"."parties" USING gin (party.fold_search_text("current_display_name") public.gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "party_official_identifiers_value_trgm_idx" ON "party"."party_official_identifiers" USING gin (party.fold_search_text("normalized_value") public.gin_trgm_ops) WHERE "state" = 'ACTIVE' and "is_current";--> statement-breakpoint
CREATE INDEX "party_contact_points_display_value_trgm_idx" ON "party"."party_contact_points" USING gin (party.fold_search_text("display_value") public.gin_trgm_ops) WHERE "state" = 'ACTIVE' and "is_current" and "privacy_classification" <> 'PERSONAL';--> statement-breakpoint
CREATE INDEX "party_contact_points_city_trgm_idx" ON "party"."party_contact_points" USING gin (party.fold_search_text("city") public.gin_trgm_ops) WHERE "state" = 'ACTIVE' and "is_current" and "privacy_classification" <> 'PERSONAL';--> statement-breakpoint
CREATE INDEX "party_contact_points_phone_trgm_idx" ON "party"."party_contact_points" USING gin (party.phone_search_digits("display_value") public.gin_trgm_ops) WHERE "state" = 'ACTIVE' and "is_current" and "privacy_classification" <> 'PERSONAL' and "contact_point_type" = 'PHONE';--> statement-breakpoint
CREATE INDEX "party_counterparties_scope_created_idx" ON "party"."counterparties" ("tenant_id","legal_entity_id","created_at","counterparty_id");--> statement-breakpoint
CREATE INDEX "party_counterparty_role_periods_active_lookup_idx" ON "party"."counterparty_role_periods" ("tenant_id","legal_entity_id","counterparty_id","role_type") WHERE "state" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "party_official_identifiers_current_value_idx" ON "party"."party_official_identifiers" ("tenant_id","identifier_type_key","normalized_value") WHERE "state" = 'ACTIVE' and "is_current";
