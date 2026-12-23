import { CreateCounterpartyPurchasingProfilePayloadSchema } from '@app/commerce-customer-context/actions/create-counterparty-purchasing-profile';
import { executeCreateCounterpartyPurchasingProfileWithAuthorization } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profile-action/client';
import { executeCustomerProfileReadWithAuthorization } from '@app/commerce-customer-context/api/customer-profile-read/client';
import { CounterpartyCustomerOnboardPayloadSchema, CreatePartyPayloadSchema } from '@app/party-registry/api';
import {
  counterpartyCustomerOnboardWithAuthorization,
  createPartyWithAuthorization,
  executeCounterpartyReadWithAuthorization,
} from '@app/party-registry/api/client';
import { DateTime, Effect, Match, Option, Redacted, Schema } from 'effect';

import { stepFailed } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { ownerCallContext } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import { ProofRunIdSchema } from './report.mts';
import { OWNER_ACTOR, idempotencyKey, partyCommand, reason } from './seed.mts';

interface CompanyRun {
  readonly runId: string;
  readonly sellingLegalEntityId: string;
  readonly session: StaffSession;
  /** Keep the original ISO instant with the run id: a replay must send identical owner payloads. */
  readonly validFrom: string;
}
const registry = 'party-registry';
const phase = 'storefront';
const redact = () => stepFailed(phase, 'company provisioning', 'verified company pair', 'owner check failed');
const isCanonicalNonfuture = (value: string, now: DateTime.Utc) => {
  const instant = DateTime.make(value);
  return (
    Option.isSome(instant) &&
    DateTime.formatIso(instant.value) === value &&
    DateTime.toEpochMillis(instant.value) <= DateTime.toEpochMillis(now)
  );
};
const provision = Effect.fnUntraced(function* provision(
  run: CompanyRun,
  side: 'A' | 'B',
  previous?: {
    counterpartyRef: { resourceId: string };
    partyRef: { resourceId: string };
    profileRef: { resourceId: string };
    rolePeriodRef: { resourceId: string };
  },
) {
  const { sellingLegalEntityId, session, validFrom } = run;
  const { tenantId } = session;
  const marker = `${OWNER_ACTOR}-${run.runId}-${side}`;
  const call = (audience: string, action: string) => {
    const step = `company-${side}-${action}`;
    return {
      audience,
      context: ownerCallContext(session, phase, step, audience, sellingLegalEntityId),
      idempotencyKey: idempotencyKey(run, step),
      phase,
      session,
      step,
    } as const;
  };
  const refused = (step: string) =>
    stepFailed(phase, `company ${side} ${step}`, 'fresh run-owned company', 'inconsistent owner receipt');
  const party = yield* governedAction({
    ...call(registry, 'party'),
    candidate: {
      candidate: {
        businessName: `Search proof ${marker}`,
        evidenceRefs: [],
        officialIdentifiers: [],
        partyType: 'ORGANIZATION',
        provenance: { method: 'manual', source: OWNER_ACTOR },
        subjectEvidence: [
          {
            basis: 'REVIEWED_DOCUMENT',
            evidenceRef: `${marker}/organization`,
            kind: 'ACTOR_ATTESTATION',
            observedSubject: 'ORGANIZATION',
            statement: 'Search DEV proof synthetic organization',
            subjectKey: marker,
          },
        ],
        validFrom,
      },
    },
    execute: partyCommand(createPartyWithAuthorization),
    schema: CreatePartyPayloadSchema,
  });
  if (
    party.outcome !== 'CREATED' ||
    party.decisionRef.tenantId !== tenantId ||
    party.partyRef.tenantId !== tenantId ||
    party.partyRef.resourceId === previous?.partyRef.resourceId
  ) {
    return yield* refused('party');
  }
  const evidence = { method: 'SIGNED_CONTRACT', reason: reason(run), source: OWNER_ACTOR };
  const customer = yield* governedAction({
    ...call(registry, 'customer'),
    candidate: {
      counterpartyProvenance: { ...evidence, evidenceReference: `${marker}/counterparty` },
      customerEvidence: { ...evidence, evidenceReference: `${marker}/customer` },
      partyRef: party.partyRef,
      validFrom,
    },
    execute: partyCommand(counterpartyCustomerOnboardWithAuthorization),
    schema: CounterpartyCustomerOnboardPayloadSchema,
  });
  const { counterpartyRef, legalEntityRef, rolePeriodRef } = customer;
  const inconsistentCustomer = () =>
    !customer.counterpartyCreated ||
    !customer.rolePeriodCreated ||
    customer.roleType !== 'CUSTOMER' ||
    customer.validFrom !== validFrom ||
    customer.validTo !== null ||
    customer.partyRef.tenantId !== tenantId ||
    customer.partyRef.resourceId !== party.partyRef.resourceId ||
    legalEntityRef.tenantId !== tenantId ||
    legalEntityRef.resourceId !== sellingLegalEntityId ||
    counterpartyRef.tenantId !== tenantId ||
    rolePeriodRef.tenantId !== tenantId ||
    counterpartyRef.resourceId === previous?.counterpartyRef.resourceId ||
    rolePeriodRef.resourceId === previous?.rolePeriodRef.resourceId;
  if (inconsistentCustomer()) {
    return yield* refused('customer');
  }
  // On replay the onboarding receipt describes the original write, not current eligibility.
  const check = call(registry, 'verify-customer');
  const registryContext = yield* check.context;
  const live = yield* executeCounterpartyReadWithAuthorization(
    { counterpartyRef },
    Redacted.value(registryContext.credential),
    check.idempotencyKey,
    { baseUrl: registryContext.baseUrl, compositionRevision: registryContext.compositionRevision },
  );
  const checkedAt = yield* DateTime.now;
  const now = DateTime.formatIso(checkedAt);
  const eligible = live.currentRoles.filter(
    (role) =>
      role.roleType === 'CUSTOMER' &&
      role.state === 'ACTIVE' &&
      role.validFrom <= now &&
      (role.validTo === null || role.validTo > now),
  );
  const [role] = eligible;
  const inconsistentLiveCustomer = () =>
    live.counterpartyRef.tenantId !== tenantId ||
    live.counterpartyRef.resourceId !== counterpartyRef.resourceId ||
    live.legalEntityRef.tenantId !== tenantId ||
    live.legalEntityRef.resourceId !== sellingLegalEntityId ||
    live.party.archived ||
    live.party.canonicalPartyRef.tenantId !== tenantId ||
    live.party.storedPartyRef.tenantId !== tenantId ||
    live.currentRoles.some((period) => period.rolePeriodRef.tenantId !== tenantId) ||
    eligible.length !== 1 ||
    role === undefined ||
    !isCanonicalNonfuture(role.recordedAt, checkedAt);
  if (inconsistentLiveCustomer()) {
    return yield* refused('current customer');
  }
  const profile = yield* governedAction({
    ...call('commerce-customer-context', 'profile'),
    candidate: {
      effectiveAt: validFrom,
      subject: { counterpartyRef, kind: 'COUNTERPARTY', sellingLegalEntityRef: legalEntityRef },
      trigger: 'AUTHORIZED_ONBOARDING',
    },
    execute: executeCreateCounterpartyPurchasingProfileWithAuthorization,
    schema: CreateCounterpartyPurchasingProfilePayloadSchema,
  });
  if (
    profile.outcome !== 'PROFILE_CREATED' ||
    profile.state !== 'ACTIVE' ||
    profile.profileRef.tenantId !== tenantId ||
    profile.profileRef.resourceId === previous?.profileRef.resourceId ||
    profile.sourceEffect !== undefined
  ) {
    return yield* refused('profile');
  }
  const read = call('commerce-customer-context', 'verify-profile');
  const context = yield* read.context;
  const current = yield* executeCustomerProfileReadWithAuthorization(
    {
      authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY', sellingLegalEntityRef: legalEntityRef },
      profileRef: { ...profile.profileRef, kind: 'COUNTERPARTY' },
    },
    Redacted.value(context.credential),
    read.idempotencyKey,
    { baseUrl: context.baseUrl, compositionRevision: context.compositionRevision },
  );
  // Persistence timestamps are not the lifecycle history's effectiveAt.
  const verified = Match.value(current).pipe(
    Match.tag('PROFILE_AVAILABLE', ({ completeness, profile: stored }) => {
      if (completeness !== 'FULL' || stored.kind !== 'COUNTERPARTY') {
        return false;
      }
      const { profileRef, revision, state, subject } = stored;
      return (
        state === 'ACTIVE' &&
        revision === 1 &&
        revision === profile.revision &&
        profileRef.tenantId === tenantId &&
        profileRef.resourceId === profile.profileRef.resourceId &&
        subject.counterpartyRef.tenantId === tenantId &&
        subject.counterpartyRef.resourceId === counterpartyRef.resourceId &&
        subject.sellingLegalEntityRef?.tenantId === tenantId &&
        subject.sellingLegalEntityRef.resourceId === sellingLegalEntityId
      );
    }),
    Match.orElse(() => false),
  );
  if (!verified) {
    return yield* refused('profile binding');
  }
  return {
    counterpartyRef,
    partyRef: party.partyRef,
    profileRef: profile.profileRef,
    rolePeriodRef,
    sellingLegalEntityRef: legalEntityRef,
  };
});

export const provisionBusinessCompanies = Effect.fnUntraced(function* provisionBusinessCompanies(run: CompanyRun) {
  if (!Schema.is(ProofRunIdSchema)(run.runId)) {
    return yield* stepFailed(phase, 'company run', 'opaque UUID', 'invalid run id');
  }
  if (!isCanonicalNonfuture(run.validFrom, yield* DateTime.now)) {
    return yield* stepFailed(phase, 'company run', 'fixed nonfuture UTC instant', 'invalid effective time');
  }
  const companyA = yield* provision(run, 'A').pipe(Effect.mapError(redact));
  const companyB = yield* provision(run, 'B', companyA).pipe(Effect.mapError(redact));
  return { companyA, companyB };
});
