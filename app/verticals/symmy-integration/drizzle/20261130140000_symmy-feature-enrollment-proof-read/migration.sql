-- The governed operation-only feature change corroborates its locked current route against the append-only journal.
-- Reuse the existing tenant SELECT RLS policy; do not expose audit identities, operator reasons or session users,
-- and do not grant table-wide SELECT or any additional mutation privilege.
GRANT SELECT (change, change_token, legal_entity_id, route_id, route_key, route_revision, tenant_id)
ON TABLE symmy_integration.route_enrollment_records TO ontos_runtime;
