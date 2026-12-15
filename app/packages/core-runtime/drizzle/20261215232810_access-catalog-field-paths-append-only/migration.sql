CREATE TRIGGER core_access_catalog_field_paths_append_only
BEFORE UPDATE OR DELETE ON core.access_catalog_field_paths
FOR EACH ROW EXECUTE FUNCTION core.reject_access_append_only_change();
--> statement-breakpoint
CREATE TRIGGER core_access_catalog_field_paths_no_truncate
BEFORE TRUNCATE ON core.access_catalog_field_paths
FOR EACH STATEMENT EXECUTE FUNCTION core.reject_access_append_only_change();
