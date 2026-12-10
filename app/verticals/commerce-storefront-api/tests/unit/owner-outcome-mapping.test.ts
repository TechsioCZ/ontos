import {
  counterpartyAccessActionClient,
  retailProfileClient,
  savedAddressActionClient,
} from '@app/commerce-customer-context-contracts/retail-customer/client';
import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import { CurrentPricingDecisionResponseSchema } from '@app/pricing-contracts/current-pricing-decision';
import { Effect, Layer, Redacted } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import {
  mapAssortmentReadFailure,
  mapAvailabilityDecision,
  mapCatalogProductDetailFailure,
  mapCatalogProductPageFailure,
  mapChangeRecordFailure,
  mapOwnerActionProblem,
  mapOwnerChangeFailure,
  mapOwnerDeadline,
  mapOwnerReadFailure,
  mapPricingOutcome,
  productVisibilityRefusals,
  restChangeCause,
} from '../../api/ingress/owner-outcome-mapping.ts';

describe('Pricing outcome mapping', () => {
  const expected = {
    NO_APPLICABLE_PRICE: { noticeCode: 'PRICE_NOT_APPLICABLE', priceOutcome: 'NO_PRICE' },
    PRICE_RESOLVED: null,
    PRICING_CONFIGURATION_ERROR: { noticeCode: 'PRICE_CONFIGURATION_ERROR', priceOutcome: 'CONFIGURATION_ERROR' },
    PRICING_CONFLICT: { noticeCode: 'PRICE_CONTEXT_CONFLICT', priceOutcome: 'CONFLICT' },
    PRICING_INDETERMINATE: { noticeCode: 'PRICE_TEMPORARILY_UNAVAILABLE', priceOutcome: 'INDETERMINATE' },
    PRICING_STALE: { noticeCode: 'PRICE_STALE', priceOutcome: 'STALE' },
  };

  it('covers exactly the six outcomes of the owner contract and keeps them distinct', () => {
    const outcomes = CurrentPricingDecisionResponseSchema.members.map((member) => member.fields.outcome.literal);
    expect(outcomes.toSorted()).toEqual(Object.keys(expected).toSorted());
    for (const outcome of outcomes) {
      const entry = expected[outcome];
      expect(mapPricingOutcome(outcome)).toEqual(
        entry === null ? { status: 'RESOLVED' } : { ...entry, status: 'UNRESOLVED' },
      );
    }
    const priceOutcomes = outcomes.flatMap((outcome) => expected[outcome]?.priceOutcome ?? []);
    expect(new Set(priceOutcomes).size).toBe(priceOutcomes.length);
  });

  it('never turns an unknown answer into a price', () => {
    for (const outcome of ['', 'price_resolved', 'PRICE_RESOLVED ', 'constructor', '__proto__', 'toString']) {
      expect(mapPricingOutcome(outcome)).toEqual({
        noticeCode: 'PRICE_TEMPORARILY_UNAVAILABLE',
        priceOutcome: 'INDETERMINATE',
        status: 'UNRESOLVED',
      });
    }
  });
});

describe('Availability outcome mapping', () => {
  const outcomes = ['AVAILABLE', 'UNAVAILABLE', 'INDETERMINATE', 'LATER_OUTCOME'];
  const authorities = ['CURRENT_EXACT_USE', 'INFORMATIONAL_ONLY', 'HISTORICAL_ONLY', 'UNPROVEN', 'LATER_AUTHORITY'];
  const currentness = ['OWNER_VERIFIED_CURRENT', 'INDETERMINATE', 'LATER_CURRENTNESS'];
  const combinations = outcomes.flatMap((outcome) =>
    authorities.flatMap((authority) => currentness.map((state) => ({ authority, currentness: state, outcome }))),
  );

  it('decides from outcome, authority and currentness together', () => {
    const resolved: string[] = [];
    const negative: string[] = [];
    for (const decision of combinations) {
      const component = mapAvailabilityDecision(decision);
      const label = `${decision.outcome}/${decision.authority}/${decision.currentness}`;
      if (component.status === 'RESOLVED') {
        resolved.push(label);
      } else if (component.noticeCode === 'PRODUCT_NOT_AVAILABLE') {
        negative.push(label);
      } else {
        expect(component.noticeCode).toBe('AVAILABILITY_INDETERMINATE');
      }
    }
    expect(resolved).toEqual([
      'AVAILABLE/CURRENT_EXACT_USE/OWNER_VERIFIED_CURRENT',
      'AVAILABLE/INFORMATIONAL_ONLY/OWNER_VERIFIED_CURRENT',
    ]);
    // Only an owner-proven negative for the exact use may say that the product is not available.
    expect(negative).toEqual(['UNAVAILABLE/CURRENT_EXACT_USE/OWNER_VERIFIED_CURRENT']);
  });

  it('keeps an informational answer informational and an unanswered owner indeterminate', () => {
    expect(
      mapAvailabilityDecision({
        authority: 'INFORMATIONAL_ONLY',
        currentness: 'OWNER_VERIFIED_CURRENT',
        outcome: 'AVAILABLE',
      }),
    ).toEqual({ authority: 'INFORMATIONAL_ONLY', status: 'RESOLVED' });
    expect(mapAvailabilityDecision()).toEqual({
      noticeCode: 'AVAILABILITY_INDETERMINATE',
      status: 'UNRESOLVED',
    });
  });
});

