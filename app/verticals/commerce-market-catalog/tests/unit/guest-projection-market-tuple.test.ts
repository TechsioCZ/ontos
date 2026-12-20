import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { callOkSchema, RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { runStaffMarketEligibility, staffMarketEligibilityCalls } from '../../src/api/staff-market-eligibility.read.ts';
import { DateTime, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  GuestProjectionMarketTupleOutcomeSchema,
  GuestProjectionMarketTupleRequestSchema,
  GuestProjectionMarketTupleSchema,
} from '@app/commerce-market-catalog/api/guest-projection-market-tuple';
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import type { EligibleMarketTuple, MarketLifecycle } from '../../shared/market-contracts.ts';
import { resolveCommerceMarket } from '../../src/domain/market-resolution.ts';
import type { MarketEligibilitySnapshot } from '../../src/domain/market-resolution.ts';
import {
  guestProjectionMarketSnapshotRequest,
  resolveGuestProjectionMarketTuple,
} from '../../src/services/guest-projection-market-tuple.ts';
import type { GuestProjectionMarketSnapshot } from '../../src/services/guest-projection-market-tuple.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const otherTenantId = '22222222-2222-4222-8222-222222222222';
const storefrontRef = { appId: 'shop', tenantId } as const;
const ownerInstant = '2030-06-01T10:00:00.000Z';
const databaseInstant = '2030-06-01T10:00:00.004Z';
const justAfterDatabaseInstant = '2030-06-01T10:00:00.005Z';
const scheduledBoundary = '2030-07-01T00:00:00.000Z';
const earlierBoundary = '2030-06-15T00:00:00.000Z';
const farFuture = '2031-01-01T00:00:00.000Z';

const instant = (value: string) => Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)(value);

const sellerRef = (number: number, tenant = tenantId) => ({
  moduleId: 'core.identity' as const,
  resourceId: `00000000-0000-4000-8000-00000000000${number}`,
  resourceType: 'core.identity.legal-entity' as const,
  tenantId: tenant,
});
const marketRef = (number: number) => ({
  moduleId: 'commerce.market-catalog' as const,
  resourceId: `30000000-0000-4000-8000-00000000000${number}`,
  resourceType: 'commerce.market-catalog.market' as const,
  tenantId,
});

interface TupleOptions {
  readonly channel: 'B2B' | 'B2C';
  readonly market: number;
  readonly seller: number;
}

/** `association` numbers the association row; `market` and `seller` number what it associates. */
const tuple = (
  association: number,
  { channel = 'B2C', market = association, seller = 1 }: Partial<TupleOptions> = {},
): EligibleMarketTuple => ({
  associationRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: `10000000-0000-4000-8000-00000000000${association}`,
    resourceType: 'commerce.market-catalog.storefront-association',
    tenantId,
  },
  associationRevision: association + 6,
  channel,
  marketDefinitionRevisionRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: `20000000-0000-4000-8000-00000000000${market}`,
    resourceType: 'commerce.market-catalog.market-definition-revision',
    tenantId,
  },
  marketRef: marketRef(market),
  sellingLegalEntityRef: sellerRef(seller),
  supportedLocales: ['cs-CZ', 'en-GB'],
});

interface Fact {
  readonly lifecycle: MarketLifecycle;
  readonly tuple: EligibleMarketTuple;
}

/** What the owner loaded the snapshot for. The defaults are the predicate of the default request. */
interface Loaded {
  readonly evidenceBoundary?: string;
  readonly factsInstant: string;
  readonly ownerObserved: string;
  readonly sellerSegment: string;
  readonly snapshotBoundary?: string;
  readonly storefrontAppId: string;
  readonly subjectSegments: string;
}

const guestSubjectSegments = 'guest-or-unrestricted:none:none';

