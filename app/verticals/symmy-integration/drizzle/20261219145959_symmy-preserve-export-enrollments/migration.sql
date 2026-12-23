-- Three historical selector checks from main predate Demo's company-only customer export. Drizzle applies
-- all pending migrations in one transaction. Hold the route table until the combined selector is in place;
-- keep the original ids and all FK references. No temporary enrollment can admit requests.
LOCK TABLE symmy_integration.job_routes IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TEMP TABLE symmy_export_enrollments ON COMMIT DROP AS
SELECT tenant_id, route_id, active FROM symmy_integration.job_routes WHERE route_key = 'adminCustomerExport';
--> statement-breakpoint
UPDATE symmy_integration.job_routes
SET active = false, route_key = 'adminCustomers'
WHERE route_key = 'adminCustomerExport';
