-- On fresh replay, Demo's 20261222120000 cannot CREATE OR REPLACE a different TABLE return type.
-- Retire only main's five-column reader, without CASCADE. On an existing Demo ledger the hot-path
-- migration will not run a second time, so restore the reader saved just before main's CREATE.
DO $$
BEGIN
  IF pg_catalog.pg_get_function_result(to_regprocedure('symmy_integration.read_symmy_job_staff_facts(uuid,uuid)'))
      IS DISTINCT FROM 'TABLE("legalEntityId" uuid, "partnerPrincipalId" uuid, "routeKey" text, status text, version double precision)' THEN
    RAISE EXCEPTION 'Unexpected Symmy staff reader result before convergence';
  END IF;
  DROP FUNCTION symmy_integration.read_symmy_job_staff_facts(uuid, uuid);
  IF to_regprocedure('symmy_integration.preserved_symmy_job_staff_facts(uuid,uuid)') IS NOT NULL THEN
    ALTER FUNCTION symmy_integration.preserved_symmy_job_staff_facts(uuid, uuid)
      RENAME TO read_symmy_job_staff_facts;
  END IF;
END;
$$;