/** The predicate reference exactly as the owner persistence composes it for a loaded snapshot. */
const predicateRef = ({ factsInstant, sellerSegment, storefrontAppId, subjectSegments }: Loaded) =>
  `market-eligibility:v1:${tenantId}:${storefrontAppId}:B2C:${factsInstant}:${sellerSegment}:${subjectSegments}`;

const legacySnapshot = (facts: readonly Fact[], overrides: Partial<Loaded> = {}): MarketEligibilitySnapshot => {
  const loaded: Loaded = {
    factsInstant: ownerInstant,
    ownerObserved: ownerInstant,
    sellerSegment: sellerRef(1).resourceId,
    storefrontAppId: storefrontRef.appId,
    subjectSegments: guestSubjectSegments,
    ...overrides,
  };
  const evidenceBase = {
    observedAt: loaded.ownerObserved,
    ownerRevision: 'market-eligibility:v1:exact-predicate',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: predicateRef(loaded) },
  };
  const base = {
    completenessEvidence: Schema.decodeUnknownSync(OwnerVerifiableSetCompletenessEvidenceSchema)(
      loaded.evidenceBoundary === undefined
        ? evidenceBase
        : { ...evidenceBase, nextApplicabilityBoundary: loaded.evidenceBoundary },
    ),
    effectiveAt: instant(loaded.factsInstant),
    evaluatedAt: instant(loaded.ownerObserved),
    facts,
    subjectRestrictionStatus: 'ALLOWED' as const,
  };
  return loaded.snapshotBoundary === undefined
    ? base
    : { ...base, nextApplicabilityBoundary: instant(loaded.snapshotBoundary) };
};

const snapshot = (facts: readonly Fact[], overrides: Partial<Loaded> = {}): GuestProjectionMarketSnapshot => ({
  ...legacySnapshot(facts, overrides),
  timeBasis: 'DATABASE_STATEMENT',
});

const requestInput = {
  languageTag: 'cs-CZ',
  marketRef: marketRef(1),
  sellingLegalEntityRef: sellerRef(1),
  storefrontRef,
};

