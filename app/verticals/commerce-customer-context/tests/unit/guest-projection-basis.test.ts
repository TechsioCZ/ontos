import {
  GUEST_PROJECTION_BASIS_PARSE_OPTIONS,
  GuestDiscoverySliceBasisOutcomeSchema,
  GuestMaterialBasisSchema,
  GuestProjectionTupleSchema,
} from '@app/commerce-customer-context-contracts/guest-projection-basis';
import { DateTime, Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { assessGuestProjectionBasis, guestMaterialBasisKey } from '../../src/services/guest-projection-basis.ts';
import type { GuestProjectionBasisFacts } from '../../src/services/guest-projection-basis.ts';

const tenantId = 'a1111111-1111-4111-8111-111111111111';
const sellingLegalEntityId = 'b2222222-2222-4222-8222-222222222222';
const otherSellerId = '55555555-5555-4555-8555-555555555555';
const otherTenantId = '77777777-7777-4777-8777-777777777777';
const storefrontApplicationId = 'c8888888-8888-4888-8888-88888888888a';
const otherStorefrontApplicationId = 'd9999999-9999-4999-8999-999999999999';
const instant = (value: string) => DateTime.makeUnsafe(value);
const firstEvaluation = instant('2026-11-09T10:00:00.000Z');
const secondEvaluation = instant('2026-11-09T18:30:00.000Z');
const registryBoundary = instant('2026-12-01T00:00:00.000Z');
const marketBoundary = instant('2026-11-20T00:00:00.000Z');
const eligible = 'ELIGIBLE_PROJECTION_BASIS';
const notApplicable = 'NOT_APPLICABLE';
const unavailable = 'UNAVAILABLE';

const tuple = {
  channel: 'B2C',
  languageTag: 'cs-CZ',
  marketId: 'market-cz',
  sellingLegalEntityId,
  storefrontAppId: 'retail-web',
  tenantId,
} as const;
const openRegistry = {
  channel: 'B2C',
  effectiveAt: firstEvaluation,
  kind: 'CURRENT',
  ownerRevision: 'registry-revision-7',
  storefrontAppId: 'retail-web',
  storefrontApplicationId,
  tenantId,
} as const;
const registry = { ...openRegistry, unchangedUntil: registryBoundary } as const;
const openMarket = {
  associationId: '33333333-3333-4333-8333-333333333333',
  associationRevision: 4,
  channel: 'B2C',
  effectiveAt: firstEvaluation,
  kind: 'ELIGIBLE',
  marketDefinitionRevisionId: '44444444-4444-4444-8444-444444444444',
  marketId: 'market-cz',
  sellingLegalEntityId,
  storefrontAppId: 'retail-web',
  supportedLocales: ['cs-CZ', 'sk-SK'],
  tenantId,
} as const;
const market = { ...openMarket, unchangedUntil: marketBoundary } as const;
const facts: GuestProjectionBasisFacts = { evaluatedAt: firstEvaluation, market, registry, tuple };

/** The same unchanged tuple, read again by both owners at another instant: only the read instant differs. */
const factsAt = (evaluatedAt: DateTime.Utc): GuestProjectionBasisFacts => ({
  evaluatedAt,
  market: { ...market, effectiveAt: evaluatedAt },
  registry: { ...registry, effectiveAt: evaluatedAt },
  tuple,
});

const eligibleBasis = Effect.fn('GuestProjectionBasisTest.eligibleBasis')(function* eligibleBasis(
  input: GuestProjectionBasisFacts,
) {
  const outcome = yield* assessGuestProjectionBasis(input);
  if (outcome.outcome !== eligible) {
    return yield* Effect.die(`Expected an eligible basis, got ${outcome.outcome}`);
  }
  return outcome.basis;
});

type WireBasis = typeof GuestMaterialBasisSchema.Encoded;
const encodeBasis = Schema.encodeEffect(GuestMaterialBasisSchema);
const decodeOutcome = Schema.decodeUnknownExit(
  GuestDiscoverySliceBasisOutcomeSchema,
  GUEST_PROJECTION_BASIS_PARSE_OPTIONS,
);
const decodeBasis = Schema.decodeUnknownExit(GuestMaterialBasisSchema, GUEST_PROJECTION_BASIS_PARSE_OPTIONS);
const decodeTuple = Schema.decodeUnknownExit(GuestProjectionTupleSchema, GUEST_PROJECTION_BASIS_PARSE_OPTIONS);
const decodeEligible = (basis: WireBasis) => decodeOutcome({ basis, outcome: eligible });

const outcomesOf = Effect.fn('GuestProjectionBasisTest.outcomesOf')(function* outcomesOf(
  cases: readonly (readonly [GuestProjectionBasisFacts, string])[],
) {
  const outcomes = yield* Effect.all(cases.map(([input]) => assessGuestProjectionBasis(input)));
  expect(outcomes.map(({ outcome }) => outcome)).toStrictEqual(cases.map(([, expected]) => expected));
  return outcomes;
});

it.effect('gives the same basis key to two differently timed owner answers for one unchanged tuple', () =>
  Effect.gen(function* sameKey() {
    const first = yield* eligibleBasis(facts);
    const second = yield* eligibleBasis(factsAt(secondEvaluation));

    expect(first.basisKey).toMatch(/^v1:[a-f0-9]{64}$/u);
    expect(second).toStrictEqual(first);
    expect(first.tuple).toStrictEqual(tuple);
    expect(yield* guestMaterialBasisKey(first)).toBe(first.basisKey);
  }),
);

it.effect('ends the basis at the earlier owner boundary and claims no start', () =>
  Effect.gen(function* commonEnd() {
    const basis = yield* eligibleBasis(facts);
    expect(basis.interval).toStrictEqual({ validUntil: marketBoundary });

    const registryEndsFirst = yield* eligibleBasis({
      ...facts,
      market: openMarket,
      registry: { ...registry, unchangedUntil: marketBoundary },
    });
    expect(registryEndsFirst.interval).toStrictEqual({ validUntil: marketBoundary });

    const open = yield* eligibleBasis({ ...facts, market: openMarket, registry: openRegistry });
    expect(open.interval).toStrictEqual({});

    // An owner that calls the tuple current at or after its own end contradicts itself: retry, never retire.
    const outcomes = yield* outcomesOf([
      [factsAt(instant('2026-09-30T23:59:59.999Z')), eligible],
      [factsAt(instant('2026-11-19T23:59:59.999Z')), eligible],
      [factsAt(marketBoundary), unavailable],
      [factsAt(registryBoundary), unavailable],
      [{ ...facts, market: openMarket, registry: { ...registry, unchangedUntil: firstEvaluation } }, unavailable],
      [{ ...facts, market: { kind: notApplicable } }, notApplicable],
    ]);
    expect(outcomes.at(2)).toStrictEqual({ outcome: unavailable, retryable: true });
  }),
);

it.effect('changes the basis key when the Registry or the Market revision changes', () =>
  Effect.gen(function* changedRevision() {
    const base = yield* eligibleBasis(facts);
    const registryChanged = yield* eligibleBasis({
      ...facts,
      registry: { ...registry, ownerRevision: 'registry-revision-8' },
    });
    const associationChanged = yield* eligibleBasis({ ...facts, market: { ...market, associationRevision: 5 } });
    const definitionChanged = yield* eligibleBasis({
      ...facts,
      market: { ...market, marketDefinitionRevisionId: '66666666-6666-4666-8666-666666666666' },
    });
    const endChanged = yield* eligibleBasis({
      ...facts,
      market: { ...market, unchangedUntil: instant('2026-11-21T00:00:00.000Z') },
    });
    const languageChanged = yield* eligibleBasis({ ...facts, tuple: { ...tuple, languageTag: 'sk-SK' } });

    const keys = [base, registryChanged, associationChanged, definitionChanged, endChanged, languageChanged].map(
      ({ basisKey }) => basisKey,
    );
    expect(new Set(keys).size).toBe(keys.length);
  }),
);

it.effect('gives one key to the live read and the build read of one tuple at a two-seller storefront', () =>
  Effect.gen(function* twoSellers() {
    // The live read asks Market for one seller, the build snapshot for every seller of the storefront.
    // Their completeness stamps differ although the association of this seller is unchanged.
    const liveRead = { ...market, completenessOwnerRevision: 'sha256:seller-a-only', sellersInSnapshot: 1 };
    const buildRead = {
      ...market,
      completenessOwnerRevision: 'sha256:seller-a-and-seller-b',
      otherAssociations: [{ associationRevision: 9, sellingLegalEntityId: otherSellerId }],
      sellersInSnapshot: 2,
    };
    const live = yield* eligibleBasis({ ...facts, market: liveRead });
    const build = yield* eligibleBasis({ ...facts, market: buildRead });
    expect(build).toStrictEqual(live);

    const revised = yield* eligibleBasis({ ...facts, market: { ...buildRead, associationRevision: 5 } });
    expect(revised.basisKey).not.toBe(live.basisKey);

    const otherSeller = yield* assessGuestProjectionBasis({
      ...facts,
      market: { ...buildRead, sellingLegalEntityId: otherSellerId },
    });
    expect(otherSeller).toStrictEqual({ outcome: notApplicable });
  }),
);

it.effect('requires both owners to answer for the exact requested tuple at the evaluation instant', () =>
  Effect.gen(function* exactTuple() {
    const kiosk = { ...tuple, storefrontAppId: 'kiosk' };
    const kioskMarket = { ...market, storefrontAppId: 'kiosk' };
    const kioskRegistry = { ...registry, storefrontAppId: 'kiosk' };
    yield* outcomesOf([
      [{ ...facts, tuple: kiosk }, notApplicable],
      [{ ...facts, registry: kioskRegistry, tuple: kiosk }, notApplicable],
      [{ ...facts, market: kioskMarket, tuple: kiosk }, notApplicable],
      [{ ...facts, market: kioskMarket, registry: kioskRegistry, tuple: kiosk }, eligible],
      [{ ...facts, registry: { ...registry, tenantId: otherTenantId } }, notApplicable],
      [{ ...facts, registry: { ...registry, channel: 'B2B' } }, notApplicable],
      [{ ...facts, market: { ...market, tenantId: otherTenantId } }, notApplicable],
      [{ ...facts, market: { ...market, sellingLegalEntityId: otherSellerId } }, notApplicable],
      [{ ...facts, market: { ...market, channel: 'B2B' } }, notApplicable],
      [{ ...facts, market: { ...market, marketId: 'market-sk' } }, notApplicable],
      [{ ...facts, evaluatedAt: secondEvaluation }, unavailable],
      [{ ...facts, registry: { ...registry, effectiveAt: secondEvaluation } }, unavailable],
      [{ ...facts, market: { ...market, effectiveAt: secondEvaluation } }, unavailable],
      // A current Market answer without the locale is an owner negative; a stale one proves nothing.
      [{ ...facts, market: { ...market, supportedLocales: ['sk-SK'] } }, notApplicable],
      [{ ...factsAt(secondEvaluation), market: { ...market, supportedLocales: ['sk-SK'] } }, unavailable],
      [{ ...facts, market: { ...market, effectiveAt: secondEvaluation, storefrontAppId: 'kiosk' } }, unavailable],
    ]);
  }),
);

it.effect('excludes the evaluation time, client token and default-selection evidence from the basis', () =>
  Effect.gen(function* excludedEvidence() {
    const base = yield* eligibleBasis(facts);
    const liveAdmissionFacts = {
      ...factsAt(secondEvaluation),
      guestEvidenceId: `v1:${'a'.repeat(64)}`,
      market: {
        ...market,
        bootstrapPolicyRevision: 'bootstrap-policy-3',
        effectiveAt: secondEvaluation,
        selectionSource: 'BOOTSTRAP_DEFAULT',
      },
      token: 'storefront-oauth-access-token',
    };
    const live = yield* eligibleBasis(liveAdmissionFacts);

    expect(live).toStrictEqual(base);
    expect(Object.keys(live).toSorted()).toStrictEqual([
      'basisKey',
      'interval',
      'revisions',
      'storefrontApplicationId',
      'tuple',
    ]);
    expect(Object.keys(live.revisions).toSorted()).toStrictEqual([
      'marketAssociationId',
      'marketAssociationRevision',
      'marketDefinitionRevisionId',
      'registryOwnerRevision',
    ]);

    const wireBasis = yield* encodeBasis(live);
    const withEvaluationTime = { ...wireBasis, evaluatedAt: '2026-11-09T18:30:00.000Z' };
    const widerRevisions = { ...wireBasis.revisions, marketOwnerRevision: 'market-revision-12' };
    expect(Exit.isSuccess(decodeEligible(wireBasis))).toBe(true);
    expect(Exit.isFailure(decodeEligible(withEvaluationTime))).toBe(true);
    expect(Exit.isFailure(decodeEligible({ ...wireBasis, revisions: widerRevisions }))).toBe(true);
  }),
);

it.effect('decodes an eligible basis only with an interval that carries no start or observation instant', () =>
  Effect.gen(function* wireInterval() {
    const wireBasis = yield* encodeBasis(yield* eligibleBasis(facts));
    const end = '2026-11-20T00:00:00.000Z';

    expect(wireBasis.interval).toStrictEqual({ validUntil: end });
    expect(Exit.isSuccess(decodeEligible({ ...wireBasis, interval: {} }))).toBe(true);
    expect(
      Exit.isFailure(
        decodeOutcome({ basis: { ...wireBasis, interval: { validFrom: end, validUntil: end } }, outcome: eligible }),
      ),
    ).toBe(true);
  }),
);

it.effect('never answers ADMITTED: a tuple is eligible, not applicable or unavailable', () =>
  Effect.gen(function* neverAdmitted() {
    const absent = { kind: notApplicable } as const;
    const down = { kind: unavailable } as const;
    const outcomes = yield* outcomesOf([
      [facts, eligible],
      [{ ...facts, tuple: { ...tuple, languageTag: 'cs-cz' } }, eligible],
      [{ ...facts, registry: absent }, notApplicable],
      [{ ...facts, market: absent }, notApplicable],
      [{ ...facts, market: down, registry: absent }, notApplicable],
      [{ ...facts, tuple: { ...tuple, channel: 'B2B' } }, notApplicable],
      [{ ...facts, tuple: { ...tuple, languageTag: 'de-DE' } }, notApplicable],
      [{ ...facts, tuple: { ...tuple, marketId: 'market-sk' } }, notApplicable],
      // A request that can never be a Guest slice is permanent, even while an owner is down.
      [{ ...facts, registry: down, tuple: { ...tuple, storefrontAppId: 'Retail-Web' } }, notApplicable],
      [{ ...facts, tuple: { ...tuple, marketId: ' market-cz ' } }, notApplicable],
      [{ ...facts, tuple: { ...tuple, tenantId: 'tenant-1' } }, notApplicable],
      [{ ...facts, tuple: { ...tuple, languageTag: 'not a language tag' } }, notApplicable],
      [{ ...facts, tuple: { ...tuple, languageTag: `cs-CZ-x-${'abcdefgh-'.repeat(4)}abcdefgh` } }, notApplicable],
      [{ ...facts, registry: down }, unavailable],
      [{ ...facts, market: down }, unavailable],
      [{ ...facts, market: { ...market, associationRevision: 0 } }, unavailable],
      [{ ...facts, registry: { ...registry, ownerRevision: '' } }, unavailable],
    ]);

    expect(outcomes.map(({ outcome }) => outcome)).not.toContain('ADMITTED');
    expect(outcomes.at(-1)).toStrictEqual({ outcome: unavailable, retryable: true });
    expect(Exit.isFailure(decodeOutcome({ context: {}, outcome: 'ADMITTED' }))).toBe(true);
    expect(Exit.isFailure(decodeOutcome({ context: {}, outcome: notApplicable }))).toBe(true);
  }),
);

it.effect('checks positive owner horizons before treating a locale omission as not applicable', () =>
  Effect.gen(function* ownerHorizons() {
    const omittedLocale = { supportedLocales: ['sk-SK'] };
    const expiredEnd = instant('2026-11-08T10:00:00Z');
    const outcomes = yield* outcomesOf([
      [{ ...facts, market: { ...market, ...omittedLocale } }, notApplicable],
      [{ ...facts, market: { ...market, ...omittedLocale, unchangedUntil: firstEvaluation } }, unavailable],
      [{ ...facts, market: { ...market, ...omittedLocale, unchangedUntil: expiredEnd } }, unavailable],
      [
        {
          ...facts,
          market: { ...market, ...omittedLocale },
          registry: { ...registry, unchangedUntil: expiredEnd },
        },
        unavailable,
      ],
    ]);
    expect(outcomes.slice(1)).toStrictEqual(
      Array.from({ length: 3 }, () => ({ outcome: unavailable, retryable: true })),
    );
  }),
);

it.effect('uses one eligible basis and key for UUID case aliases without folding opaque IDs', () =>
  Effect.gen(function* uuidAliases() {
    const base = yield* eligibleBasis(facts);
    const aliased = {
      ...tuple,
      sellingLegalEntityId: sellingLegalEntityId.toUpperCase(),
      tenantId: tenantId.toUpperCase(),
    };
    expect(yield* eligibleBasis({ ...facts, tuple: aliased })).toStrictEqual(base);
    expect(yield* guestMaterialBasisKey({ ...base, tuple: aliased })).toBe(base.basisKey);
    expect(
      yield* eligibleBasis({
        ...facts,
        market: { ...market, sellingLegalEntityId: aliased.sellingLegalEntityId, tenantId: aliased.tenantId },
        registry: { ...registry, tenantId: aliased.tenantId },
      }),
    ).toStrictEqual(base);
    yield* outcomesOf([[{ ...facts, market: { ...market, marketId: tuple.marketId.toUpperCase() } }, notApplicable]]);
    expect(
      yield* guestMaterialBasisKey({
        ...base,
        revisions: { ...base.revisions, registryOwnerRevision: registry.ownerRevision.toUpperCase() },
      }),
    ).not.toBe(base.basisKey);
  }),
);

it.effect('rejects excess fields in tuple, basis and outcome decoders', () =>
  Effect.gen(function* strictDecoding() {
    const wireBasis = yield* encodeBasis(yield* eligibleBasis(facts));
    const identifiedTuple = { ...tuple, principalId: tenantId };
    expect(Exit.isSuccess(decodeTuple(tuple))).toBe(true);
    expect(Exit.isFailure(decodeTuple(identifiedTuple))).toBe(true);
    expect(Exit.isSuccess(decodeBasis(wireBasis))).toBe(true);
    expect(Exit.isFailure(decodeBasis({ ...wireBasis, tuple: identifiedTuple }))).toBe(true);
    expect(Exit.isFailure(decodeEligible({ ...wireBasis, tuple: identifiedTuple }))).toBe(true);
    yield* outcomesOf([[{ ...facts, tuple: identifiedTuple }, notApplicable]]);
  }),
);

it.effect('rejects NUL in PostgreSQL-backed market identity and revisions', () =>
  Effect.gen(function* storedText() {
    const wireBasis = yield* encodeBasis(yield* eligibleBasis(facts));
    const invalidText = 'a\u0000b';
    expect(Exit.isFailure(decodeTuple({ ...tuple, marketId: invalidText }))).toBe(true);
    expect(
      Exit.isFailure(
        decodeBasis({ ...wireBasis, revisions: { ...wireBasis.revisions, marketAssociationId: invalidText } }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeBasis({ ...wireBasis, revisions: { ...wireBasis.revisions, marketDefinitionRevisionId: invalidText } }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeBasis({ ...wireBasis, revisions: { ...wireBasis.revisions, registryOwnerRevision: invalidText } }),
      ),
    ).toBe(true);
    yield* outcomesOf([
      [{ ...facts, market: { ...market, associationId: invalidText } }, unavailable],
      [{ ...facts, market: { ...market, marketDefinitionRevisionId: invalidText } }, unavailable],
      [{ ...facts, registry: { ...registry, ownerRevision: invalidText } }, unavailable],
    ]);
  }),
);

it.effect('keys the basis by the Registry application UUID, canonical and separate from the slug', () =>
  Effect.gen(function* applicationUuid() {
    const base = yield* eligibleBasis(facts);
    expect(base.storefrontApplicationId).toBe(storefrontApplicationId);
    expect(base.tuple.storefrontAppId).toBe('retail-web');

    const otherApplication = yield* eligibleBasis({
      ...facts,
      registry: { ...registry, storefrontApplicationId: otherStorefrontApplicationId },
    });
    expect(otherApplication.basisKey).not.toBe(base.basisKey);
    expect({ ...otherApplication, basisKey: base.basisKey, storefrontApplicationId }).toStrictEqual(base);

    const aliased = yield* eligibleBasis({
      ...facts,
      registry: { ...registry, storefrontApplicationId: storefrontApplicationId.toUpperCase() },
    });
    expect(aliased).toStrictEqual(base);
    expect(
      yield* guestMaterialBasisKey({ ...base, storefrontApplicationId: storefrontApplicationId.toUpperCase() }),
    ).toBe(base.basisKey);
    expect((yield* eligibleBasis(factsAt(secondEvaluation))).basisKey).toBe(base.basisKey);
  }),
);

it.effect('never issues a positive basis from a current Registry answer without a readable UUID', () =>
  Effect.gen(function* missingUuid() {
    // The fact type cannot omit the UUID; an owner answer on the wire still can.
    const withoutUuid = { ...registry };
    Reflect.deleteProperty(withoutUuid, 'storefrontApplicationId');
    const absentMarket = { kind: notApplicable } as const;
    const outcomes = yield* outcomesOf([
      [{ ...facts, registry: withoutUuid }, unavailable],
      [{ ...facts, registry: { ...registry, storefrontApplicationId: '' } }, unavailable],
      [{ ...facts, registry: { ...registry, storefrontApplicationId: 'retail-web' } }, unavailable],
      [{ ...facts, registry: { ...registry, storefrontApplicationId: `${storefrontApplicationId} ` } }, unavailable],
      [
        { ...facts, market: absentMarket, registry: { ...registry, storefrontApplicationId: 'retail-web' } },
        unavailable,
      ],
    ]);
    expect(outcomes).toStrictEqual(Array.from({ length: 5 }, () => ({ outcome: unavailable, retryable: true })));
  }),
);

it.effect('gives the build read and the live actor read one strict wire basis despite different evidence', () =>
  Effect.gen(function* buildAndLive() {
    // Each read carries its own ephemeral evidence; none of it is material.
    const buildMarket = { ...market, completenessOwnerRevision: 'sha256:all-sellers', sellersInSnapshot: 2 };
    const buildRegistry = { ...registry, generation: 12 };
    const liveMarket = { ...market, effectiveAt: secondEvaluation, selectionSource: 'BOOTSTRAP_DEFAULT' };
    const liveRegistry = {
      ...registry,
      bindingRevision: 3,
      effectiveAt: secondEvaluation,
      storefrontApplicationId: storefrontApplicationId.toUpperCase(),
    };
    const build = yield* eligibleBasis({ ...facts, market: buildMarket, registry: buildRegistry });
    const liveFacts = {
      ...factsAt(secondEvaluation),
      admissionDeadline: '2026-11-09T18:30:05.000Z',
      market: liveMarket,
      registry: liveRegistry,
      subject: { actorAppId: 'commerce-search', clientId: 'storefront-client-1' },
    };
    const live = yield* eligibleBasis(liveFacts);
    expect(live).toStrictEqual(build);
    expect(build.storefrontApplicationId).not.toBe(build.tuple.storefrontAppId);

    const wireBasis = yield* encodeBasis(build);
    expect(wireBasis.storefrontApplicationId).toBe(storefrontApplicationId);
    expect(wireBasis.tuple.storefrontAppId).toBe('retail-web');
    const roundTrip = decodeEligible(wireBasis);
    expect(roundTrip).toStrictEqual(Exit.succeed({ basis: build, outcome: eligible }));

    const { storefrontApplicationId: _omitted, ...withoutUuid } = wireBasis;
    expect(Exit.isFailure(decodeOutcome({ basis: withoutUuid, outcome: eligible }))).toBe(true);
    expect(Exit.isFailure(decodeBasis({ ...wireBasis, storefrontApplicationId: 'retail-web' }))).toBe(true);
    expect(
      Exit.isFailure(decodeBasis({ ...wireBasis, storefrontApplicationId: storefrontApplicationId.toUpperCase() })),
    ).toBe(true);
    expect(
      Exit.isFailure(decodeBasis({ ...withoutUuid, tuple: { ...wireBasis.tuple, storefrontApplicationId } })),
    ).toBe(true);
    expect(Exit.isFailure(decodeTuple({ ...tuple, storefrontApplicationId }))).toBe(true);
  }),
);
