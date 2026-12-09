-- A Portal account creation whose answer was lost is settled by a read-only observation of the account its invocation
-- correlated (OD-4). It is no unknown effect: the account either exists or not, and one that exists waits only for its
-- user to verify the address. The continuation now records that wait as a parked owner decision
-- (FAILED owner_reconciliation_required), which never holds a release publication. Operations left INDETERMINATE by
-- earlier releases, lease-free on a lease-free Attempt parked for reconciliation, take that same parked shape here; the
-- next reconciliation (when the user returns or after verification) records what the account then is.
-- Only work admitted under the composition that is current now can change; anything else is left exactly as it is.
ALTER TABLE "commerce_customer_context"."portal_enrollment_attempts" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."portal_enrollment_owner_operations" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
UPDATE "commerce_customer_context"."portal_enrollment_owner_operations" AS operation
   SET status = 'FAILED',
       failure_code = 'owner_reconciliation_required',
       failure_reason = 'The portal account creation is settled by observing its account; it waits for that observation',
       outcome_code = 'provider_account_reconciliation_pending',
       revision = operation.revision + 1,
       updated_at = clock_timestamp()
  FROM "commerce_customer_context"."portal_enrollment_attempts" AS attempt,
       "core"."application_composition_authority" AS authority
 WHERE attempt.tenant_id = operation.tenant_id
   AND attempt.portal_enrollment_attempt_id = operation.portal_enrollment_attempt_id
   AND authority.authority_key = 'active'
   AND authority.phase IN ('active', 'draining')
   AND authority.valid_until > clock_timestamp()
   AND authority.revision = coalesce(attempt.continuation_composition_revision, attempt.composition_revision)
   AND attempt.state = 'RECONCILIATION_REQUIRED'
   AND attempt.lease_owner IS NULL AND attempt.lease_token IS NULL AND attempt.lease_expires_at IS NULL
   AND operation.owner_module_key = 'commerce.portal-auth'
   AND operation.transition_key = 'provider.account.create'
   AND operation.status = 'INDETERMINATE'
   AND operation.completed_at IS NOT NULL
   AND operation.lease_owner IS NULL AND operation.lease_token IS NULL AND operation.lease_expires_at IS NULL;
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."portal_enrollment_owner_operations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."portal_enrollment_attempts" FORCE ROW LEVEL SECURITY;
