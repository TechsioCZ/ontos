-- Read-only DEV diagnosis for `zerops-dev.yml` mode=inspect. Workflow logs are public: select identifiers,
-- states and timestamps only, never names, emails, addresses, digests, tokens or free text.
\pset pager off
\pset format aligned

select authority_key, revision, phase, durable_work_admission, valid_until
from core.application_composition_authority;

select owner_module_key, original_revision, work_id, created_at
from core.application_composition_durable_work
order by created_at, owner_module_key, work_id
limit 50;

select attempt.tenant_id, attempt.portal_enrollment_attempt_id, attempt.journey, attempt.subject_type, attempt.state,
  attempt.revision, left(attempt.composition_revision, 12) as composition,
  left(attempt.continuation_composition_revision, 12) as continuation,
  attempt.sweep_count, attempt.sweep_revision, left(attempt.sweep_composition_revision, 12) as sweep_composition,
  attempt.sweep_claimed_until, attempt.lease_owner is not null as leased, attempt.lease_expires_at,
  attempt.last_failure_code, attempt.created_at, attempt.updated_at
from commerce_customer_context.portal_enrollment_attempts attempt
where attempt.state not in ('COMPLETE', 'TERMINATED', 'FAILED')
order by attempt.created_at
limit 50;

select operation.tenant_id, operation.portal_enrollment_attempt_id, operation.owner_invocation_id,
  operation.owner_module_key, operation.transition_key, operation.status, operation.required,
  operation.failure_code, operation.outcome_code, operation.revision, operation.completed_at,
  operation.lease_owner is not null as leased, operation.lease_expires_at,
  operation.reconciliation_ref is not null as has_reconciliation_ref, operation.created_at, operation.updated_at
from commerce_customer_context.portal_enrollment_owner_operations operation
join commerce_customer_context.portal_enrollment_attempts attempt
  on attempt.tenant_id = operation.tenant_id
  and attempt.portal_enrollment_attempt_id = operation.portal_enrollment_attempt_id
where attempt.state not in ('COMPLETE', 'TERMINATED', 'FAILED')
order by operation.created_at
limit 100;

select tenant.tenant_id, tenant.slug
from core.tenants tenant
where tenant.tenant_id in (
  select attempt.tenant_id from commerce_customer_context.portal_enrollment_attempts attempt
  where attempt.state not in ('COMPLETE', 'TERMINATED', 'FAILED')
);
