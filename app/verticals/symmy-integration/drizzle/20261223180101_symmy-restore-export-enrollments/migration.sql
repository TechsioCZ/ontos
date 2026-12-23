-- 20261223180100 has installed the union of the two selector sets. Never infer enrollment from an inactive
-- adminCustomers row: only restore the exact ids captured in this same migration transaction.
DO $$
DECLARE restored bigint;
BEGIN
  UPDATE symmy_integration.job_routes r
  SET route_key = 'adminCustomerExport', active = saved.active
  FROM pg_temp.symmy_export_enrollments saved
  WHERE r.tenant_id = saved.tenant_id AND r.route_id = saved.route_id
    AND r.route_key = 'adminCustomers' AND NOT r.active;
  GET DIAGNOSTICS restored = ROW_COUNT;
  IF restored <> (SELECT count(*) FROM pg_temp.symmy_export_enrollments) THEN
    RAISE EXCEPTION 'A Symmy export enrollment changed during selector convergence';
  END IF;
END $$;
