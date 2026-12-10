-- The demo's owner projection rows were stored in the v2 payload format of its former OntOS Search. The shared Core
-- Search foundation reads only its own format; these derived rows are retired and rebuilt by their owners.
DELETE FROM "core"."search_index_entries" WHERE "facets_json"->>'schemaVersion' IS DISTINCT FROM '1';