const request = (overrides: Partial<typeof GuestProjectionMarketTupleRequestSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(GuestProjectionMarketTupleRequestSchema)({ ...requestInput, ...overrides });

type Outcome = ReturnType<typeof resolveGuestProjectionMarketTuple>;

/** The cause of a refusal, the reason of an unproven answer, or the positive outcome itself. */
const verdict = (result: Outcome): string => {
  if (result.outcome === 'GUEST_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE') {
    return result.cause;
  }
  return result.outcome === 'GUEST_PROJECTION_MARKET_TUPLE_UNAVAILABLE' ? result.reason : result.outcome;
};

const boundaryOf = (result: Outcome): string | undefined =>
  result.outcome === 'GUEST_PROJECTION_MARKET_TUPLE_UNAVAILABLE'
    ? undefined
    : result.nextApplicabilityBoundary?.pipe(DateTime.formatIso);

const active = (association: number, options: Partial<TupleOptions> = {}): Fact => ({
  lifecycle: 'ACTIVE',
  tuple: tuple(association, options),
});

const currentVerdict = 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT';
const ambiguous = 'ASSOCIATION_AMBIGUOUS';
const notCovered = 'OWNER_INSTANT_NOT_COVERED';
const notForRequest = 'SNAPSHOT_NOT_FOR_REQUEST';
const missing = 'ASSOCIATION_MISSING';

const currentTuple = {
  associationRef: tuple(1).associationRef,
  associationRevision: 7,
  channel: 'B2C' as const,
  languageTag: 'cs-CZ',
  marketDefinitionRevisionRef: tuple(1).marketDefinitionRevisionRef,
  marketRef: marketRef(1),
  sellingLegalEntityRef: sellerRef(1),
  storefrontRef,
};

describe('Guest projection Market tuple resolution', () => {
  it('establishes the explicit tuple of an Active Market with its exact owner revisions', () => {
    const result = resolveGuestProjectionMarketTuple(request(), snapshot([active(1)]));
    expect(result).toMatchObject({ outcome: currentVerdict, tuple: currentTuple });
    const encoded = Schema.encodeSync(GuestProjectionMarketTupleOutcomeSchema)(result);
    expect(encoded).toMatchObject({ effectiveAt: ownerInstant, evaluatedAt: ownerInstant, outcome: currentVerdict });
  });

  it('refuses a Suspended Market and names its lifecycle', () => {
    const result = resolveGuestProjectionMarketTuple(
      request(),
      snapshot([{ lifecycle: 'SUSPENDED', tuple: tuple(1) }]),
    );
    expect(result).toMatchObject({
      cause: 'MARKET_SUSPENDED',
      marketLifecycle: 'SUSPENDED',
      outcome: 'GUEST_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE',
      selection: { languageTag: 'cs-CZ', marketRef: marketRef(1) },
    });
  });

  it('refuses a Retired Market and names its lifecycle', () => {
    const result = resolveGuestProjectionMarketTuple(request(), snapshot([{ lifecycle: 'RETIRED', tuple: tuple(1) }]));
    expect(result).toMatchObject({ cause: 'MARKET_RETIRED', marketLifecycle: 'RETIRED' });
  });

  it('reports a removed association as missing', () => {
    expect(verdict(resolveGuestProjectionMarketTuple(request(), snapshot([])))).toBe(missing);
  });

  it('never falls back to another eligible Market when the requested one is not associated', () => {
    const others = snapshot([active(2), active(3)]);
    expect(verdict(resolveGuestProjectionMarketTuple(request(), others))).toBe(missing);
    const soleOther = snapshot([active(2)]);
    expect(verdict(resolveGuestProjectionMarketTuple(request(), soleOther))).toBe(missing);
  });

  it('never substitutes an eligible Market for a requested Suspended one', () => {
    const facts = snapshot([active(2), { lifecycle: 'SUSPENDED', tuple: tuple(1) }]);
    expect(verdict(resolveGuestProjectionMarketTuple(request(), facts))).toBe('MARKET_SUSPENDED');
  });

  it('picks the requested tuple by identity, not by position, among several eligible Markets', () => {
    const result = resolveGuestProjectionMarketTuple(request(), snapshot([active(2), active(1)]));
    expect(result).toMatchObject({ tuple: { associationRevision: 7, marketRef: marketRef(1) } });
  });

  it('refuses two Current associations of the same seller, Market and Channel as ambiguous', () => {
    const facts = snapshot([active(1), active(4, { market: 1 })]);
    expect(verdict(resolveGuestProjectionMarketTuple(request(), facts))).toBe(ambiguous);
  });

  it('agrees with the live Guest admission that refuses a seller whose other Market is associated twice', () => {
    const facts = snapshot([active(1), active(2), active(5, { market: 2 })]);
    const live = resolveCommerceMarket({
      request: {
        ...guestProjectionMarketSnapshotRequest(request(), facts.effectiveAt),
        explicitSelection: { marketRef: marketRef(1), sellingLegalEntityRef: sellerRef(1) },
      },
      snapshot: facts,
    });
    expect(live.outcome).toBe('MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT');
    expect(verdict(resolveGuestProjectionMarketTuple(request(), facts))).toBe(ambiguous);
    const distinct = snapshot([active(1), active(2)]);
    expect(verdict(resolveGuestProjectionMarketTuple(request(), distinct))).toBe(currentVerdict);
  });

  it('names the lifecycle of a requested Suspended Market even when another Market is associated twice', () => {
    const facts = snapshot([{ lifecycle: 'SUSPENDED', tuple: tuple(1) }, active(2), active(5, { market: 2 })]);
    expect(verdict(resolveGuestProjectionMarketTuple(request(), facts))).toBe('MARKET_SUSPENDED');
  });

  it('answers a Market of another seller exactly as it answers an absent Market', () => {
    const foreign = resolveGuestProjectionMarketTuple(request(), snapshot([active(1, { seller: 5 })]));
    const absent = resolveGuestProjectionMarketTuple(request(), snapshot([]));
    expect(foreign).toEqual(absent);
    expect(verdict(foreign)).toBe(missing);
  });

  it('answers an association that exists only for the B2B Channel as missing', () => {
    const facts = snapshot([active(1, { channel: 'B2B' })]);
    expect(verdict(resolveGuestProjectionMarketTuple(request(), facts))).toBe(missing);
  });

  it('refuses a language the Market does not support, matching the tag exactly', () => {
    const facts = snapshot([active(1)]);
    expect(verdict(resolveGuestProjectionMarketTuple(request({ languageTag: 'de-DE' }), facts))).toBe(
      'LOCALE_NOT_SUPPORTED',
    );
    expect(verdict(resolveGuestProjectionMarketTuple(request({ languageTag: 'cs' }), facts))).toBe(
      'LOCALE_NOT_SUPPORTED',
    );
    expect(verdict(resolveGuestProjectionMarketTuple(request({ languageTag: 'en-GB' }), facts))).toBe(currentVerdict);
  });
});

describe('Guest projection Market tuple owner predicate', () => {
  it('asks the owner with the same seller-restricted Guest predicate as the live Guest admission', () => {
    const at = instant(ownerInstant);
    const sellerOne = guestProjectionMarketSnapshotRequest(request(), at);
    expect(sellerOne).toEqual({
      channel: 'B2C',
      effectiveAt: at,
      sellingLegalEntityRestriction: sellerRef(1),
      storefrontRef,
    });
    const sellerTwo = guestProjectionMarketSnapshotRequest(request({ sellingLegalEntityRef: sellerRef(2) }), at);
    expect(sellerTwo.sellingLegalEntityRestriction).toEqual(sellerRef(2));
    expect(sellerTwo.subject).toBeUndefined();
  });

  it('on a Storefront with two sellers, accepts only the snapshot loaded for the requested seller', () => {
    const facts = [active(1), active(2, { seller: 2 })];
    const own = snapshot(facts);
    expect(verdict(resolveGuestProjectionMarketTuple(request(), own))).toBe(currentVerdict);
    const allSellers = snapshot(facts, { sellerSegment: 'all-sellers' });
    expect(verdict(resolveGuestProjectionMarketTuple(request(), allSellers))).toBe(notForRequest);
    const otherSeller = snapshot(facts, { sellerSegment: sellerRef(2).resourceId });
    expect(verdict(resolveGuestProjectionMarketTuple(request(), otherSeller))).toBe(notForRequest);
  });

  it('refuses a snapshot of another Storefront that shares the seller and the Market', () => {
    const otherStorefront = snapshot([active(1)], { storefrontAppId: 'outlet' });
    expect(verdict(resolveGuestProjectionMarketTuple(request(), otherStorefront))).toBe(notForRequest);
    const outletRequest = request({ storefrontRef: { appId: 'outlet', tenantId } });
    expect(resolveGuestProjectionMarketTuple(outletRequest, otherStorefront)).toMatchObject({
      tuple: { storefrontRef: { appId: 'outlet', tenantId } },
    });
    expect(verdict(resolveGuestProjectionMarketTuple(outletRequest, snapshot([active(1)])))).toBe(notForRequest);
  });

  it('refuses an allowed retail-subject snapshot and a denied one: neither is a Guest answer', () => {
    const retail = snapshot([active(1)], { subjectSegments: 'RETAIL_PROFILE:subject-revision-4:ACTIVE' });
    expect(retail.subjectRestrictionStatus).toBe('ALLOWED');
    expect(verdict(resolveGuestProjectionMarketTuple(request(), retail))).toBe(notForRequest);
    const denied = { ...snapshot([active(1)]), subjectRestrictionStatus: 'DENIED' } as const;
    expect(verdict(resolveGuestProjectionMarketTuple(request(), denied))).toBe(notForRequest);
  });

  it('refuses evidence that covers a broader scope than the exact predicate', () => {
    const exact = snapshot([active(1)]);
    const { predicateRef: exactRef } = exact.completenessEvidence.scope;
    const broader: GuestProjectionMarketSnapshot = {
      ...exact,
      completenessEvidence: {
        ...exact.completenessEvidence,
        scope: {
          declaredScopeRef: 'market-eligibility:v1:tenant',
          kind: 'SAFELY_BROADER_SCOPE',
          predicateRef: exactRef,
        },
      },
    };
    expect(verdict(resolveGuestProjectionMarketTuple(request(), broader))).toBe(notForRequest);
  });
});

describe('Guest projection Market tuple owner instant', () => {
  it('carries the scheduled boundary on positive and negative answers', () => {
    const boundaries = { evidenceBoundary: scheduledBoundary, snapshotBoundary: scheduledBoundary };
    const positive = resolveGuestProjectionMarketTuple(request(), snapshot([active(1)], boundaries));
    const negative = resolveGuestProjectionMarketTuple(request(), snapshot([], boundaries));
    expect(boundaryOf(positive)).toBe(scheduledBoundary);
    expect(boundaryOf(negative)).toBe(scheduledBoundary);
    expect(verdict(negative)).toBe(missing);
  });

  const atDatabaseInstant = { factsInstant: databaseInstant, ownerObserved: databaseInstant };
  const retryable = {
    outcome: 'GUEST_PROJECTION_MARKET_TUPLE_UNAVAILABLE',
    reason: notCovered,
    retryable: true,
  };

  it('rejects legacy snapshots even with a later boundary or coincident decoded timestamps', () => {
    const laterBoundary = { evidenceBoundary: scheduledBoundary, snapshotBoundary: scheduledBoundary };
    for (const options of [
      { ownerObserved: databaseInstant },
      { ...laterBoundary, ownerObserved: databaseInstant },
      {},
    ]) {
      expect(resolveGuestProjectionMarketTuple(request(), legacySnapshot([active(1)], options))).toEqual(retryable);
    }
  });

  it('resolves an unchanged association at the atomic statement instant after dispatch delay', () => {
    const preparedRequest = request();
    const result = resolveGuestProjectionMarketTuple(preparedRequest, snapshot([active(1)], atDatabaseInstant));
    expect(result).toMatchObject({ outcome: currentVerdict, tuple: currentTuple });
    expect(Schema.encodeSync(GuestProjectionMarketTupleOutcomeSchema)(result)).toMatchObject({
      completenessEvidence: { observedAt: databaseInstant },
      effectiveAt: databaseInstant,
      evaluatedAt: databaseInstant,
    });
    expect(boundaryOf(result)).toBeUndefined();
  });

  it('reports absence if removal was already effective, including exactly at the statement instant', () => {
    // In either case the atomic loader has no association or future removal edge to return.
    const result = resolveGuestProjectionMarketTuple(request(), snapshot([], atDatabaseInstant));
    expect(verdict(result)).toBe(missing);
    expect(Schema.encodeSync(GuestProjectionMarketTupleOutcomeSchema)(result)).toMatchObject({
      completenessEvidence: { observedAt: databaseInstant },
      effectiveAt: databaseInstant,
      evaluatedAt: databaseInstant,
    });
    expect(boundaryOf(result)).toBeUndefined();
  });

  it('bounds a current association by a removal strictly after the statement instant', () => {
    const result = resolveGuestProjectionMarketTuple(
      request(),
      snapshot([active(1)], {
        ...atDatabaseInstant,
        evidenceBoundary: justAfterDatabaseInstant,
        snapshotBoundary: justAfterDatabaseInstant,
      }),
    );
    expect(verdict(result)).toBe(currentVerdict);
    expect(boundaryOf(result)).toBe(justAfterDatabaseInstant);
  });

  it('rejects malformed atomic stamps without returning owner evidence', () => {
    const atomic = snapshot([active(1)]);
    const empty = snapshot([], atDatabaseInstant);
    const reached = instant(ownerInstant);
    const malformed = [
      snapshot([active(1)], { ownerObserved: databaseInstant }),
      snapshot([active(1)], { factsInstant: farFuture }),
      { ...atomic, completenessEvidence: { ...atomic.completenessEvidence, observedAt: instant(databaseInstant) } },
      snapshot([active(1)], { evidenceBoundary: earlierBoundary, snapshotBoundary: scheduledBoundary }),
      snapshot([active(1)], { evidenceBoundary: scheduledBoundary }),
      snapshot([active(1)], { snapshotBoundary: scheduledBoundary }),
      {
        ...atomic,
        completenessEvidence: { ...atomic.completenessEvidence, nextApplicabilityBoundary: reached },
        nextApplicabilityBoundary: reached,
      },
      {
        ...empty,
        completenessEvidence: { ...empty.completenessEvidence, nextApplicabilityBoundary: reached },
        nextApplicabilityBoundary: reached,
      },
    ];
    for (const input of malformed) {
      expect(resolveGuestProjectionMarketTuple(request(), input)).toEqual(retryable);
    }
  });
});

const decodesRequest = (input: typeof GuestProjectionMarketTupleRequestSchema.Encoded) =>
  Schema.decodeUnknownOption(GuestProjectionMarketTupleRequestSchema)(input)._tag;
const decodesTuple = (input: typeof GuestProjectionMarketTupleSchema.Encoded) =>
  Schema.decodeUnknownOption(GuestProjectionMarketTupleSchema)(input)._tag;
const inOtherTenant = <A extends { readonly tenantId: string }>(ref: A): A => ({ ...ref, tenantId: otherTenantId });

describe('Guest projection Market tuple contract', () => {
  it('rejects a request whose seller belongs to another Tenant', () => {
    expect(decodesRequest(requestInput)).toBe('Some');
    expect(decodesRequest({ ...requestInput, sellingLegalEntityRef: sellerRef(1, otherTenantId) })).toBe('None');
  });

  it('requires a canonical request locale and checks Market support separately', () => {
    expect(decodesRequest({ ...requestInput, languageTag: 'cs_cz' })).toBe('None');
    expect(decodesRequest({ ...requestInput, languageTag: 'CS-cz' })).toBe('None');
    const unsupported = request({ languageTag: 'es-419' });
    const facts = snapshot([active(1)]);
    expect(resolveGuestProjectionMarketTuple(unsupported, facts)).toMatchObject({
      cause: 'LOCALE_NOT_SUPPORTED',
      outcome: 'GUEST_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE',
      selection: { languageTag: 'es-419', marketRef: marketRef(1) },
    });
    expect(verdict(resolveGuestProjectionMarketTuple(request(), facts))).toBe(currentVerdict);
  });

  it('rejects a tuple whose association or definition revision belongs to another Tenant', () => {
    expect(decodesTuple(currentTuple)).toBe('Some');
    expect(decodesTuple({ ...currentTuple, associationRef: inOtherTenant(currentTuple.associationRef) })).toBe('None');
    expect(
      decodesTuple({
        ...currentTuple,
        marketDefinitionRevisionRef: inOtherTenant(currentTuple.marketDefinitionRevisionRef),
      }),
    ).toBe('None');
    expect(decodesTuple({ ...currentTuple, marketRef: inOtherTenant(currentTuple.marketRef) })).toBe('None');
    expect(decodesTuple({ ...currentTuple, sellingLegalEntityRef: sellerRef(1, otherTenantId) })).toBe('None');
    expect(decodesTuple({ ...currentTuple, languageTag: 'cs_cz' })).toBe('None');
  });
});

const staff = (
  facts: readonly Fact[],
  appId = 'shop',
  markets: 'allowed' | 'denied' = 'allowed',
  suspended = false,
) => {
  const principalId = '33333333-3333-4333-8333-333333333333';
  const scope = trustVerifiedGatewayPrincipalContext(
    {
      authBindingId: '19191919-1919-4191-8191-191919191919',
      authContextRef: 'session:staff',
      authMethod: 'session' as const,
      correlationId: 'staff-eligibility',
      legalEntityId: sellerRef(1).resourceId,
      principalId,
      tenantId,
    },
    'a'.repeat(64),
    undefined,
    { appId: 'commerce-search', buildMarker: 'search-build', principalId },
  );
  const execution = makeExecutionStandIn(staffMarketEligibilityCalls, {
    answers: {
      storefront: (input) =>
        Effect.succeed(
          callOkSchema(CurrentStorefrontApplicationResponseSchema).make({
            value: Schema.decodeUnknownSync(CurrentStorefrontApplicationResponseSchema)(
              suspended
                ? { ...input, lifecycle: 'SUSPENDED', outcome: 'NOT_CURRENT', ownerRevision: 'two', reason: 'Inactive' }
                : {
                    ...input,
                    allowedChannels: ['B2C'],
                    allowedOrigins: [],
                    effectiveInterval: { effectiveFrom: ownerInstant },
                    lifecycle: 'ACTIVE',
                    observedAt: ownerInstant,
                    outcome: 'CURRENT',
                    ownerRevision: 'one',
                    storefrontAppId: appId,
                  },
            ),
          }),
        ),
    },
    operationAt: instant(ownerInstant),
    services: () => ({ load: () => Effect.succeed(snapshot(facts)) }),
  });
  const readKey = 'commerce.market-catalog.api.staff-market-eligibility';
  const context = {
    access: { markets },
    call: execution.call,
    execution: {
      compositionRevision: 'revision-1',
      identity: RequestExecutionSchema.make({ via: 'person' }),
      operationKey: readKey,
      owningModuleKey: 'commerce.market-catalog',
    },
    readKey,
    scope,
    transaction: execution.transaction,
  };
  return { run: (input = request()) => runStaffMarketEligibility(input, context), steps: execution.steps };
};
describe('staff publication eligibility', () => {
  it.effect('returns only the decision for the exact current Market and Registry application', () =>
    Effect.gen(function* exactApplication() {
      expect((yield* staff([active(1)]).run()).result).toEqual({ eligible: true });
      expect((yield* staff([active(1)], 'other').run()).result).toEqual({ eligible: false });
      expect((yield* staff([active(1)], 'shop', 'allowed', true).run()).result).toEqual({ eligible: false });
    }),
  );
  it.effect('rejects a foreign seller or absent Market authority before any owner work', () =>
    Effect.gen(function* refuseUnauthorized() {
      const foreign = staff([active(1)]);
      const denied = staff([active(1)], 'shop', 'denied');
      expect(yield* Effect.flip(foreign.run(request({ sellingLegalEntityRef: sellerRef(2) })))).toMatchObject({
        code: 'read_permission_denied',
      });
      expect(yield* Effect.flip(denied.run())).toMatchObject({ code: 'read_permission_denied' });
      expect([...foreign.steps, ...denied.steps]).toEqual([]);
    }),
  );
  it.effect('denies missing association, inactive Market and unsupported language without Registry discovery', () =>
    Effect.gen(function* refuseIneligible() {
      for (const facts of [[], [{ ...active(1), lifecycle: 'SUSPENDED' as const }], [active(1, { seller: 2 })]]) {
        expect((yield* staff(facts).run()).result).toEqual({ eligible: false });
      }
      const unsupported = staff([active(1)]);
      expect((yield* unsupported.run(request({ languageTag: 'de-DE' }))).result).toEqual({ eligible: false });
      expect(unsupported.steps.some((step) => step.kind === 'call')).toBe(false);
    }),
  );
});
