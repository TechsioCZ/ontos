-- The generated redemption runtime names the (issuer, audience, jti) arbiter and sweeps expired nonces in bounded
-- batches, so the runtime login reads the arbiter and expiry columns and deletes expired rows.
GRANT SELECT ("audience", "expires_at", "issuer", "jti"), DELETE ON TABLE "commerce_cart"."gateway_assertion_redemptions" TO "ontos_runtime";
