-- Drizzle runs missing names in one transaction. If Demo already ran 20261222120000, main's
-- 20261220210000 CREATE needs the same input signature. Keep the deployed reader, OID and grants.
DO $$
BEGIN
  IF to_regprocedure('symmy_integration.preserved_symmy_job_staff_facts(uuid,uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected preserved Symmy staff reader';
  END IF;
  IF pg_catalog.pg_get_function_result(to_regprocedure('symmy_integration.read_symmy_job_staff_facts(uuid,uuid)'))
      = 'TABLE(facts jsonb, state text)' THEN
    ALTER FUNCTION symmy_integration.read_symmy_job_staff_facts(uuid, uuid)
      RENAME TO preserved_symmy_job_staff_facts;
  END IF;
END;
$$;
