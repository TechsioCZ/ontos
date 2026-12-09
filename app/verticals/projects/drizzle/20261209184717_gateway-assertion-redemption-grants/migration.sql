-- The redemption ledger is not tenant data: the runtime login records and confirms each one-use gateway assertion
-- (issuer, audience, jti) and deletes expired nonces; no other role reaches it.
REVOKE ALL ON TABLE "projects"."gateway_assertion_redemptions" FROM PUBLIC, "ontos_runtime";--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "projects"."gateway_assertion_redemptions" TO "ontos_runtime";
