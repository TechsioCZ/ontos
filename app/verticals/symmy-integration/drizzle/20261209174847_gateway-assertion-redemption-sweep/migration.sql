-- The Symmy receiver sweeps its expired gateway assertion nonces directly: the generated redemption runtime deletes
-- bounded batches whose retention has passed, so the shared runtime login holds DELETE on the ledger.
GRANT DELETE ON TABLE "symmy_integration"."gateway_assertion_redemptions" TO "ontos_runtime";
