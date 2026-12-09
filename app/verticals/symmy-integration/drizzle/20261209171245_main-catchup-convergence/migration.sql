-- Convergence of the demo/sales-crm and main migration histories (main catch-up, Effect 4.1.4).
-- Main's 20261127230734_membership-source-orders recreates publish_route_execution_gate with CREATE OR REPLACE, which
-- resets the SECURITY DEFINER and row_security attributes demo gave it in 20261126101057_symmy-runtime-route-data and
-- 20261126131621_symmy-route-trigger-row-security. Restore both on main's body so runtime-role route writes keep
-- publishing the execution gate. Fresh databases (name order) and deployed ones (main's folder applied late) converge.
ALTER FUNCTION symmy_integration.publish_route_execution_gate() SECURITY DEFINER;
--> statement-breakpoint
ALTER FUNCTION symmy_integration.publish_route_execution_gate() SET row_security = on;
