ALTER TABLE "symmy_integration"."job_effects" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "symmy_job_effects_recent_ix" ON "symmy_integration"."job_effects" ("tenant_id","settled_at") WHERE "settled_at" is not null;--> statement-breakpoint
CREATE FUNCTION symmy_integration.stamp_effect_settlement() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  NEW.settled_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.stamp_effect_settlement() FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER symmy_effect_settlement BEFORE UPDATE OF state ON symmy_integration.job_effects
FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state = 'settled')
EXECUTE FUNCTION symmy_integration.stamp_effect_settlement();
