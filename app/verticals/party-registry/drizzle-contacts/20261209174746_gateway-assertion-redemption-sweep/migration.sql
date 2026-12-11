-- The Party request role sweeps expired gateway assertion nonces only through this owner routine; it holds no DELETE
-- on the ledger. It removes at most batch_size nonces whose retention has passed on the database clock, oldest first,
-- and answers how many. Retention is clamped to the gateway clock skew (30 seconds), so a caller can never delete
-- evidence of an assertion that is still inside its accepted window. It replaces the earlier prune routine, which the
-- generated redemption runtime never called.
DROP FUNCTION "contacts"."prune_expired_gateway_assertion_redemptions"(timestamp with time zone);
--> statement-breakpoint
CREATE FUNCTION "contacts"."sweep_expired_gateway_assertion_redemptions"(
  retention_seconds double precision,
  batch_size integer
) RETURNS integer
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH expired AS (
    SELECT issuer, audience, jti FROM contacts.gateway_assertion_redemptions
    WHERE expires_at < statement_timestamp() - make_interval(secs => greatest(retention_seconds, 30))
    ORDER BY expires_at
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM contacts.gateway_assertion_redemptions AS redemption
    USING expired
    WHERE redemption.issuer = expired.issuer
      AND redemption.audience = expired.audience
      AND redemption.jti = expired.jti
    RETURNING 1
  )
  SELECT count(*)::integer FROM removed
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "contacts"."sweep_expired_gateway_assertion_redemptions"(double precision, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "contacts"."sweep_expired_gateway_assertion_redemptions"(double precision, integer) TO "party_registry_runtime";