describe('Anonymous Product mapping', () => {
  it.effect('answers a Product Assortment does not disclose and one Catalog does not find identically', () =>
    Effect.gen(function* hiddenAndAbsent() {
      const hidden = productVisibilityRefusals.NOT_DISCLOSABLE;
      const absent = mapCatalogProductDetailFailure({ _tag: 'CustomerProductDetailNotFoundProblem', status: 404 });
      expect(absent).toEqual({ code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' });
      const [first, second] = yield* Effect.forEach(
        [hidden, absent],
        (cause) => makeStorefrontProblem(cause, 'correlation-1'),
        { concurrency: 1 },
      );
      expect(second).toEqual(first);
    }),
  );

  it('keeps a Market selection apart from a hidden Product', () => {
    expect(productVisibilityRefusals.MARKET_SELECTION_REQUIRED).toEqual({ code: 'MARKET_SELECTION_REQUIRED' });
    expect(productVisibilityRefusals.MARKET_UNAVAILABLE).toEqual({ code: 'MARKET_UNAVAILABLE_FOR_SELECTION' });
  });

  it('never reads an unanswered owner as a hidden, visible or absent Product', () => {
    const unknown = [{ status: 401 }, { status: 409 }, { status: 500 }, { status: 503 }, { _tag: 'HttpClientError' }];
    for (const failure of [...unknown, { status: 404 }]) {
      expect(mapAssortmentReadFailure(failure)).toEqual({ code: 'ASSORTMENT_VERIFICATION_UNAVAILABLE' });
      expect(mapCatalogProductPageFailure(failure)).toEqual({ code: 'PRODUCT_DATA_UNAVAILABLE' });
    }
    for (const failure of unknown) {
      expect(mapCatalogProductDetailFailure(failure)).toEqual({ code: 'PRODUCT_DATA_UNAVAILABLE' });
    }
  });

  it('keeps a refused request, workload and budget with their own meaning at either owner', () => {
    const declared = [
      [400, 'REQUEST_INVALID'],
      [403, 'STOREFRONT_NOT_PERMITTED'],
      [429, 'REQUEST_LIMIT_EXCEEDED'],
    ] as const;
    for (const [status, code] of declared) {
      expect(mapAssortmentReadFailure({ status })).toEqual({ code });
      expect(mapCatalogProductDetailFailure({ status })).toEqual({ code });
    }
  });
});

describe('Action failure mapping', () => {
  const internal = { code: 'INTERNAL_ERROR' };
  const unavailable = { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 };
  const denied = { code: 'ACTION_PERMISSION_DENIED' };
  /** An owner refusing the edge's assertion chain is the platform's failure, never the customer's login. */
  const assertionRefused = { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 503 };
  const unconfirmed = { code: 'ACTION_COMMIT_UNCONFIRMED' };
  it('keeps the owner recovery of a committed and an indeterminate change', () => {
    expect(mapOwnerActionProblem({ category: 'already_committed', invocationId: 'invocation-1' }, 'other')).toEqual({
      code: 'ACTION_ALREADY_COMMITTED',
      invocationId: 'invocation-1',
    });
    expect(mapOwnerActionProblem({ category: 'commit_indeterminate', invocationId: 'invocation-1' }, 'other')).toEqual({
      code: 'ACTION_COMMIT_UNCONFIRMED',
      invocationId: 'invocation-1',
    });
  });

  it('maps the owner codes named by #1423', () => {
    const owner = [
      ['other', 'conflict', 'action_request_hash_conflict', 'ACTION_IDEMPOTENCY_CONFLICT'],
      ['other', 'conflict', 'action_invocation_state_invalid', 'ACTION_REVISION_CONFLICT'],
      ['other', 'conflict', 'saved_address_conflict', 'ACTION_REVISION_CONFLICT'],
      ['other', 'forbidden', 'action_approval_required', 'ACTION_APPROVAL_REQUIRED'],
      ['other', 'forbidden', 'action_permission_denied', 'ACTION_PERMISSION_DENIED'],
      ['invitation', 'ineligible', 'grantor_not_authorized', 'INVITATION_NOT_AUTHORIZED'],
      ['invitation', 'ineligible', 'permission_not_delegable', 'INVITATION_NOT_AUTHORIZED'],
      ['invitation', 'ineligible', 'administrative_scope_exceeded', 'INVITATION_NOT_AUTHORIZED'],
      ['invitation', 'ineligible', 'invitation_expired', 'INVITATION_EXPIRED'],
      ['other', 'ineligible', 'privacy_action_rejected', 'CONSENT_UPDATE_REJECTED'],
      ['other', 'ineligible', 'saved_address_reconciliation_required', 'SAVED_ADDRESS_RECONCILIATION_REQUIRED'],
    ] as const;
    for (const [operation, category, code, publicCode] of owner) {
      expect(mapOwnerActionProblem({ category, code }, operation)).toEqual({ code: publicCode });
    }
    expect(mapOwnerActionProblem({ category: 'rate_limited', code: 'invitation_rate_limited' }, 'invitation')).toEqual({
      code: 'ACTION_RATE_LIMITED',
      retryable: false,
    });
  });

  it('never answers an access grant or revocation as an invitation', () => {
    const ineligible = { code: 'ACTION_INVALID_INPUT', status: 422 };
    const access = [
      ['grantor_not_authorized', denied],
      ['administrative_scope_exceeded', denied],
      ['permission_not_delegable', ineligible],
      ['invitation_expired', ineligible],
    ] as const;
    for (const [code, cause] of access) {
      expect(mapOwnerActionProblem({ category: 'ineligible', code }, 'other')).toEqual(cause);
    }
  });

  it('answers an unknown invocation as an unconfirmed commit', () => {
    expect(mapOwnerActionProblem({ category: 'not_found', code: 'action_invocation_not_found' }, 'other')).toEqual(
      unconfirmed,
    );
  });

  it('answers a terminal invocation as one revision conflict whatever category the owner states it under', () => {
    for (const category of ['conflict', 'ineligible', 'forbidden', 'not_found'] as const) {
      expect(mapOwnerActionProblem({ category, code: 'action_invocation_state_invalid' }, 'other')).toEqual({
        code: 'ACTION_REVISION_CONFLICT',
      });
    }
  });

  it('answers each declared owner category without a more specific code', () => {
    const categories = [
      ['authentication', assertionRefused],
      ['forbidden', denied],
      ['conflict', { code: 'ACTION_REVISION_CONFLICT' }],
      ['ineligible', { code: 'ACTION_INVALID_INPUT', status: 422 }],
      ['invalid', { code: 'ACTION_INVALID_INPUT', status: 400 }],
      ['not_found', { code: 'CUSTOMER_DATA_NOT_FOUND' }],
      ['precondition', { code: 'ACTION_IDEMPOTENCY_KEY_REQUIRED' }],
      ['internal', internal],
    ] as const;
    for (const [category, cause] of categories) {
      expect(mapOwnerActionProblem({ category }, 'other')).toEqual(cause);
    }
  });

  it('passes the owner retry hint of a proven unavailability and trusts no other unavailable code', () => {
    expect(
      mapOwnerActionProblem(
        { category: 'unavailable', code: 'action_permission_check_failed', retryable: true },
        'other',
      ),
    ).toEqual(unavailable);
    expect(mapOwnerActionProblem({ category: 'timeout', code: 'address_book_unavailable' }, 'other')).toEqual({
      code: 'ACTION_SERVICE_UNAVAILABLE',
      retryable: false,
      status: 504,
    });
    for (const code of ['OUTCOME_INDETERMINATE', 'DEPENDENCY_UNAVAILABLE', 'later_code', 'constructor', undefined]) {
      expect(mapOwnerActionProblem({ category: 'unavailable', code, retryable: true }, 'other')).toEqual({
        code: 'ACTION_COMMIT_UNCONFIRMED',
      });
    }
    const known: Parameters<typeof mapOwnerActionProblem>[0] = { category: 'invalid' };
    const later = Object.assign(known, { category: 'later_category' });
    expect(mapOwnerActionProblem(later, 'other')).toEqual({ code: 'ACTION_COMMIT_UNCONFIRMED' });
  });

  it('never claims that a sent change did not happen when the deadline passes', () => {
    expect(mapOwnerDeadline('read')).toEqual({ code: 'OWNER_SERVICE_TIMEOUT' });
    expect(mapOwnerDeadline('action_not_sent')).toEqual({
      code: 'ACTION_SERVICE_UNAVAILABLE',
      retryable: false,
      status: 504,
    });
    expect(mapOwnerDeadline('action_sent')).toEqual({ code: 'ACTION_COMMIT_UNCONFIRMED' });
  });
});

interface DeclaredProblemFacts {
  readonly code?: string;
  readonly invocationId?: string;
  readonly retryable?: true;
  readonly status?: number;
}
const failure = (suffix: string, facts: DeclaredProblemFacts = {}) => ({
  _tag: `ClearDefaultBillingAddressAction${suffix}`,
  ...facts,
});

describe('Customer owner transport failures', () => {
  it('answers a refused, hidden or unreadable customer read with its own meaning', () => {
    expect(mapOwnerReadFailure({ _tag: 'SavedAddressListForbiddenProblem', status: 403 })).toEqual({
      code: 'PROFILE_ACCESS_DENIED',
    });
    expect(mapOwnerReadFailure({ _tag: 'SavedAddressDetailNotFoundProblem', status: 404 })).toEqual({
      code: 'CUSTOMER_DATA_NOT_FOUND',
    });
    expect(mapOwnerReadFailure({ status: 400 })).toEqual({ code: 'REQUEST_INVALID' });
    expect(mapOwnerReadFailure({ status: 429 })).toEqual({ code: 'REQUEST_LIMIT_EXCEEDED' });
    for (const status of [409, 422]) {
      expect(mapOwnerReadFailure({ _tag: 'CustomerProfileReadPolicyProblem', status })).toEqual({
        code: 'PROFILE_RECONCILIATION_REQUIRED',
      });
    }
    for (const unknown of [{ status: 401 }, { status: 503 }, { status: 500 }, { _tag: 'HttpClientError' }, 'boom']) {
      expect(mapOwnerReadFailure(unknown)).toEqual({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
    }
  });

  it('maps every declared change problem and never invents a rollback for an unknown answer', () => {
    const cases = [
      [
        failure('AlreadyCommittedProblem', { invocationId: 'invocation-1', status: 409 }),
        { code: 'ACTION_ALREADY_COMMITTED', invocationId: 'invocation-1' },
      ],
      [
        failure('CommitIndeterminateProblem', { invocationId: 'invocation-1', status: 503 }),
        { code: 'ACTION_COMMIT_UNCONFIRMED', invocationId: 'invocation-1' },
      ],
      [failure('ConflictProblem', { code: 'action_request_hash_conflict' }), { code: 'ACTION_IDEMPOTENCY_CONFLICT' }],
      [failure('ConflictProblem', { code: 'saved_address_conflict' }), { code: 'ACTION_REVISION_CONFLICT' }],
      [failure('ForbiddenProblem', { code: 'action_permission_denied' }), { code: 'ACTION_PERMISSION_DENIED' }],
      [failure('NotFoundProblem', { code: 'saved_address_not_found' }), { code: 'CUSTOMER_DATA_NOT_FOUND' }],
      [
        failure('IneligibleProblem', { code: 'saved_address_reconciliation_required' }),
        { code: 'SAVED_ADDRESS_RECONCILIATION_REQUIRED' },
      ],
      [failure('IneligibleProblem', { code: 'saved_address_invalid' }), { code: 'ACTION_INVALID_INPUT', status: 422 }],
      [failure('InvalidProblem'), { code: 'ACTION_INVALID_INPUT', status: 400 }],
      [failure('PreconditionProblem'), { code: 'ACTION_IDEMPOTENCY_KEY_REQUIRED' }],
      [failure('AuthenticationProblem'), { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 503 }],
      [
        failure('UnavailableProblem', { code: 'address_book_unavailable', retryable: true }),
        { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 },
      ],
      [failure('InternalProblem'), { code: 'INTERNAL_ERROR' }],
      [failure('AlreadyCommittedProblem'), { code: 'ACTION_COMMIT_UNCONFIRMED' }],
      [{ _tag: 'HttpClientError' }, { code: 'ACTION_COMMIT_UNCONFIRMED' }],
      [{ _tag: 'SchemaError' }, { code: 'ACTION_COMMIT_UNCONFIRMED' }],
      ['boom', { code: 'ACTION_COMMIT_UNCONFIRMED' }],
    ] as const;
    for (const [problem, cause] of cases) {
      expect(mapOwnerChangeFailure(problem), JSON.stringify(problem)).toEqual(cause);
    }
  });
});

type ProblemExtras = Readonly<Record<string, boolean | number | string>>;

const problem = (tag: string, status: number, extra: ProblemExtras = {}) =>
  Response.json(
    { _tag: tag, detail: 'detail', status, title: 'title', type: 'https://ontos.dev/problems/probe', ...extra },
    { headers: { 'content-type': 'application/problem+json', 'retry-after': '99' }, status },
  );

const failureOf = <Value, Failure>(call: Effect.Effect<Value, Failure>, answer: Response) =>
  call.pipe(Effect.flip, Effect.provide(Layer.succeed(FetchHttpClient.Fetch, async () => answer.clone())));

describe('Owner Retry-After through the generated owner clients', () => {
  const owner = {
    baseUrl: new URL('https://owner.invalid/'),
    compositionRevision: 'revision-1',
    credential: Redacted.make('Bearer credential-secret'),
    requestCorrelation: 'support-42',
  };

  const tenantId = '11111111-1111-4111-8111-111111111111';
  const profileRef = {
    moduleId: 'commerce.customer-context' as const,
    resourceId: '33333333-3333-4333-8333-333333333333',
    resourceType: 'commerce.customer-context.retail-customer-profile' as const,
    tenantId,
  };
  const readsProfile = retailProfileClient(owner).pipe(
    Effect.flatMap((client) =>
      client.customerProfileRead.execute({
        payload: {
          authorizationSubject: {
            kind: 'RETAIL',
            sellingLegalEntityRef: {
              moduleId: 'core.identity',
              resourceId: '44444444-4444-4444-8444-444444444444',
              resourceType: 'core.identity.legal-entity',
              tenantId,
            },
          },
          profileRef: { kind: 'RETAIL', ...profileRef },
        },
      }),
    ),
  );
  const clearsDefault = savedAddressActionClient(owner, 'key-1').pipe(
    Effect.flatMap((client) =>
      client.clearDefaultBillingAddressAction.execute({
        payload: {
          expectedDefaultsRevision: 0,
          profile: { kind: 'RETAIL', profileRef },
          reason: 'storefront-customer-request',
        },
      }),
    ),
  );

  it.effect('reads the delay of a declared owner Read outage', () =>
    Effect.gen(function* readOutage() {
      const unavailable = yield* failureOf(
        readsProfile,
        problem('CustomerProfileReadUnavailableProblem', 503, { retryable: true, retryAfterSeconds: 30 }),
      );
      expect(mapOwnerReadFailure(unavailable)).toEqual({ code: 'CUSTOMER_DATA_UNAVAILABLE', retryAfterSeconds: 30 });
    }),
  );

  const grantsAccess = counterpartyAccessActionClient(owner, 'key-2').pipe(
    Effect.flatMap((client) =>
      client.grantCounterpartyCommerceAccessAction.execute({
        payload: {
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: '22222222-2222-4222-8222-222222222222',
            resourceType: 'party.registry.counterparty',
            tenantId,
          },
          permission: 'counterparty.profile.read',
          reason: 'storefront-customer-request',
          recipient: { principalId: '66666666-6666-4666-8666-666666666666', tenantId },
          scope: { kind: 'counterparty' },
        },
      }),
    ),
  );

  it.effect('reads the delay of a declared owner Action limit and states it, never the header it came with', () =>
    Effect.gen(function* actionLimit() {
      const limited = yield* failureOf(
        grantsAccess,
        problem('GrantCounterpartyCommerceAccessActionRateLimitedProblem', 429, { code: 'rate', retryAfterSeconds: 7 }),
      );
      expect(mapOwnerChangeFailure(limited)).toEqual({
        code: 'ACTION_RATE_LIMITED',
        retryable: false,
        retryAfterSeconds: 7,
      });
    }),
  );

  it.effect('states no delay for an owner limit that carries it only as a header', () =>
    Effect.gen(function* headerOnly() {
      const limited = yield* failureOf(
        grantsAccess,
        problem('GrantCounterpartyCommerceAccessActionRateLimitedProblem', 429, { code: 'rate' }),
      );
      expect(mapOwnerChangeFailure(limited)).toEqual({ code: 'ACTION_RATE_LIMITED', retryable: false });
    }),
  );

  it.effect('reads the delay of a declared owner Action outage', () =>
    Effect.gen(function* actionOutage() {
      const unavailable = yield* failureOf(
        clearsDefault,
        problem('ClearDefaultBillingAddressActionUnavailableProblem', 503, {
          code: 'address_book_unavailable',
          retryable: true,
          retryAfterSeconds: 20,
        }),
      );
      expect(mapOwnerChangeFailure(unavailable)).toEqual({
        code: 'ACTION_SERVICE_UNAVAILABLE',
        retryable: true,
        retryAfterSeconds: 20,
        status: 503,
      });
    }),
  );
});

/** A change record refused by its owner with this status. */
const answered = (status: number, facts: Readonly<Record<string, number | boolean>> = {}) =>
  mapChangeRecordFailure({ _tag: 'CustomerChangeCommitProblem', status, ...facts });

describe('REST change answers (ADR-0037)', () => {
  const conflict = { code: 'ACTION_REVISION_CONFLICT' } as const;

  it('answers another body under a used key as 422 whatever the owner record', () => {
    for (const record of ['COMMITTED', 'REJECTED', 'UNRECORDED'] as const) {
      expect(restChangeCause({ code: 'ACTION_IDEMPOTENCY_CONFLICT' }, { record, versioned: false })).toEqual({
        code: 'ACTION_IDEMPOTENCY_CONFLICT',
        status: 422,
      });
    }
  });

  it('answers a stale If-Match as 412, but keeps 409 without one and for a restated refusal', () => {
    expect(restChangeCause(conflict, { record: 'UNRECORDED', versioned: true })).toEqual({ ...conflict, status: 412 });
    expect(restChangeCause(conflict, { record: 'COMMITTED', versioned: true })).toEqual({ ...conflict, status: 412 });
    expect(restChangeCause(conflict, { record: 'UNRECORDED', versioned: false })).toEqual(conflict);
    expect(restChangeCause(conflict, { record: 'REJECTED', versioned: true })).toEqual(conflict);
  });

  it('keeps every other refusal and its stated delay', () => {
    const delayed = { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, retryAfterSeconds: 3, status: 503 } as const;
    expect(restChangeCause(delayed, { record: 'UNRECORDED', versioned: true })).toEqual(delayed);
  });

  it('never reads an unanswered change record as unrecorded', () => {
    expect(answered(400)).toEqual({ code: 'ACTION_INVALID_INPUT', status: 400 });
    expect(answered(401)).toEqual({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 503 });
    expect(answered(403)).toEqual({ code: 'ACTION_PERMISSION_DENIED' });
    expect(answered(429, { retryAfterSeconds: 4 })).toEqual({
      code: 'ACTION_RATE_LIMITED',
      retryable: true,
      retryAfterSeconds: 4,
    });
    expect(answered(503, { retryAfterSeconds: 2 })).toEqual({
      code: 'ACTION_SERVICE_UNAVAILABLE',
      retryable: true,
      retryAfterSeconds: 2,
      status: 503,
    });
    for (const status of [404, 409, 422, 500]) {
      expect(answered(status)).toEqual({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 503 });
    }
    expect(mapChangeRecordFailure(new Error('socket hang up'))).toEqual({
      code: 'ACTION_SERVICE_UNAVAILABLE',
      retryable: true,
      status: 503,
    });
  });
});
